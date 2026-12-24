// The simulation core, in WebGL2. One fragment-shader pass is one generation: every
// cell reads only the previous generation, so all of them breed at once.
//
// A cell is one RGBA32UI texel. The 24 genes only ever express 5 bits each, so they
// are stored as five 24-bit planes:
//   x = plane0 | plane4[0..7]   << 24
//   y = plane1 | plane4[8..15]  << 24
//   z = plane2 | plane4[16..23] << 24
//   w = plane3 | parentDirection << 24   (0-7 = neighbour, 8 = self)
// Planes 0-2 are the gene's power of two, planes 3-4 its color channel. The decoded
// color goes to a second attachment so neighbours never re-decode a genome.
//
// spikes/gpu/reference.js is the same rule on the CPU and must match bit for bit;
// spikes/gpu/index.html checks that. chromoton.js is the public API around this.

// Genes [13, 11, 21, 19, 29, 27, 0...] in that layout: a flat dark grey.
const START_STATE = new Uint32Array([0x3c00003f, 0x2a, 0x15, 0x8000033])
const START_COLOR = new Uint32Array([40, 40, 40, 255])
const MAX_TARGETS = 64
const SNAPSHOT_SIZE = 256
// Generations are submitted ahead of the GPU, so cap how far ahead.
const MAX_PENDING = 2
const MAX_BATCH = 32
const SLOW_BATCH_MS = 34

const VERTEX = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`

const STEP = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform usampler2D uState;
uniform usampler2D uColor;
uniform usampler2D uTargetMap;
uniform bool uUseMap;
uniform bool uJudgeMine;
uniform ivec3 uTargets[${MAX_TARGETS}];
uniform int uTargetCount;
uniform uint uGen;
uniform uint uSeed;
uniform uint uMutationLimit;
layout(location = 0) out uvec4 outState;
layout(location = 1) out uvec4 outColor;

const ivec2 DIR[9] = ivec2[9](
  ivec2(-1,-1), ivec2(1,1), ivec2(1,-1), ivec2(-1,1), ivec2(0,-1),
  ivec2(0,1), ivec2(1,0), ivec2(-1,0), ivec2(0,0));
const uint SELF = 8u;

uvec4 pcg4d(uvec4 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.w; v.y += v.z * v.x; v.z += v.x * v.y; v.w += v.y * v.z;
  v ^= v >> 16u;
  v.x += v.y * v.w; v.y += v.z * v.x; v.z += v.x * v.y; v.w += v.y * v.z;
  return v;
}

uvec3 popcount(uvec3 v) {
  v -= (v >> 1u) & 0x55555555u;
  v = (v & 0x33333333u) + ((v >> 2u) & 0x33333333u);
  return (((v + (v >> 4u)) & 0x0f0f0f0fu) * 0x01010101u) >> 24u;
}

uvec3 decode(uvec4 s) {
  uint p4 = (s.x >> 24u) | ((s.y >> 24u) << 8u) | ((s.z >> 24u) << 16u);
  uint p3 = s.w & 0xffffffu;
  uvec3 channel = uvec3(p3 & ~p4, p4 & ~p3, p3 & p4);
  uvec3 sum = uvec3(0u);
  for (uint k = 0u; k < 8u; k++) {
    uint sel = ((k & 1u) != 0u ? s.x : ~s.x)
             & ((k & 2u) != 0u ? s.y : ~s.y)
             & ((k & 4u) != 0u ? s.z : ~s.z);
    sum += popcount(channel & sel) << k;
  }
  return min(sum, uvec3(255u));
}

int dist(ivec3 a, ivec3 b) {
  ivec3 d = abs(a - b);
  return d.x + d.y + d.z;
}

int deviance(ivec3 c, ivec2 cell) {
  if (uUseMap) return dist(c, ivec3(texelFetch(uTargetMap, cell, 0).rgb));
  int best = 1 << 30;
  for (int t = 0; t < uTargetCount; t++) best = min(best, dist(c, uTargets[t]));
  return best;
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 size = textureSize(uState, 0);
  uvec4 self = texelFetch(uState, p, 0);
  ivec2 parent = p + DIR[self.w >> 24u];

  uint first = pcg4d(uvec4(p, uGen, uSeed)).w & 7u;
  int best = 1 << 30;
  uint pick = SELF;
  uvec4 mate = self;
  for (uint k = 0u; k < 8u; k++) {
    uint d = (first + k) & 7u;
    ivec2 q = p + DIR[d];
    if (any(lessThan(q, ivec2(0))) || any(greaterThanEqual(q, size))) continue;
    if (parent == q) continue;
    uvec4 other = texelFetch(uState, q, 0);
    if (parent == q + DIR[other.w >> 24u]) continue;
    int v = deviance(ivec3(texelFetch(uColor, q, 0).rgb), uJudgeMine ? p : q);
    if (v < best) { best = v; pick = d; mate = other; }
  }

  uvec4 child = self;
  if (pick != SELF) {
    uvec4 mask = pcg4d(uvec4(p, uGen, uSeed + 2u));
    child = (self & mask) | (mate & ~mask);
    uvec4 r = pcg4d(uvec4(p, uGen, uSeed + 3u));
    if (r.x < uMutationLimit) {
      uint gene = r.y % 24u;
      uint bit = r.z % 7u;
      if (bit < 4u) child[bit] ^= 1u << gene;
      else if (bit == 4u) child[gene >> 3u] ^= 1u << (24u + (gene & 7u));
    }
  }
  child.w = (child.w & 0xffffffu) | (pick << 24u);
  outState = child;
  outColor = uvec4(decode(child), 255u);
}`

// Image mode: which target color each cell pursues, from a source image scaled to fit
// the grid ("contain") and centered. Integer arithmetic throughout, so the edges land
// on the same source pixel at every resolution.
const TARGETS = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform usampler2D uImage;
uniform usampler2D uOverlay;
uniform bool uUseOverlay;
uniform int uOverlayThreshold;
uniform ivec2 uGrid;
uniform int uThreshold;   // black/white cutoff, or -1 to split luma into bands
uniform ivec2 uDepth;     // luma window spread across the bands: far, near
uniform int uBands;
uniform ivec3 uColors[${MAX_TARGETS}]; // one per band, then the overlay's
out uvec4 target;

// Luma of the source pixel under this cell, or -1 outside the image.
int luma(usampler2D image) {
  ivec2 size = textureSize(image, 0);
  ivec2 fit = uGrid.x * size.y <= uGrid.y * size.x
    ? ivec2(uGrid.x, size.x) : ivec2(uGrid.y, size.y);
  ivec2 at = (2 * ivec2(gl_FragCoord.xy) - uGrid) * fit.y + size * fit.x;
  if (any(lessThan(at, ivec2(0)))) return -1;
  at /= 2 * fit.x;
  if (any(greaterThanEqual(at, size))) return -1;
  uvec3 c = texelFetch(image, at, 0).rgb;
  return int((c.r * 77u + c.g * 150u + c.b * 29u) >> 8u);
}

void main() {
  int l = luma(uImage);
  int index = 0;
  if (uThreshold >= 0) index = l >= uThreshold ? 1 : 0;
  else {
    int span = uDepth.y - uDepth.x;
    if (l >= 0 && span > 0)
      index = min(clamp(l - uDepth.x, 0, span) * uBands / span, uBands - 1);
    if (uUseOverlay && luma(uOverlay) >= uOverlayThreshold) index = uBands;
  }
  target = uvec4(uColors[index], 255);
}`

const SHOW = `#version 300 es
precision highp float;
precision highp usampler2D;
uniform usampler2D uColor;
uniform vec2 uCanvas;
uniform bool uFlip;
uniform bool uGrayscale;
out vec4 color;
void main() {
  ivec2 size = textureSize(uColor, 0);
  vec2 uv = gl_FragCoord.xy / uCanvas;
  if (uFlip) uv.y = 1.0 - uv.y;
  uvec3 c = texelFetch(uColor, ivec2(uv * vec2(size)), 0).rgb;
  if (uGrayscale) c = uvec3((c.r * 77u + c.g * 150u + c.b * 29u) >> 8u);
  color = vec4(vec3(c) / 255.0, 1.0);
}`

function link(gl, fragment) {
  const program = gl.createProgram()
  for (const [type, source] of [
    [gl.VERTEX_SHADER, VERTEX],
    [gl.FRAGMENT_SHADER, fragment],
  ]) {
    const shader = gl.createShader(type)
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
      throw new Error(gl.getShaderInfoLog(shader))
    gl.attachShader(program, shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS))
    throw new Error(gl.getProgramInfoLog(program))
  const locations = {}
  const at = (name) =>
    (locations[name] ??= gl.getUniformLocation(program, name))
  return { program, at }
}

// Compiling takes long enough to notice when the grid is resized, so programs
// outlive any one simulation.
const programs = new WeakMap()
function programsFor(gl) {
  if (!programs.has(gl))
    programs.set(gl, {
      stepper: link(gl, STEP),
      shower: link(gl, SHOW),
      targeter: link(gl, TARGETS),
    })
  return programs.get(gl)
}

/** Call when a lost context comes back: everything made with it is gone. */
export const forgetPrograms = (gl) => programs.delete(gl)

function texture(gl, internal, W, H, format, type) {
  const t = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, t)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texImage2D(gl.TEXTURE_2D, 0, internal, W, H, 0, format, type, null)
  return t
}

function framebuffer(gl, ...textures) {
  const fbo = gl.createFramebuffer()
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
  const attachments = textures.map((t, i) => {
    const slot = gl.COLOR_ATTACHMENT0 + i
    gl.framebufferTexture2D(gl.FRAMEBUFFER, slot, gl.TEXTURE_2D, t, 0)
    return slot
  })
  gl.drawBuffers(attachments)
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
    throw new Error('Integer render targets are not supported here')
  return fbo
}

const flatten = (colors) => {
  if (colors.length > MAX_TARGETS)
    throw new Error(`At most ${MAX_TARGETS} target colors`)
  return Int32Array.from(colors.flatMap((c) => [c.red, c.green, c.blue]))
}

export function createGpuSim(
  gl,
  { width: W, height: H, seed = 1, mutationRate = 0.002 }
) {
  const { stepper, shower, targeter } = programsFor(gl)
  const vao = gl.createVertexArray()
  const byteTexture = (w, h) =>
    texture(gl, gl.RGBA8UI, w, h, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE)

  const sides = [0, 1].map(() => {
    const state = texture(
      gl,
      gl.RGBA32UI,
      W,
      H,
      gl.RGBA_INTEGER,
      gl.UNSIGNED_INT
    )
    const color = byteTexture(W, H)
    const fbo = framebuffer(gl, state, color)
    gl.clearBufferuiv(gl.COLOR, 0, START_STATE)
    gl.clearBufferuiv(gl.COLOR, 1, START_COLOR)
    return { state, color, fbo }
  })
  const map = byteTexture(W, H)
  const mapFbo = framebuffer(gl, map)

  // A small copy of the grid that the page can look at (see poll).
  const shrink = Math.max(1, Math.max(W, H) / SNAPSHOT_SIZE)
  const snapW = Math.max(1, Math.round(W / shrink))
  const snapH = Math.max(1, Math.round(H / shrink))
  const snapTexture = texture(
    gl,
    gl.RGBA8,
    snapW,
    snapH,
    gl.RGBA,
    gl.UNSIGNED_BYTE
  )
  const snapFbo = framebuffer(gl, snapTexture)
  let snapBuffer = null
  let snapFence = null
  let snapshot = null

  const images = {} // source textures, reallocated when their size changes
  const pending = [] // submitted batches the GPU has not finished
  let batchLimit = 1
  let gen = 0
  let targets = new Int32Array(3)
  let useMap = false
  let judgeMine = false
  const bind = (unit, tex) => {
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(gl.TEXTURE_2D, tex)
  }
  const pass = (program, fbo, w, h) => {
    gl.useProgram(program.program)
    gl.bindVertexArray(vao)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.viewport(0, 0, w, h)
  }
  const done = (sync) => {
    if (gl.clientWaitSync(sync, 0, 0) === gl.TIMEOUT_EXPIRED) return false
    gl.deleteSync(sync)
    return true
  }

  function step(count = 1) {
    pass(stepper, sides[0].fbo, W, H)
    gl.uniform1i(stepper.at('uState'), 0)
    gl.uniform1i(stepper.at('uColor'), 1)
    gl.uniform1i(stepper.at('uTargetMap'), 2)
    gl.uniform1i(stepper.at('uUseMap'), useMap)
    gl.uniform1i(stepper.at('uJudgeMine'), judgeMine)
    gl.uniform3iv(stepper.at('uTargets'), targets)
    gl.uniform1i(stepper.at('uTargetCount'), targets.length / 3)
    gl.uniform1ui(stepper.at('uSeed'), seed)
    gl.uniform1ui(
      stepper.at('uMutationLimit'),
      Math.min(0xffffffff, Math.floor(mutationRate * 4294967296))
    )
    bind(2, map)
    const uGen = stepper.at('uGen')
    for (let i = 0; i < count; i++) {
      const from = sides[gen & 1]
      gl.uniform1ui(uGen, gen)
      bind(0, from.state)
      bind(1, from.color)
      gl.bindFramebuffer(gl.FRAMEBUFFER, sides[(gen + 1) & 1].fbo)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      gen++
    }
  }

  function show(fbo, w, h, flip, grayscale) {
    pass(shower, fbo, w, h)
    bind(0, sides[gen & 1].color)
    gl.uniform1i(shower.at('uColor'), 0)
    gl.uniform2f(shower.at('uCanvas'), w, h)
    gl.uniform1i(shower.at('uFlip'), flip)
    gl.uniform1i(shower.at('uGrayscale'), grayscale)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  function readBack(fbo, type, out, w = W, h = H) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.readPixels(0, 0, w, h, gl.RGBA_INTEGER, type, out)
    return out
  }
  const readState = (w = W, h = H) =>
    readBack(
      sides[gen & 1].fbo,
      gl.UNSIGNED_INT,
      new Uint32Array(w * h * 4),
      w,
      h
    )

  function uploadImage(name, unit, image) {
    const { width, height, data } = image
    let slot = images[name]
    if (!slot || slot.width !== width || slot.height !== height) {
      if (slot) gl.deleteTexture(slot.texture)
      slot = images[name] = {
        width,
        height,
        texture: byteTexture(width, height),
      }
    }
    bind(unit, slot.texture)
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      width,
      height,
      gl.RGBA_INTEGER,
      gl.UNSIGNED_BYTE,
      new Uint8Array(data.buffer, data.byteOffset, width * height * 4)
    )
  }

  return {
    width: W,
    height: H,
    step,
    draw: (grayscale = false) =>
      show(
        null,
        gl.drawingBufferWidth,
        gl.drawingBufferHeight,
        true,
        grayscale
      ),
    readState,
    readTargets: () =>
      readBack(mapFbo, gl.UNSIGNED_BYTE, new Uint8Array(W * H * 4)),
    // Reading one texel back is the reliable way to wait for the GPU.
    finish: () => readState(1, 1),
    setMutationRate: (rate) => (mutationRate = rate),

    // How many generations may be submitted now: 0 while the GPU is behind, more as
    // it proves quick. Without this a slow GPU queues seconds of work and the page
    // stops responding.
    budget(now) {
      while (pending.length && done(pending[0].sync)) {
        const { at, count } = pending.shift()
        if (now - at > SLOW_BATCH_MS) batchLimit = Math.max(1, count >> 1)
        else if (count >= batchLimit)
          batchLimit = Math.min(MAX_BATCH, batchLimit + 1)
      }
      return pending.length < MAX_PENDING ? batchLimit : 0
    },
    submitted(now, count) {
      pending.push({
        at: now,
        count,
        sync: gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0),
      })
      gl.flush()
    },

    // Copies the grid into a buffer and collects it on a later call, so the page
    // never waits for the GPU. Exact up to 256 cells a side, point samples above.
    poll(wanted) {
      if (snapFence && done(snapFence)) {
        snapFence = null
        const data = new Uint8Array(snapW * snapH * 4)
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, snapBuffer)
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, data)
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
        gl.deleteBuffer(snapBuffer)
        snapshot = { width: snapW, height: snapH, data }
      }
      if (!wanted || snapFence) return false
      show(snapFbo, snapW, snapH, false, false)
      // A new buffer each time: Chrome warns when one is reused, even once read.
      snapBuffer = gl.createBuffer()
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, snapBuffer)
      gl.bufferData(gl.PIXEL_PACK_BUFFER, snapW * snapH * 4, gl.STREAM_READ)
      gl.readPixels(0, 0, snapW, snapH, gl.RGBA, gl.UNSIGNED_BYTE, 0)
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null)
      snapFence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
      gl.flush()
      return true
    },
    snapshot: () => snapshot,

    // 'theirs' scores a mate against the target of the cell it sits on, 'mine'
    // against the chooser's own. They only differ in image mode.
    setJudge: (value) => (judgeMine = value === 'mine'),
    setTargets: (colors) => (targets = flatten(colors)),
    setImage: (image) => uploadImage('image', 0, image),
    setOverlay: (image) => uploadImage('overlay', 1, image),
    // colors is one per band, plus the overlay's if there is one. With a
    // threshold it is [black, white] and far/near are ignored.
    applyImage({
      colors,
      threshold = -1,
      far = 0,
      near = 255,
      overlayThreshold = null,
    }) {
      const overlay = overlayThreshold !== null
      pass(targeter, mapFbo, W, H)
      bind(0, images.image.texture)
      bind(1, (overlay ? images.overlay : images.image).texture)
      gl.uniform1i(targeter.at('uImage'), 0)
      gl.uniform1i(targeter.at('uOverlay'), 1)
      gl.uniform1i(targeter.at('uUseOverlay'), overlay)
      gl.uniform1i(targeter.at('uOverlayThreshold'), overlayThreshold ?? 0)
      gl.uniform2i(targeter.at('uGrid'), W, H)
      gl.uniform1i(targeter.at('uThreshold'), threshold)
      gl.uniform2i(targeter.at('uDepth'), far, near)
      gl.uniform1i(targeter.at('uBands'), colors.length - (overlay ? 1 : 0))
      gl.uniform3iv(targeter.at('uColors'), flatten(colors))
      gl.drawArrays(gl.TRIANGLES, 0, 3)
      useMap = true
    },
    clearImage: () => (useMap = false),

    dispose() {
      for (const p of pending) gl.deleteSync(p.sync)
      if (snapFence) gl.deleteSync(snapFence)
      for (const s of sides) {
        gl.deleteFramebuffer(s.fbo)
        gl.deleteTexture(s.state)
        gl.deleteTexture(s.color)
      }
      for (const slot of Object.values(images)) gl.deleteTexture(slot.texture)
      gl.deleteFramebuffer(mapFbo)
      gl.deleteTexture(map)
      gl.deleteFramebuffer(snapFbo)
      gl.deleteTexture(snapTexture)
      gl.deleteBuffer(snapBuffer)
      gl.deleteVertexArray(vao)
    },
  }
}
