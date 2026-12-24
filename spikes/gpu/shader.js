// WebGL2 port of the 'free' rule in reference.js. One fragment-shader pass is one
// generation. The whole cell fits in a single RGBA32UI texel, and its decoded
// color goes to a second attachment so neighbours never re-decode a genome.
import { packGenes } from './reference.js'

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
uniform ivec3 uTargets[16];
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

const SHOW = `#version 300 es
precision highp float;
precision highp usampler2D;
uniform usampler2D uColor;
uniform vec2 uCanvas;
out vec4 color;
void main() {
  ivec2 size = textureSize(uColor, 0);
  vec2 uv = gl_FragCoord.xy / uCanvas;
  ivec2 p = ivec2(vec2(uv.x, 1.0 - uv.y) * vec2(size));
  color = vec4(vec3(texelFetch(uColor, p, 0).rgb) / 255.0, 1.0);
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
  return { program, at: (name) => gl.getUniformLocation(program, name) }
}

function texture(gl, internal, W, H, type, data) {
  const t = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, t)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    internal,
    W,
    H,
    0,
    gl.RGBA_INTEGER,
    type,
    data
  )
  return t
}

export function createGpuSim(
  gl,
  { width: W, height: H, seed = 1, mutationRate = 0.002 }
) {
  const stepper = link(gl, STEP)
  const shower = link(gl, SHOW)
  const vao = gl.createVertexArray()
  const start = new Uint32Array(W * H * 4)
  const genome = packGenes([13, 11, 21, 19, 29, 27])
  for (let i = 0; i < W * H; i++) start.set(genome, i * 4)
  // The starting genome is one gene each of 32/8 per channel: a flat grey.
  const grey = new Uint8Array(W * H * 4).fill(40)

  const sides = [0, 1].map(() => {
    const state = texture(gl, gl.RGBA32UI, W, H, gl.UNSIGNED_INT, start)
    const color = texture(gl, gl.RGBA8UI, W, H, gl.UNSIGNED_BYTE, grey)
    const fbo = gl.createFramebuffer()
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      state,
      0
    )
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT1,
      gl.TEXTURE_2D,
      color,
      0
    )
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1])
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
      throw new Error('Integer render targets are not supported here')
    return { state, color, fbo }
  })
  const map = texture(gl, gl.RGBA8UI, W, H, gl.UNSIGNED_BYTE, null)
  let gen = 0
  let targets = new Int32Array(3)
  let useMap = false
  let judgeMine = false
  const bind = (unit, tex) => {
    gl.activeTexture(gl.TEXTURE0 + unit)
    gl.bindTexture(gl.TEXTURE_2D, tex)
  }

  function step(count = 1) {
    gl.useProgram(stepper.program)
    gl.bindVertexArray(vao)
    gl.viewport(0, 0, W, H)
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
      Math.floor(mutationRate * 4294967296)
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

  function draw() {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, gl.canvas.width, gl.canvas.height)
    gl.useProgram(shower.program)
    gl.bindVertexArray(vao)
    bind(0, sides[gen & 1].color)
    gl.uniform1i(shower.at('uColor'), 0)
    gl.uniform2f(shower.at('uCanvas'), gl.canvas.width, gl.canvas.height)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  function readState(w = W, h = H) {
    const out = new Uint32Array(w * h * 4)
    gl.bindFramebuffer(gl.FRAMEBUFFER, sides[gen & 1].fbo)
    gl.readBuffer(gl.COLOR_ATTACHMENT0)
    gl.readPixels(0, 0, w, h, gl.RGBA_INTEGER, gl.UNSIGNED_INT, out)
    return out
  }

  return {
    step,
    draw,
    readState,
    // Reading one texel back is the reliable way to wait for the GPU.
    finish: () => readState(1, 1),
    setJudge: (value) => (judgeMine = value === 'mine'),
    // Colors are 0xBBGGRR, as in reference.js.
    setTargets(list) {
      if (list.length > 16) throw new Error('At most 16 targets')
      targets = Int32Array.from(
        list.flatMap((c) => [c & 255, (c >> 8) & 255, (c >> 16) & 255])
      )
    },
    setTargetMap(colors) {
      useMap = !!colors
      if (!colors) return
      bind(2, map)
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        W,
        H,
        gl.RGBA_INTEGER,
        gl.UNSIGNED_BYTE,
        new Uint8Array(colors.buffer, colors.byteOffset, W * H * 4)
      )
    },
    dispose() {
      for (const s of sides) {
        gl.deleteFramebuffer(s.fbo)
        gl.deleteTexture(s.state)
        gl.deleteTexture(s.color)
      }
      gl.deleteTexture(map)
      gl.deleteVertexArray(vao)
      gl.deleteProgram(stepper.program)
      gl.deleteProgram(shower.program)
    },
  }
}
