import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fitView, projectBounds, type FitOpts } from '../src/layout/fit.js'

const OPTS: FitOpts = {
  fov: 46,
  pitch: 0.86,
  headroom: 60,
  insets: { top: 62, right: 28, bottom: 156, left: 250 },
}

const VIEWPORTS = [
  { width: 1542, height: 797 },
  { width: 3840, height: 2160 },
  { width: 1280, height: 720 },
  { width: 900, height: 1400 }, // portrait
]
const BOXES = [
  { width: 1868, depth: 1254 },
  { width: 320, depth: 200 }, // a tiny repo
  { width: 6000, depth: 900 }, // very wide
  { width: 700, depth: 4200 }, // very deep
]

function rect(v: { width: number; height: number }) {
  return {
    left: OPTS.insets.left,
    right: v.width - OPTS.insets.right,
    top: OPTS.insets.top,
    bottom: v.height - OPTS.insets.bottom,
  }
}

test('the whole diagram lands inside the HUD-free rectangle', () => {
  for (const viewport of VIEWPORTS) {
    for (const box of BOXES) {
      const fit = fitView(box, viewport, OPTS)
      const b = projectBounds(box, viewport, OPTS, fit)
      const r = rect(viewport)
      assert.ok(b, `no projection for ${box.width}x${box.depth} @ ${viewport.width}`)
      const where = `${box.width}x${box.depth} @ ${viewport.width}x${viewport.height}`
      assert.ok(b.minX >= r.left - 0.5, `${where}: escapes left (${b.minX.toFixed(1)})`)
      assert.ok(b.maxX <= r.right + 0.5, `${where}: escapes right (${b.maxX.toFixed(1)})`)
      assert.ok(b.minY >= r.top - 0.5, `${where}: escapes top (${b.minY.toFixed(1)})`)
      assert.ok(b.maxY <= r.bottom + 0.5, `${where}: escapes bottom (${b.maxY.toFixed(1)})`)
    }
  }
})

test('the fit is snug — the diagram fills one axis of the rectangle', () => {
  for (const viewport of VIEWPORTS) {
    for (const box of BOXES) {
      const fit = fitView(box, viewport, OPTS)
      const b = projectBounds(box, viewport, OPTS, fit)!
      const r = rect(viewport)
      const fillX = (b.maxX - b.minX) / (r.right - r.left)
      const fillY = (b.maxY - b.minY) / (r.bottom - r.top)
      const where = `${box.width}x${box.depth} @ ${viewport.width}x${viewport.height}`
      assert.ok(
        Math.max(fillX, fillY) > 0.92,
        `${where}: too far out — fills ${(fillX * 100).toFixed(0)}% × ${(fillY * 100).toFixed(0)}%`
      )
    }
  }
})

test('the diagram is centred in the visible rectangle', () => {
  for (const viewport of VIEWPORTS) {
    const box = { width: 1868, depth: 1254 }
    const fit = fitView(box, viewport, OPTS)
    const b = projectBounds(box, viewport, OPTS, fit)!
    const r = rect(viewport)
    const dx = (b.minX + b.maxX) / 2 - (r.left + r.right) / 2
    const dy = (b.minY + b.maxY) / 2 - (r.top + r.bottom) / 2
    assert.ok(Math.abs(dx) < 2, `off-centre horizontally by ${dx.toFixed(1)}px`)
    assert.ok(Math.abs(dy) < 2, `off-centre vertically by ${dy.toFixed(1)}px`)
  }
})

test('fitting is deterministic', () => {
  const box = { width: 1868, depth: 1254 }
  assert.deepEqual(fitView(box, VIEWPORTS[0]!, OPTS), fitView(box, VIEWPORTS[0]!, OPTS))
})

test('a bigger diagram needs a longer lens', () => {
  const v = VIEWPORTS[0]!
  const small = fitView({ width: 600, depth: 400 }, v, OPTS)
  const big = fitView({ width: 2400, depth: 1600 }, v, OPTS)
  assert.ok(big.dist > small.dist * 3)
})
