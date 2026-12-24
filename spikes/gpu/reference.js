// CPU reference for the GPU candidates: every rule here reads only the previous
// generation, so each cell can be computed independently (one shader
// invocation per cell). chromoton-gpu.js ports the 'free' rule and must match it bit for bit.
//
// A cell is 4 x u32. The engine's 24 genes only ever express 5 bits each, so
// they are stored as five 24-bit planes:
//   w0 = plane0 | plane4[0..7]   << 24
//   w1 = plane1 | plane4[8..15]  << 24
//   w2 = plane2 | plane4[16..23] << 24
//   w3 = plane3 | parentDirection << 24   (0-7 = neighbour, 8 = self)
// Planes 0-2 are the gene's power of two, planes 3-4 its color channel.

export const DX = [-1, 1, 1, -1, 0, 0, 1, -1]
export const DY = [-1, 1, -1, 1, -1, 1, 0, 0]
export const SELF = 8
const DEFAULT_GENES = [13, 11, 21, 19, 29, 27]

export function packGenes(genes, parent = SELF) {
  const p = [0, 0, 0, 0, 0]
  for (let i = 0; i < 24; i++)
    for (let b = 0; b < 5; b++) p[b] |= (((genes[i] || 0) >> b) & 1) << i
  return [
    (p[0] | ((p[4] & 0xff) << 24)) >>> 0,
    (p[1] | (((p[4] >> 8) & 0xff) << 24)) >>> 0,
    (p[2] | (((p[4] >> 16) & 0xff) << 24)) >>> 0,
    (p[3] | (parent << 24)) >>> 0,
  ]
}

function popcount(v) {
  v -= (v >>> 1) & 0x55555555
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333)
  return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24
}

// Returns 0xBBGGRR.
export function decode(w0, w1, w2, w3) {
  const p4 = (w0 >>> 24) | ((w1 >>> 24) << 8) | ((w2 >>> 24) << 16)
  const p3 = w3 & 0xffffff
  const isR = p3 & ~p4
  const isG = p4 & ~p3
  const isB = p3 & p4
  let r = 0
  let g = 0
  let b = 0
  for (let k = 0; k < 8; k++) {
    const sel = (k & 1 ? w0 : ~w0) & (k & 2 ? w1 : ~w1) & (k & 4 ? w2 : ~w2)
    r += popcount(sel & isR) << k
    g += popcount(sel & isG) << k
    b += popcount(sel & isB) << k
  }
  return Math.min(r, 255) | (Math.min(g, 255) << 8) | (Math.min(b, 255) << 16)
}

// pcg4d (Jarzynski & Olano): stateless, so every cell gets its own stream.
export function pcg4d(x, y, z, w, out) {
  x = (Math.imul(x, 1664525) + 1013904223) | 0
  y = (Math.imul(y, 1664525) + 1013904223) | 0
  z = (Math.imul(z, 1664525) + 1013904223) | 0
  w = (Math.imul(w, 1664525) + 1013904223) | 0
  x = (x + Math.imul(y, w)) | 0
  y = (y + Math.imul(z, x)) | 0
  z = (z + Math.imul(x, y)) | 0
  w = (w + Math.imul(y, z)) | 0
  x ^= x >>> 16
  y ^= y >>> 16
  z ^= z >>> 16
  w ^= w >>> 16
  x = (x + Math.imul(y, w)) | 0
  y = (y + Math.imul(z, x)) | 0
  z = (z + Math.imul(x, y)) | 0
  w = (w + Math.imul(y, z)) | 0
  out[0] = x >>> 0
  out[1] = y >>> 0
  out[2] = z >>> 0
  out[3] = w >>> 0
}

const dist = (c, t) =>
  Math.abs((c & 255) - (t & 255)) +
  Math.abs(((c >> 8) & 255) - ((t >> 8) & 255)) +
  Math.abs(((c >> 16) & 255) - ((t >> 16) & 255))

// rule: 'free'       best eligible neighbour, no limit on matings
//       'capped'     same, but each cell accepts at most 4 suitors (extra pass)
//       'tournament' fitter of two random eligible neighbours
//       'blocks'     best partner inside a 2x2 block whose offset alternates
// judge: 'theirs'    a mate is scored against the target of the cell it sits on
//                    (what the engine does); 'mine' scores it against the chooser's
export function createReference({
  width: W,
  height: H,
  rule = 'free',
  judge = 'theirs',
  mutationRate = 0.002,
  seed = 1,
}) {
  const n = W * H
  let cur = new Uint32Array(n * 4)
  let next = new Uint32Array(n * 4)
  const color = new Uint32Array(n)
  const choice = new Uint8Array(n)
  const dev = new Int32Array(n)
  let targets = [0]
  let targetMap = null
  let gen = 0
  const rnd = new Uint32Array(4)
  const mutationLimit = Math.floor(mutationRate * 4294967296)

  const start = packGenes(DEFAULT_GENES)
  for (let i = 0; i < n; i++) cur.set(start, i * 4)
  recolor()

  function recolor() {
    for (let i = 0, o = 0; i < n; i++, o += 4)
      color[i] = decode(cur[o], cur[o + 1], cur[o + 2], cur[o + 3])
  }

  function deviance(c, cell) {
    if (targetMap) return dist(c, targetMap[cell])
    let best = 1 << 30
    for (const t of targets) best = Math.min(best, dist(c, t))
    return best
  }

  function chooseMate(x, y) {
    const i = y * W + x
    const myParent = cur[i * 4 + 3] >>> 24
    const px = x + (myParent < 8 ? DX[myParent] : 0)
    const py = y + (myParent < 8 ? DY[myParent] : 0)
    pcg4d(x, y, gen, seed, rnd)
    const first = rnd[3] & 7
    let best = 1 << 30
    let pick = SELF
    let entrants = 0
    // Tournament: walk neighbours in random order, stop after two eligible.
    const stride = rule === 'tournament' ? ((rnd[3] >>> 3) & 3) * 2 + 1 : 1
    for (let k = 0; k < 8; k++) {
      const d = (first + k * stride) & 7
      const nx = x + DX[d]
      const ny = y + DY[d]
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue
      if (rule === 'blocks') {
        const o = gen & 1
        if ((nx + o) >> 1 !== (x + o) >> 1 || (ny + o) >> 1 !== (y + o) >> 1)
          continue
      }
      if (px === nx && py === ny) continue
      const j = ny * W + nx
      const q = cur[j * 4 + 3] >>> 24
      const qx = nx + (q < 8 ? DX[q] : 0)
      const qy = ny + (q < 8 ? DY[q] : 0)
      if (px === qx && py === qy) continue
      const v = judge === 'mine' ? deviance(color[j], i) : dev[j]
      if (v < best) {
        best = v
        pick = d
      }
      if (rule === 'tournament' && ++entrants === 2) break
    }
    return pick
  }

  // Capped rule: is suitor (x, y) among the 4 its chosen mate accepts?
  function accepted(x, y, d) {
    const mx = x + DX[d]
    const my = y + DY[d]
    const r = new Uint32Array(4)
    pcg4d(x, y, gen, seed + 1, r)
    const mine = r[0]
    let ahead = 0
    for (let k = 0; k < 8; k++) {
      const sx = mx + DX[k]
      const sy = my + DY[k]
      if (sx < 0 || sy < 0 || sx >= W || sy >= H || (sx === x && sy === y))
        continue
      const c = choice[sy * W + sx]
      if (c === SELF || sx + DX[c] !== mx || sy + DY[c] !== my) continue
      pcg4d(sx, sy, gen, seed + 1, r)
      if (r[0] < mine) ahead++
    }
    return ahead < 4
  }

  function step() {
    for (let i = 0; i < n; i++) dev[i] = deviance(color[i], i)
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) choice[y * W + x] = chooseMate(x, y)

    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4
        let d = choice[y * W + x]
        if (rule === 'capped' && d !== SELF && !accepted(x, y, d)) d = SELF
        if (d === SELF) {
          for (let w = 0; w < 4; w++) next[i + w] = cur[i + w]
        } else {
          const j = ((y + DY[d]) * W + x + DX[d]) * 4
          pcg4d(x, y, gen, seed + 2, rnd)
          for (let w = 0; w < 4; w++)
            next[i + w] = (cur[i + w] & rnd[w]) | (cur[j + w] & ~rnd[w])
          pcg4d(x, y, gen, seed + 3, rnd)
          if (rnd[0] < mutationLimit) {
            // 7 choices, 5 expressed: the engine also spends 2/7 of its
            // mutations on gene bits that never reach the color.
            const gene = rnd[1] % 24
            const bit = rnd[2] % 7
            if (bit < 4) next[i + bit] ^= 1 << gene
            else if (bit === 4) next[i + (gene >> 3)] ^= 1 << (24 + (gene & 7))
          }
        }
        next[i + 3] = (next[i + 3] & 0xffffff) | (d << 24)
      }
    ;[cur, next] = [next, cur]
    gen++
    recolor()
  }

  return {
    step,
    setTargets: (list) => (targets = list),
    setTargetMap: (map) => (targetMap = map),
    colors: () => color,
    state: () => cur,
    choices: () => choice,
  }
}
