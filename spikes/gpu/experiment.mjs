// Compares the shipping engine with the GPU-friendly rules in reference.js.
//   node spikes/gpu/experiment.mjs [outDir]    (outDir also gets PPM stills)
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { performance } from 'node:perf_hooks'
import { createReference } from './reference.js'

const engineSource = fs.readFileSync(
  new URL('../../chromoton.js', import.meta.url),
  'utf8'
)
const rgb = (r, g, b) => r | (g << 8) | (b << 16)
const unpack = (c) => ({ r: c & 255, g: (c >> 8) & 255, b: (c >> 16) & 255 })

function createEngine(W, H) {
  let frame
  let pixels
  const ctx = {
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: (img) => (pixels = img.data),
  }
  const window = {}
  vm.runInNewContext(engineSource, {
    window,
    requestAnimationFrame: (cb) => (frame = cb),
    cancelAnimationFrame() {},
  })
  const sim = window.chromoton
  sim.configure({ width: W, height: H })
  sim.setTargetColors([{ r: 0, g: 0, b: 0 }])
  sim.setStepInterval(1)
  sim.show({ getElementsByClassName: () => [{ getContext: () => ctx }] })
  let t = 1000
  return {
    step: () => frame((t += 100)),
    setTargets: (list) => sim.setTargetColors(list.map(unpack)),
    // Bands are nearest-sampled 1:1, so luma 0 / 255 selects either color.
    setMask(mask, a, b) {
      const data = new Uint8ClampedArray(W * H * 4)
      mask.forEach((m, i) => data.fill(m ? 255 : 0, i * 4, i * 4 + 4))
      sim.setImageTargets(
        { width: W, height: H, data },
        { black: unpack(a), white: unpack(b) }
      )
    },
    colors() {
      const out = new Uint32Array(W * H)
      for (let i = 0; i < out.length; i++)
        out[i] = rgb(pixels[i * 4], pixels[i * 4 + 1], pixels[i * 4 + 2])
      return out
    },
    population: () => sim.getPopulation().population,
  }
}

function createCandidate(W, H, options) {
  const sim = createReference({ width: W, height: H, ...options })
  return {
    step: sim.step,
    setTargets: sim.setTargets,
    setMask: (mask, a, b) =>
      sim.setTargetMap(Uint32Array.from(mask, (m) => (m ? b : a))),
    colors: () => sim.colors().slice(),
  }
}

const dist = (a, b) => {
  const p = unpack(a)
  const q = unpack(b)
  return Math.abs(p.r - q.r) + Math.abs(p.g - q.g) + Math.abs(p.b - q.b)
}
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length
const RULES = {
  engine: null,
  free: { rule: 'free' },
  capped: { rule: 'capped' },
  tournament: { rule: 'tournament' },
  blocks: { rule: 'blocks' },
  'free+mine': { rule: 'free', judge: 'mine' },
}
const make = (name, W, H, seed) =>
  name === 'engine'
    ? createEngine(W, H)
    : createCandidate(W, H, { ...RULES[name], seed: seed * 1000 + 7 })

const outDir = process.argv[2]
function still(name, W, H, colors) {
  if (!outDir) return
  fs.mkdirSync(outDir, { recursive: true })
  const body = Buffer.alloc(W * H * 3)
  colors.forEach((c, i) => {
    body[i * 3] = c & 255
    body[i * 3 + 1] = (c >> 8) & 255
    body[i * 3 + 2] = (c >> 16) & 255
  })
  fs.writeFileSync(
    path.join(outDir, `${name}.ppm`),
    Buffer.concat([Buffer.from(`P6 ${W} ${H} 255\n`), body])
  )
}

const W = 160
const H = 90
const SEEDS = [1, 2, 3, 4, 5]
const table = (rows) => console.table(rows)

// 1. Free-running: 3 global targets, then replace the most-matched one.
{
  const A = [rgb(230, 60, 40), rgb(20, 90, 160), rgb(240, 200, 90)]
  const swapIn = rgb(40, 160, 110)
  const near = (c, list) => Math.min(...list.map((t) => dist(c, t)))
  const rows = {}
  for (const name of Object.keys(RULES)) {
    if (name === 'free+mine') continue // identical to free without an image
    const acc = {}
    const add = (k, v) => (acc[k] ||= []).push(v)
    for (const seed of SEEDS) {
      const sim = make(name, W, H, seed)
      sim.setTargets(A)
      const matched = (cols, list) =>
        mean(Array.from(cols, (c) => (near(c, list) <= 20 ? 100 : 0)))
      for (let s = 1; s <= 200; s++) {
        sim.step()
        if (s === 50) add('match% @50', matched(sim.colors(), A))
        if (s === 50 && seed === 1) still(`free-50-${name}`, W, H, sim.colors())
      }
      const c200 = sim.colors()
      if (seed === 1) still(`free-200-${name}`, W, H, c200)
      add('match% @200', matched(c200, A))
      let edge = 0
      for (let y = 0; y < H; y++)
        for (let x = 1; x < W; x++)
          edge += dist(c200[y * W + x], c200[y * W + x - 1])
      add('grain', edge / (H * (W - 1)))
      sim.step()
      const c201 = sim.colors()
      add(
        'changed%/step',
        mean(Array.from(c201, (c, i) => (c !== c200[i]) * 100))
      )
      const counts = A.map((t) =>
        c201.reduce((s, c) => s + (dist(c, t) <= 20), 0)
      )
      const B = A.slice()
      B[counts.indexOf(Math.max(...counts))] = swapIn
      sim.setTargets(B)
      for (let s = 1; s <= 100; s++) sim.step()
      add('match% swap+100', matched(sim.colors(), B))
    }
    rows[name] = Object.fromEntries(
      Object.entries(acc).map(([k, v]) => [k, +mean(v).toFixed(1)])
    )
  }
  console.log(`\nFree-running, ${W}x${H}, mean of ${SEEDS.length} runs`)
  table(rows)
}

// 2. Image mode: a disc that jumps sideways every `hold` steps.
{
  const dark = rgb(13, 13, 13)
  const light = rgb(242, 242, 242)
  const disc = (cx) =>
    Uint8Array.from({ length: W * H }, (_, i) =>
      Math.hypot((i % W) - cx, ((i / W) | 0) - H / 2) < 28 ? 1 : 0
    )
  const rows = {}
  for (const name of Object.keys(RULES)) {
    const acc = {}
    const add = (k, v) => (acc[k] ||= []).push(v)
    for (const seed of SEEDS) {
      const sim = make(name, W, H, seed)
      const error = (mask) =>
        mean(
          Array.from(sim.colors(), (c, i) => dist(c, mask[i] ? light : dark))
        )
      let mask = disc(55)
      sim.setMask(mask, dark, light)
      for (let s = 0; s < 200; s++) sim.step()
      add('error settled', error(mask))
      if (seed === 1) still(`image-200-${name}`, W, H, sim.colors())
      mask = disc(75)
      sim.setMask(mask, dark, light)
      for (let s = 1; s <= 40; s++) {
        sim.step()
        if (s === 10) add('error move+10', error(mask))
        if (s === 10 && seed === 1)
          still(`image-move10-${name}`, W, H, sim.colors())
        if (s === 40) add('error move+40', error(mask))
      }
    }
    rows[name] = Object.fromEntries(
      Object.entries(acc).map(([k, v]) => [k, +mean(v).toFixed(1)])
    )
  }
  console.log('\nImage mode (error = mean RGB distance from target, 0-765)')
  table(rows)
}

// 3. Current engine cost, including its pixel copy but no real canvas.
{
  const rows = {}
  for (const [w, h] of [
    [240, 135],
    [320, 180],
    [480, 270],
    [640, 360],
  ]) {
    const sim = createEngine(w, h)
    sim.setTargets([rgb(230, 60, 40), rgb(20, 90, 160), rgb(240, 200, 90)])
    for (let i = 0; i < 20; i++) sim.step()
    const time = (f, n) => {
      const t = []
      for (let i = 0; i < n; i++) {
        const a = performance.now()
        f()
        t.push(performance.now() - a)
      }
      return +t.sort((a, b) => a - b)[n >> 1].toFixed(1)
    }
    rows[`${w}x${h}`] = {
      'step ms': time(sim.step, 25),
      'getPopulation ms': time(sim.population, 5),
    }
  }
  console.log('\nCurrent engine, median ms on this machine')
  table(rows)
}
