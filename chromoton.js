// Shared across every cinema variation (see src/cinema/README.md) as well
// as the main app — a single global instance. Extend it by adding new
// methods/config keys with defaults that preserve existing behavior when
// unset; don't repurpose or change the meaning of an existing one, or older
// variations built against this file will silently change behavior.
//
// The simulation itself runs on the GPU (chromoton-gpu.js). This file owns timing,
// settings and image mode's measurements, and nothing here touches a cell.
import { createGpuSim, forgetPrograms } from './chromoton-gpu.js'

window.chromoton = (function () {
  var el
  var mutationRate = 0.002 // likelihood that a mutation will occur
  var xDim = 240 // dimensions of the grid in x direction
  var yDim = 1 // dimensions of the grid in y direction

  var sim = null // the population; null until there is a canvas to run on
  var canvas = null
  var gl = null
  var needsDraw = false
  var targetColors = [] // array of target colors
  var rafId
  var lastFrameTime = 0
  var owed = 0 // generations due but not yet run
  var stepInterval = 100 // ms between steps (~10fps)
  var grayscale = false // display-only toggle; simulation state is unaffected

  // The page reads colors back (panel contrast, percentages, strategies) from a small
  // copy of the grid that is refreshed at this rate, never from the grid itself.
  var SNAPSHOT_INTERVAL_MS = 100
  var lastSnapshot = 0

  // Image mode: each cell pursues one of two target colors depending on
  // whether it falls on a black or white pixel of a source image, instead of
  // the whole population chasing the same global targetColors list.
  var imageModeEnabled = false
  var imageSourceData = null // last ImageData-like {width, height, data} applied
  var imageColors = null // { black: {red,green,blue}, white: {red,green,blue} }
  var imageThreshold = 128 // luma cutoff separating "black" from "white" pixels
  var imageDirty = false // the source image needs uploading
  var targetsDirty = false // the cells' targets need recomputing from it

  // Auto-threshold and auto-dim measure the image on the CPU. They only need
  // proportions, so they look at no more than this many cells across.
  var MEASURE_WIDTH = 256

  // Indexed image mode: the black/white path above is a single luma cutoff,
  // so a source can only ever say "target A" or "target B". Indexed mode
  // instead quantizes luma into N bands and gives each band its own target
  // color, which is what lets a depth-map source drive color by distance
  // rather than by brightness alone. Set via setImageTargetsIndexed; null
  // means the ordinary two-color path is in effect, so existing variations
  // are unaffected.
  var imagePalette = null // array of {red,green,blue}, one per band, when active
  // The luma window mapped across the palette, so a source that only
  // occupies part of the 0-255 range can still use every band. far maps to
  // band 0, near to the last band; values outside the window clamp.
  var imageDepthFar = 0
  var imageDepthNear = 255

  // Overlay source: an optional *second* image sampled alongside the
  // indexed one, carrying a single distinguished class that wins wherever
  // it is set. The hybrid variation uses it for people — depth bands the
  // environment, and this lifts the dancers out of that ramp into their own
  // target color. It is deliberately not another band: bands are slices of
  // one continuous quantity, and this is a separate signal from a separate
  // video, so it cannot be expressed as a luma range of the first.
  //
  // Cells that hit the overlay get index `bandCount` — one past the last
  // real band — so the whole indexed path stays a single array lookup.
  // Null means no overlay, which is what every existing variation passes.
  var imageOverlay = null // { data, color: {red,green,blue}, threshold }

  // Dynamic contrast, approach A: instead of a fixed luma cutoff, pick
  // whatever cutoff makes ~autoThresholdTargetFraction of the source
  // image's in-bounds pixels count as "white" each time the mask is
  // resampled. Mutually exclusive in effect with the manual imageThreshold
  // (this ignores it while enabled), but doesn't touch it so turning this
  // off reverts to whatever the slider was left at.
  var autoThresholdEnabled = false
  var autoThresholdTargetFraction = 0.2
  var lastAutoThreshold = imageThreshold // most recent cutoff resolveAutoThreshold picked

  // Dynamic contrast, approach B: dim the white target's RGB so the
  // population doesn't visually blow out to pure white, driven by
  // autoDimCoverageMax — what fraction of the grid is currently *assigned*
  // white by the mask (not how well cells have converged to it). That
  // signal comes straight from the mask, so it's immediate and doesn't
  // depend on the sim catching up, and it isn't affected by the dimming
  // itself, so it's stable rather than feeding back on its own output.
  var autoDimEnabled = false
  var autoDimIntensity = 1 // 0..1 multiplier applied to the white target's RGB
  var AUTO_DIM_COVERAGE_MIN = 0 // white-mask coverage at/below this maps to full brightness
  var autoDimCoverageMax = 0.4 // coverage at/above this maps to AUTO_DIM_MIN_INTENSITY
  var AUTO_DIM_MIN_INTENSITY = 0.15
  var AUTO_DIM_MEASURE_INTERVAL_MS = 500
  var lastAutoDimMeasure = 0
  var lastAutoDimCoverage = 0 // most recent measured coverage (0..1), for UI feedback

  // Dynamic contrast, approach C ("agitate"): originally approach B was a
  // feedback loop off the population's *matched* share, but that share only
  // ever rises by the cells getting closer to white, which immediately
  // triggers more dimming, which drops them back out of match range — a
  // self-destabilizing loop that never lets the target settle. That turned
  // out to be a nice effect in its own right (keeps white "cloudy" instead
  // of flattening to pure color), so it's kept on purpose, simplified down
  // to what it actually amounts to: periodically nudging the white target's
  // brightness off its true base value, with no measurement of the
  // population involved at all. Each tick is independent of the last (not a
  // random walk) — it always nudges off 1 (unchanged), never off wherever
  // the previous tick happened to land — so it can't wander down and sit
  // there for a stretch; a run of dim ticks is chance, not drift.
  var agitateEnabled = false
  var agitateIntensity = 1 // multiplier applied to the white target's RGB
  var AGITATE_STEP = 0.1 // fixed nudge size, up or down, off the true base color
  var AGITATE_INTERVAL_MS = 400 // base tick interval
  var AGITATE_INTERVAL_JITTER_MS = 200 // +/- randomness added to the interval
  var nextAgitateTick = 0

  // Create the simulation once there is a canvas, or replace it after a resize.
  // Returns null where it can't run.
  function ensureSim() {
    var current = el && el.getElementsByClassName('chromotons')[0]
    if (!current) return null
    if (canvas !== current) attach(current)
    if (!gl || gl.isContextLost()) return null
    if (sim) return sim

    var limit = gl.getParameter(gl.MAX_TEXTURE_SIZE)
    var fit = Math.min(1, limit / Math.max(xDim, yDim))
    var width = Math.max(1, Math.floor(xDim * fit))
    var height = Math.max(1, Math.floor(yDim * fit))
    try {
      sim = createGpuSim(gl, {
        width: width,
        height: height,
        seed: (Math.random() * 4294967296) >>> 0,
        mutationRate: mutationRate,
      })
    } catch (error) {
      if (!gl.isContextLost()) {
        gl = null
        showUnsupported(error)
      }
      return null
    }
    // A mate is judged by how well it suits the cell choosing it, not the cell it
    // sits on. That only differs in image mode, where it keeps silhouettes clean.
    sim.setJudge('mine')
    if (targetColors.length) sim.setTargets(targetColors)
    imageDirty = targetsDirty = imageModeEnabled
    canvas.width = width
    canvas.height = height
    needsDraw = true
    return sim
  }

  function attach(next) {
    canvas = next
    sim = null
    gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      powerPreference: 'high-performance',
    })
    if (!gl) {
      showUnsupported()
      return
    }
    var ownContext = gl
    canvas.addEventListener('webglcontextlost', function (event) {
      event.preventDefault() // allows it to be restored
      if (gl === ownContext) sim = null
    })
    canvas.addEventListener('webglcontextrestored', function () {
      forgetPrograms(ownContext)
    })
  }

  function showUnsupported(error) {
    console.error('Chromoton needs WebGL2', error || '')
    var message = document.createElement('p')
    message.textContent =
      'Chromoton needs WebGL2, which this browser or graphics card doesn’t offer.'
    message.style.cssText =
      'position:absolute;inset:0;margin:auto;height:3em;text-align:center;color:#eee'
    el.style.background = '#282828'
    canvas.style.visibility = 'hidden'
    el.appendChild(message)
  }

  // Actual measured step cadence (as opposed to the configured target
  // stepInterval) — tracks a small rolling window of loop() timestamps so
  // the fps reading reflects reality when the sim can't keep up.
  // Several generations can share one frame, so each sample carries a running total.
  var fpsSamples = []
  var FPS_WINDOW_MS = 1000
  var totalSteps = 0

  function recordFpsSample(timestamp, count) {
    totalSteps += count
    fpsSamples.push({ time: timestamp, steps: totalSteps })
    while (
      fpsSamples.length > 2 &&
      timestamp - fpsSamples[0].time > FPS_WINDOW_MS
    )
      fpsSamples.shift()
  }

  function getFps() {
    if (fpsSamples.length < 2) return 0
    var first = fpsSamples[0]
    var last = fpsSamples[fpsSamples.length - 1]
    if (last.time <= first.time) return 0
    return ((last.steps - first.steps) * 1000) / (last.time - first.time)
  }

  // Each display frame runs however many generations have come due, so the rate can
  // exceed the display's. When the GPU can't keep up the shortfall is dropped rather
  // than queued. rAF automatically pauses when the tab is hidden.
  function loop(timestamp) {
    rafId = requestAnimationFrame(loop)
    if (!ensureSim()) return

    if (lastFrameTime) owed += (timestamp - lastFrameTime) / stepInterval
    lastFrameTime = timestamp

    var budget = sim.budget(timestamp)
    // Frame times jitter, so a generation that is nearly due counts as due.
    // Otherwise 60 per second on a 60Hz display alternates between 0 and 2.
    var count = Math.min(Math.floor(owed + 0.1), budget)
    owed = Math.min(owed - count, Math.max(1, budget))

    if (count > 0) {
      measureAutoDim(timestamp)
      agitateTargetColor(timestamp)
      if (targetsDirty) uploadImageTargets()
      sim.step(count)
      recordFpsSample(timestamp, count)
      needsDraw = true
    }
    if (needsDraw) {
      sim.draw(grayscale)
      needsDraw = false
    }
    if (count > 0) sim.submitted(timestamp, count)
    if (sim.poll(timestamp - lastSnapshot >= SNAPSHOT_INTERVAL_MS))
      lastSnapshot = timestamp
  }

  function startSimulation(element) {
    el = element
    cancelAnimationFrame(rafId)
    lastFrameTime = 0
    owed = 1
    fpsSamples = []
    rafId = requestAnimationFrame(loop)
  }

  function stopSimulation() {
    cancelAnimationFrame(rafId)
  }

  // Start over from a uniform population.
  function init() {
    if (sim) sim.dispose()
    sim = null
  }

  // Resize grid — resets population and restarts simulation.
  function configure(params) {
    if (params.width !== undefined) xDim = Math.max(1, params.width | 0)
    if (params.height !== undefined) yDim = Math.max(1, params.height | 0)
    init()
    if (el) startSimulation(el)
  }

  // Live setters — no reinit needed. Fractions of a millisecond count: 60 per second
  // is 16.67, not 17.
  function setStepInterval(ms) {
    stepInterval = Math.max(1, +ms || 1)
  }

  function getStepInterval() {
    return stepInterval
  }

  function setMutationRate(rate) {
    mutationRate = rate
    if (sim) sim.setMutationRate(rate)
  }

  // Display-only toggle: swaps rendering between full color and grayscale.
  // Does not touch chromosome/color state, so the simulation is unaffected.
  function setGrayscale(value) {
    grayscale = !!value
    needsDraw = true
  }

  function setTargetColors(colors) {
    if (colors && colors.length > 0) {
      targetColors = colors.map(normalizeColor)
      if (sim) sim.setTargets(targetColors)
    }
  }

  function getTargetColors() {
    return targetColors.map(function (t) {
      return { r: t.red, g: t.green, b: t.blue }
    })
  }

  function normalizeColor(c) {
    return {
      red: c.r !== undefined ? c.r : c.red,
      green: c.g !== undefined ? c.g : c.green,
      blue: c.b !== undefined ? c.b : c.blue,
    }
  }

  // Downsample a source image to one black/white bit per grid cell using
  // nearest-neighbor lookup + the same luma formula used for grayscale
  // rendering. imgData is any {width, height, data} with RGBA bytes — an
  // ImageData object works as-is.
  //
  // The image is scaled up as large as possible without distorting its
  // aspect ratio ("contain" fit) and centered in the grid; cells outside
  // the scaled image bounds are treated as black.
  function sampleImageMask(imgData, cols, rows) {
    var mask = new Uint8Array(cols * rows)
    var srcW = imgData.width
    var srcH = imgData.height
    var data = imgData.data

    var scale = Math.min(cols / srcW, rows / srcH)
    var scaledW = srcW * scale
    var scaledH = srcH * scale
    var offsetX = (cols - scaledW) / 2
    var offsetY = (rows - scaledH) / 2

    // Auto-threshold needs every in-bounds pixel's luma before it can pick a
    // cutoff, so it can't threshold inline like the manual-cutoff path does —
    // buffer luma + a histogram on this pass, then threshold in a second pass.
    var lumaBuf = autoThresholdEnabled ? new Uint8Array(cols * rows) : null
    var inBounds = autoThresholdEnabled ? new Uint8Array(cols * rows) : null
    var hist = autoThresholdEnabled ? new Uint32Array(256) : null
    var totalInBounds = 0

    for (var y = 0; y < rows; y++) {
      var sy = (y - offsetY) / scale
      var rowInBounds = sy >= 0 && sy < srcH
      var syIdx = rowInBounds ? sy | 0 : 0
      for (var x = 0; x < cols; x++) {
        var idx = y * cols + x
        var sx = (x - offsetX) / scale
        if (!rowInBounds || sx < 0 || sx >= srcW) {
          mask[idx] = 0
          continue
        }
        var i = (syIdx * srcW + (sx | 0)) * 4
        var luma = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8
        if (autoThresholdEnabled) {
          lumaBuf[idx] = luma
          inBounds[idx] = 1
          hist[luma]++
          totalInBounds++
        } else {
          mask[idx] = luma >= imageThreshold ? 1 : 0
        }
      }
    }

    if (autoThresholdEnabled) {
      var cutoff = resolveAutoThreshold(hist, totalInBounds)
      lastAutoThreshold = cutoff
      for (var idx2 = 0; idx2 < cols * rows; idx2++) {
        if (inBounds[idx2]) mask[idx2] = lumaBuf[idx2] >= cutoff ? 1 : 0
      }
    }

    return mask
  }

  // Pick the luma cutoff that puts ~autoThresholdTargetFraction of the
  // in-bounds pixels at or above it, by walking the histogram from the
  // bright end down until enough pixels have been accounted for.
  function resolveAutoThreshold(hist, total) {
    if (total === 0) return imageThreshold
    var targetCount = Math.round(total * autoThresholdTargetFraction)
    var cumulative = 0
    for (var luma = 255; luma >= 0; luma--) {
      cumulative += hist[luma]
      if (cumulative >= targetCount) return luma
    }
    return 0
  }

  // intensity is normally 0..1 (dimming), but agitate can push it slightly
  // above 1 (brightening), so clamp each channel rather than assume dimming
  // alone can't overflow 255.
  function dimColor(c, intensity) {
    return {
      red: Math.min(255, (c.red * intensity) | 0),
      green: Math.min(255, (c.green * intensity) | 0),
      blue: Math.min(255, (c.blue * intensity) | 0),
    }
  }

  // Something that decides the cells' targets changed. The work happens once, before
  // the next generation, however many settings changed in between.
  function invalidateTargets() {
    targetsDirty = true
  }

  function measureSize() {
    var fit = Math.min(1, MEASURE_WIDTH / xDim)
    return {
      cols: Math.max(1, Math.round(xDim * fit)),
      rows: Math.max(1, Math.round(yDim * fit)),
    }
  }

  // Hand the source image and its colors to the GPU, which gives every cell its target.
  function uploadImageTargets() {
    targetsDirty = false
    if (!imageModeEnabled || !imageSourceData) return
    if (imageDirty) {
      sim.setImage(imageSourceData)
      if (imagePalette && imageOverlay) sim.setOverlay(imageOverlay.data)
      imageDirty = false
    }
    if (imagePalette) {
      applyIndexedImageTargets()
      return
    }
    if (!imageColors) return
    if (autoThresholdEnabled) measureImageMask()
    var whiteIntensity = 1
    if (autoDimEnabled) whiteIntensity *= autoDimIntensity
    if (agitateEnabled) whiteIntensity *= agitateIntensity
    sim.applyImage({
      colors: [
        imageColors.black,
        whiteIntensity < 1
          ? dimColor(imageColors.white, whiteIntensity)
          : imageColors.white,
      ],
      threshold: autoThresholdEnabled ? lastAutoThreshold : imageThreshold,
    })
  }

  // The black/white mask at measuring size. Also refreshes lastAutoThreshold.
  function measureImageMask() {
    var size = measureSize()
    return sampleImageMask(imageSourceData, size.cols, size.rows)
  }

  // Indexed counterpart to sampleImageMask: same contain-fit downsample and
  // luma formula, but instead of one threshold comparison each cell's luma
  // is rescaled across [imageDepthFar, imageDepthNear] and quantized into
  // `bands` equal steps. Cells outside the scaled image bounds get band 0,
  // matching the black/white path's "outside is black" convention.
  //
  // When an overlay is active it is sampled with its own contain-fit —
  // the two sources are separate videos and need not share dimensions —
  // and wins wherever it is at or above its threshold, taking index
  // `bands` rather than any real band.
  function sampleImageIndices(imgData, cols, rows, bands) {
    var indices = new Uint8Array(cols * rows)
    var srcW = imgData.width
    var srcH = imgData.height
    var data = imgData.data

    var scale = Math.min(cols / srcW, rows / srcH)
    var offsetX = (cols - srcW * scale) / 2
    var offsetY = (rows - srcH * scale) / 2
    var span = imageDepthNear - imageDepthFar

    var ovData = null
    var ovW = 0
    var ovH = 0
    var ovScale = 0
    var ovOffsetX = 0
    var ovOffsetY = 0
    var ovThreshold = 0
    if (imageOverlay && imageOverlay.data) {
      ovData = imageOverlay.data.data
      ovW = imageOverlay.data.width
      ovH = imageOverlay.data.height
      ovScale = Math.min(cols / ovW, rows / ovH)
      ovOffsetX = (cols - ovW * ovScale) / 2
      ovOffsetY = (rows - ovH * ovScale) / 2
      ovThreshold = imageOverlay.threshold
    }

    for (var y = 0; y < rows; y++) {
      var sy = (y - offsetY) / scale
      var rowInBounds = sy >= 0 && sy < srcH
      var syIdx = rowInBounds ? sy | 0 : 0
      for (var x = 0; x < cols; x++) {
        var idx = y * cols + x
        var sx = (x - offsetX) / scale
        if (!rowInBounds || sx < 0 || sx >= srcW) {
          indices[idx] = 0
          continue
        }
        var i = (syIdx * srcW + (sx | 0)) * 4
        var luma = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8
        var t = span > 0 ? (luma - imageDepthFar) / span : 0
        t = t < 0 ? 0 : t > 1 ? 1 : t
        var band = (t * bands) | 0
        indices[idx] = band >= bands ? bands - 1 : band
      }
    }

    if (ovData) {
      for (var oy = 0; oy < rows; oy++) {
        var osy = (oy - ovOffsetY) / ovScale
        if (osy < 0 || osy >= ovH) continue
        var osyIdx = osy | 0
        for (var ox = 0; ox < cols; ox++) {
          var osx = (ox - ovOffsetX) / ovScale
          if (osx < 0 || osx >= ovW) continue
          var oi = (osyIdx * ovW + (osx | 0)) * 4
          // Same luma formula as above, so an overlay authored as a plain
          // black/white mask thresholds exactly where you would expect.
          var ovLuma =
            (ovData[oi] * 77 + ovData[oi + 1] * 150 + ovData[oi + 2] * 29) >> 8
          if (ovLuma >= ovThreshold) indices[oy * cols + ox] = bands
        }
      }
    }

    return indices
  }

  // Indexed counterpart to uploadImageTargets. Agitate still
  // applies, uniformly across every band so the whole ramp breathes
  // together rather than one band drifting off the others, and across the
  // overlay too. Auto-threshold doesn't: it is defined in terms of a single
  // "white" against a single "black" and has no meaning across N bands.
  //
  // Auto-dim does apply, but only to the overlay color — that reasoning
  // ("no single white to dim") holds for a ramp and not for the overlay,
  // which is exactly one distinguished color. With no overlay, auto-dim
  // stays inert here, as it was before.
  function applyIndexedImageTargets() {
    var bandCount = imagePalette.length
    var intensity = agitateEnabled ? agitateIntensity : 1
    var bands = new Array(bandCount + (imageOverlay ? 1 : 0))
    for (var b = 0; b < bandCount; b++) {
      bands[b] =
        intensity !== 1 ? dimColor(imagePalette[b], intensity) : imagePalette[b]
    }
    if (imageOverlay) {
      var overlayIntensity = intensity
      if (autoDimEnabled) overlayIntensity *= autoDimIntensity
      bands[bandCount] =
        overlayIntensity !== 1
          ? dimColor(imageOverlay.color, overlayIntensity)
          : imageOverlay.color
    }

    sim.applyImage({
      colors: bands,
      far: imageDepthFar,
      near: imageDepthNear,
      overlayThreshold: imageOverlay ? imageOverlay.threshold : null,
    })
  }

  // Enable image mode: imgData is any {width, height, data} RGBA source
  // (e.g. an ImageData from a file, URL, or another canvas). colors is
  // { black: Color, white: Color } drawn from the current palette.
  function setImageTargets(imgData, colors) {
    if (!imgData || !imgData.data || !imgData.width || !imgData.height) return
    if (!colors || !colors.black || !colors.white) return

    imageSourceData = imgData
    imagePalette = null
    imageColors = {
      black: normalizeColor(colors.black),
      white: normalizeColor(colors.white),
    }
    imageModeEnabled = true
    imageDirty = true
    invalidateTargets()
  }

  // Enable indexed image mode: the source's luma is quantized into one band
  // per palette entry, and each cell takes its band's color as its target.
  // palette is an ordered array of colors, darkest source luma first — for a
  // depth map that's farthest-to-nearest. Passing a two-entry palette is
  // *not* the same as setImageTargets: this quantizes evenly across the
  // depth range rather than thresholding, and ignores auto-threshold.
  //
  // overlay is optional: { data, color, threshold }, where data is a second
  // ImageData whose luma at or above threshold (default 128) makes a cell
  // take `color` instead of its band. Omit it and behavior is exactly what
  // it was before the argument existed, which is what the depth-map and
  // segments variations rely on.
  function setImageTargetsIndexed(imgData, palette, overlay) {
    if (!imgData || !imgData.data || !imgData.width || !imgData.height) return
    if (!palette || !palette.length) return

    imageSourceData = imgData
    imagePalette = palette.map(normalizeColor)
    imageColors = null
    // An overlay missing its data or color is dropped rather than
    // half-applied — a caller whose second video hasn't decoded a frame yet
    // should render as plain bands, not throw.
    imageOverlay =
      overlay && overlay.data && overlay.data.data && overlay.color
        ? {
            data: overlay.data,
            color: normalizeColor(overlay.color),
            threshold:
              overlay.threshold === undefined
                ? 128
                : Math.max(0, Math.min(255, overlay.threshold | 0)),
          }
        : null
    imageModeEnabled = true
    imageDirty = true
    invalidateTargets()
  }

  // True when indexed image mode is running with an overlay source.
  function isImageOverlayEnabled() {
    return imageModeEnabled && imagePalette !== null && imageOverlay !== null
  }

  // The source luma window spread across the palette (0-255 each). Narrowing
  // it concentrates every band on the range the subject actually occupies,
  // instead of wasting bands on empty headroom. Re-applies immediately if
  // indexed image mode is active, like the other live setters.
  function setImageDepthRange(far, near) {
    imageDepthFar = Math.max(0, Math.min(255, far | 0))
    imageDepthNear = Math.max(0, Math.min(255, near | 0))
    if (imageModeEnabled && imagePalette) invalidateTargets()
  }

  function getImageDepthRange() {
    return { far: imageDepthFar, near: imageDepthNear }
  }

  function isIndexedImageModeEnabled() {
    return imageModeEnabled && imagePalette !== null
  }

  // Disable image mode and fall back to the global targetColors list.
  function clearImageTargets() {
    imageModeEnabled = false
    imageSourceData = null
    imageColors = null
    imagePalette = null
    imageOverlay = null
    if (sim) sim.clearImage()
  }

  function isImageModeEnabled() {
    return imageModeEnabled
  }

  // Adjust the black/white luma cutoff used by sampleImageMask — lower
  // values classify more pixels as "white", higher values classify more as
  // "black". Re-applies immediately if image mode is active.
  function setImageThreshold(value) {
    imageThreshold = Math.max(0, Math.min(255, value | 0))
    if (imageModeEnabled) invalidateTargets()
  }

  function getImageThreshold() {
    return imageThreshold
  }

  // Dynamic contrast, approach A (see autoThresholdEnabled above).
  function setAutoThreshold(enabled) {
    autoThresholdEnabled = !!enabled
    if (imageModeEnabled) invalidateTargets()
  }

  function isAutoThresholdEnabled() {
    return autoThresholdEnabled
  }

  // The fraction of in-bounds pixels resolveAutoThreshold tries to keep
  // classified white (0..1). Re-applies immediately if image mode is
  // active, same as setImageThreshold.
  function setAutoThresholdTargetFraction(value) {
    autoThresholdTargetFraction = Math.max(0, Math.min(1, value))
    if (imageModeEnabled) invalidateTargets()
  }

  function getAutoThresholdTargetFraction() {
    return autoThresholdTargetFraction
  }

  // The cutoff actually in effect right now — the manual imageThreshold, or
  // (while auto threshold is on) whatever resolveAutoThreshold last picked.
  // Lets the UI reflect the live auto-computed value on the slider.
  function getEffectiveThreshold() {
    return autoThresholdEnabled ? lastAutoThreshold : imageThreshold
  }

  // Dynamic contrast, approach B (see autoDimEnabled above). Resets to full
  // brightness on toggle so re-enabling always starts from a known state.
  function setAutoDim(enabled) {
    autoDimEnabled = !!enabled
    autoDimIntensity = 1
    if (imageModeEnabled) invalidateTargets()
  }

  function isAutoDimEnabled() {
    return autoDimEnabled
  }

  // The coverage level (0..1) at which dimming bottoms out at
  // AUTO_DIM_MIN_INTENSITY — lower values make it dim more aggressively for
  // a given amount of white on screen. Re-applies immediately like the
  // other live setters.
  function setAutoDimCoverageMax(value) {
    autoDimCoverageMax = Math.max(0, Math.min(1, value))
    if (imageModeEnabled) invalidateTargets()
  }

  function getAutoDimCoverageMax() {
    return autoDimCoverageMax
  }

  // The most recently measured white-mask coverage (0..1) — lets the UI
  // show how close the current frame is to autoDimCoverageMax, since the
  // slider alone gives no feedback on what it's actually doing right now.
  function getAutoDimCoverage() {
    return lastAutoDimCoverage
  }

  // Feedback step for approach B: measure what fraction of the whole grid
  // the mask currently assigns to white — how much of the frame *wants* to
  // be white, independent of whether the population has caught up to it —
  // and map that coverage smoothly across [AUTO_DIM_COVERAGE_MIN,
  // autoDimCoverageMax] onto an intensity between 1 and
  // AUTO_DIM_MIN_INTENSITY. Throttled independently of stepInterval since
  // it only needs to track the source image, not the sim's per-step state.
  // Called from loop() before the generations it runs.
  function measureAutoDim(timestamp) {
    if (!autoDimEnabled || !imageModeEnabled) return
    // Indexed mode without an overlay has no single "white" to dim, so it
    // still bails. With one, the overlay *is* that single color, and its
    // cells carry the index one past the last band.
    if (imagePalette && !imageOverlay) return
    if (timestamp - lastAutoDimMeasure < AUTO_DIM_MEASURE_INTERVAL_MS) return
    lastAutoDimMeasure = timestamp

    var overlayIndex = imagePalette ? imagePalette.length : 1
    var grid = measureSize()
    var mask = imagePalette
      ? sampleImageIndices(imageSourceData, grid.cols, grid.rows, overlayIndex)
      : measureImageMask()
    var size = mask.length
    var whiteCount = 0
    for (var idx = 0; idx < size; idx++) {
      if (mask[idx] === overlayIndex) whiteCount++
    }
    var coverage = size > 0 ? whiteCount / size : 0
    lastAutoDimCoverage = coverage

    var span = autoDimCoverageMax - AUTO_DIM_COVERAGE_MIN
    var t = span > 0 ? (coverage - AUTO_DIM_COVERAGE_MIN) / span : 0
    t = t < 0 ? 0 : t > 1 ? 1 : t
    autoDimIntensity = 1 - t * (1 - AUTO_DIM_MIN_INTENSITY)
    invalidateTargets()
  }

  // Dynamic contrast, approach C ("agitate" — see agitateEnabled above).
  // Resets to full brightness on toggle for the same reason as setAutoDim.
  function setAgitateTarget(enabled) {
    agitateEnabled = !!enabled
    agitateIntensity = 1
    if (imageModeEnabled) invalidateTargets()
  }

  function isAgitateTargetEnabled() {
    return agitateEnabled
  }

  // Pick a fresh intensity every tick — one step dimmer than base, one step
  // brighter, or unchanged — so the white target never sits still long
  // enough for the population to fully settle on it. Always relative to the
  // true base color (1), never to the previous tick's result, so it can't
  // drift down and linger there. The interval itself is jittered so the
  // nudges don't land on a mechanically regular beat. No measurement of the
  // population involved. Called from loop() before the generations it runs.
  function agitateTargetColor(timestamp) {
    if (!agitateEnabled || !imageModeEnabled) return
    if (timestamp < nextAgitateTick) return
    nextAgitateTick =
      timestamp +
      AGITATE_INTERVAL_MS +
      (Math.random() * 2 - 1) * AGITATE_INTERVAL_JITTER_MS

    var pick = (Math.random() * 3) | 0 // 0 = dimmer, 1 = unchanged, 2 = brighter
    agitateIntensity =
      pick === 0 ? 1 - AGITATE_STEP : pick === 2 ? 1 + AGITATE_STEP : 1
    invalidateTargets()
  }

  // The grid's colors for UI polling and strategies. On grids over 256 cells across
  // this is an even sample of them, so use proportions of the returned xDim * yDim
  // rather than counts. Up to ~100ms old.
  function getPopulation() {
    var snapshot = (sim && sim.snapshot()) || {
      width: 1,
      height: 1,
      data: [40, 40, 40, 255], // where every population starts
    }
    var result = []
    for (var y = 0, i = 0; y < snapshot.height; y++) {
      var row = []
      for (var x = 0; x < snapshot.width; x++, i += 4) {
        row.push({
          red: snapshot.data[i],
          green: snapshot.data[i + 1],
          blue: snapshot.data[i + 2],
        })
      }
      result.push(row)
    }
    return { population: result, xDim: snapshot.width, yDim: snapshot.height }
  }

  // The color on screen at a point of the canvas, both 0-1 from the top left. Null
  // until something has been drawn.
  function getDisplayedColor(x, y) {
    var snapshot = sim && sim.snapshot()
    if (!snapshot) return null
    var col = Math.max(
      0,
      Math.min(snapshot.width - 1, (x * snapshot.width) | 0)
    )
    var row = Math.max(
      0,
      Math.min(snapshot.height - 1, (y * snapshot.height) | 0)
    )
    var i = (row * snapshot.width + col) * 4
    var r = snapshot.data[i]
    var g = snapshot.data[i + 1]
    var b = snapshot.data[i + 2]
    if (grayscale) r = g = b = (r * 77 + g * 150 + b * 29) >> 8
    return { r: r, g: g, b: b }
  }

  return {
    init: init,
    show: startSimulation,
    hide: stopSimulation,
    configure: configure,
    setStepInterval: setStepInterval,
    getStepInterval: getStepInterval,
    setMutationRate: setMutationRate,
    setGrayscale: setGrayscale,
    setTargetColors: setTargetColors,
    getTargetColors: getTargetColors,
    getPopulation: getPopulation,
    getDisplayedColor: getDisplayedColor,
    setImageTargets: setImageTargets,
    setImageTargetsIndexed: setImageTargetsIndexed,
    setImageDepthRange: setImageDepthRange,
    getImageDepthRange: getImageDepthRange,
    isIndexedImageModeEnabled: isIndexedImageModeEnabled,
    isImageOverlayEnabled: isImageOverlayEnabled,
    clearImageTargets: clearImageTargets,
    isImageModeEnabled: isImageModeEnabled,
    setImageThreshold: setImageThreshold,
    getImageThreshold: getImageThreshold,
    setAutoThreshold: setAutoThreshold,
    isAutoThresholdEnabled: isAutoThresholdEnabled,
    setAutoThresholdTargetFraction: setAutoThresholdTargetFraction,
    getAutoThresholdTargetFraction: getAutoThresholdTargetFraction,
    getEffectiveThreshold: getEffectiveThreshold,
    setAutoDim: setAutoDim,
    isAutoDimEnabled: isAutoDimEnabled,
    setAutoDimCoverageMax: setAutoDimCoverageMax,
    getAutoDimCoverageMax: getAutoDimCoverageMax,
    getAutoDimCoverage: getAutoDimCoverage,
    setAgitateTarget: setAgitateTarget,
    isAgitateTargetEnabled: isAgitateTargetEnabled,
    getFps: getFps,
  }
})()
