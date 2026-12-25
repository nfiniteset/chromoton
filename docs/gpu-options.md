# Moving the genetic algorithm to the GPU

Exploration, 2026-12-24. Options 1 and 5 are now the engine, replacing the CPU one: [chromoton-gpu.js](../chromoton-gpu.js)
is the simulation and [chromoton.js](../chromoton.js) the same `window.chromoton` API
around it. "Current engine" below means that CPU engine, kept in
[spikes/gpu/cpu-engine.js](../spikes/gpu/cpu-engine.js) for comparison.

## What stands in the way

Almost nothing. The engine is already a cellular genetic algorithm that
double-buffers its generations. Two things tie a cell to the cells processed before it:

- **The mating cap.** `breedTimes` is incremented on the current generation
  mid-traversal, so later cells see mates that earlier cells used up.
- **The random stream.** One xorshift state is shared by the whole grid. A hash of
  (x, y, generation) replaces it.

Without the cap, visiting order stops mattering and `PRIME_INC` can go.

## The genome fits in one texel

Only 5 bits of each gene byte reach the color, so 24 genes are 120 bits. Stored as
five bit-planes, plus 4 bits for which neighbour was the last mate, a cell is
16 bytes: one `RGBA32UI` texel. Today's buffers use 40 bytes per cell.

- Crossover becomes one operation: `(self & mask) | (mate & ~mask)`.
- Decoding becomes 24 popcounts instead of a branchy 24-step loop.
- Changing targets no longer rewrites the population. Fitness is computed from
  color and target when it is needed.

## Options

### 1. Parallel best-neighbour, no mating cap (recommended)

The current algorithm minus the cap. One pass per generation. Same selection,
sibling check, crossover, mutation rate and starting genome.

### 2. Parallel with the cap kept

An extra pass lets each cell accept at most 4 suitors at random; the rest clone
themselves. Costs a second pass, and the results below don't justify it.

### 3. Tournament selection

Each cell takes the fitter of two random neighbours. Selection is weaker, so
rival color territories last much longer and the surface stays busier. It is slow
to follow a moving image. A candidate look for the main app, not for cinema.

### 4. Shuffled 2x2 blocks

Cells mate only inside a 2x2 block, and the blocks shift every generation. Sits
between 1 and 3 in character.

### 5. Judge mates by my target (add-on, image mode)

Today a mate is scored against the target of the cell it sits on, so along a
silhouette a cell can happily breed with a neighbour that is perfect for the
_other_ color. Scoring against the chooser's own target removes most of that
fringe. Combines with any option above. No effect outside image mode.

### 6. Let the genome evolve behaviour (not built)

4 bits per cell are still free, and a second texture would add 128 more. Genes
could carry mutation rate, pickiness or a preferred mating direction, so regions
would differ in how they move and not only in color. This changes the piece, so it
belongs after a plain port.

## Measurements

`node spikes/gpu/experiment.mjs` runs the CPU engine (`spikes/gpu/cpu-engine.js`) beside each rule.
160x90 grid, mean of 5 runs.

Free-running, three targets, most-matched color replaced after 200 generations:

| rule           | matched @50 | matched @200 | grain | cells changing per step | matched 100 after swap |
| -------------- | ----------- | ------------ | ----- | ----------------------- | ---------------------- |
| current engine | 3.6%        | 97.5%        | 4.6   | 13.4%                   | 91.9%                  |
| 1. parallel    | 0.9%        | 97.4%        | 4.8   | 12.6%                   | 90.7%                  |
| 2. capped      | 1.2%        | 97.3%        | 4.9   | 12.6%                   | 90.7%                  |
| 3. tournament  | 0.0%        | 68.1%        | 14.4  | 37.5%                   | 31.3%                  |
| 4. blocks      | 0.6%        | 90.1%        | 8.8   | 20.4%                   | 72.9%                  |

Image mode, disc that jumps 20 cells. Error is mean RGB distance from target
(0-765), lower is closer:

| rule                      | settled | 10 after move | 40 after move |
| ------------------------- | ------- | ------------- | ------------- |
| current engine            | 13.4    | 59.9          | 12.9          |
| 1. parallel               | 13.2    | 60.3          | 13.0          |
| 2. capped                 | 14.0    | 61.3          | 13.3          |
| 3. tournament             | 17.0    | 85.5          | 29.7          |
| 4. blocks                 | 12.9    | 73.9          | 15.1          |
| 1 + 5. judge by my target | 4.8     | 58.5          | 4.8           |

Option 5 sharpens the settled edge. It does not make the image follow motion
faster; more generations per second does that.

Current engine cost in Node on a 2-core cloud machine (not comparable to a Mac):

| grid    | one step | `getPopulation()` |
| ------- | -------- | ----------------- |
| 240x135 | 11.7 ms  | 2.3 ms            |
| 320x180 | 21.8 ms  | 20.8 ms           |
| 480x270 | 62.4 ms  | 49.9 ms           |
| 640x360 | 128.6 ms | 78.0 ms           |

Both engines on an Apple M1 Pro (Chrome 157), milliseconds per generation, measured
with the spike before the port:

| grid      | CPU engine | GPU  | GPU, new target image every generation |
| --------- | ---------- | ---- | -------------------------------------- |
| 240x135   | 10.4       | 0.05 | 0.22                                   |
| 640x360   | 97.7       | 0.24 | 0.37                                   |
| 1280x720  | 506        | 1.03 | 1.33                                   |
| 1920x1080 | 1,245      | 2.38 | 2.7                                    |

GPU times are batched and exclude drawing and video decoding. The CPU engine's include
the mating cap and preparing pixels.

Generations per second the finished app reached on the same machine, drawing included
(120 Hz display, main app, about 3 seconds each):

| grid      | asked for | reached |
| --------- | --------- | ------- |
| 240x135   | 480       | 477-480 |
| 640x360   | 480       | 431     |
| 1280x720  | 480       | 480     |
| 1920x1080 | 240       | 239     |
| 3840x2160 | 120       | 56      |

## WebGL2 or WebGPU

WebGL2 for now. [WebGPU only works in secure contexts](https://developer.mozilla.org/en-US/docs/Web/API/WebGPU_API).
`https://sdurham.net` is one, but the LiDAR variation has to be opened over `http://`
for its `ws://` frames (see [live-lidar-input.md](live-lidar-input.md)), so it would
lose the engine anywhere but localhost. Because a cell fits in one texel, the WebGL2
version needs no compute shaders. The packing would carry over to WebGPU.

## How the engine works now

- **Generations per second are independent of the display.** Each display frame runs as
  many as are due. If the GPU falls behind, the shortfall is dropped, and the readout
  shows the rate actually reached.
- **Image mode uploads the source frame** and picks every cell's target in a shader.
  Auto-threshold and auto-dim still measure on the CPU, at 256 cells across at most.
- **The page never reads the grid directly.** `getPopulation()` and
  `getDisplayedColor()` use a copy of at most 256 cells a side, refreshed about ten
  times a second. Above that size it is a sample, so use proportions, not counts.
- **Every page uses it**, older cinema variations included. There is no CPU fallback:
  without WebGL2 the page says so.
- Cinema still sends at most ten target frames per second (`MIN_APPLY_INTERVAL_MS` in
  each variation's hook), a limit chosen for the CPU engine.

## Checking it

- `spikes/gpu/index.html` (`npm run dev`, then open `/spikes/gpu/index.html`) runs the
  shipped shader live, benchmarks it, and compares every bit of every cell with
  `reference.js`. Run "Verify against CPU" after any shader change.
- `spikes/gpu/experiment.mjs` compares the options' behaviour in Node.

## Bug found in the CPU engine

`step()` advances by 457 through the grid. When width x height is a multiple of
457 it revisits the same few cells: at 640x457 it reaches 640 of 292,480, and the
picture stays frozen on its starting grey (confirmed; 640x456 is fine). It takes a
grid dimension of exactly 457, so it is rare, but a window resize can land on it.
Every option here removes the traversal.
