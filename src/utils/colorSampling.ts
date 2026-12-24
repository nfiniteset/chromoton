import type { Color } from '../models/colorModel'

/**
 * Samples the canvas region behind a given element, averaging 30 horizontally
 * distributed pixels across the vertical midline.
 */
export function sampleCanvasRegion(element: HTMLElement): Color | null {
  const canvas = document.querySelector<HTMLCanvasElement>('.chromotons')
  if (!canvas) return null

  const canvasRect = canvas.getBoundingClientRect()
  const elementRect = element.getBoundingClientRect()
  if (!canvasRect.width || !canvasRect.height) return null

  const left = (elementRect.left - canvasRect.left) / canvasRect.width
  const width = elementRect.width / canvasRect.width
  const y =
    (elementRect.top + elementRect.height / 2 - canvasRect.top) /
    canvasRect.height

  const samplePoints = 30
  let totalR = 0
  let totalG = 0
  let totalB = 0
  let validSamples = 0

  for (let i = 0; i < samplePoints; i++) {
    const x = left + (width * (i + 0.5)) / samplePoints
    const color = window.chromoton?.getDisplayedColor(x, y)
    if (!color) continue
    totalR += color.r
    totalG += color.g
    totalB += color.b
    validSamples++
  }

  if (validSamples === 0) return null

  return {
    r: Math.round(totalR / validSamples),
    g: Math.round(totalG / validSamples),
    b: Math.round(totalB / validSamples),
  }
}
