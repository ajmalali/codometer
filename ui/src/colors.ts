import { CATEGORY_CSS, type Category } from '../../src/layout/categories.js'

/** Deterministic per-session colors + shared palette (multi-session coloring, §8). */

const catHexCache = new Map<Category, number>()

/** Category color as a hex number for three.js materials. */
export function categoryHex(cat: Category): number {
  let h = catHexCache.get(cat)
  if (h === undefined) {
    h = parseInt(CATEGORY_CSS[cat].slice(1), 16)
    catHexCache.set(cat, h)
  }
  return h
}

/**
 * Module hues for the architecture boundaries — the same CVD- and
 * contrast-validated set as the file categories, cycled by module order so a
 * map's colors are stable across reloads. The catch-all is deliberately
 * neutral: "Misc" is ground, not a tenth subsystem.
 */
export const MODULE_PALETTE = [
  '#3987e5', '#199e70', '#9085e9', '#c98500', '#d55181',
  '#d95926', '#008300', '#e66767', '#31a2b8', '#7d9a2e',
]
export const MISC_CSS = '#8b949e'

export function moduleCss(index: number, synthesized = false): string {
  return synthesized ? MISC_CSS : MODULE_PALETTE[index % MODULE_PALETTE.length]!
}

export function moduleHex(index: number, synthesized = false): number {
  return parseInt(moduleCss(index, synthesized).slice(1), 16)
}

const hueCache = new Map<string, number>()

function sessionHue(id: string): number {
  let h = hueCache.get(id)
  if (h === undefined) {
    let x = 0
    for (let i = 0; i < id.length; i++) x = (x * 31 + id.charCodeAt(i)) >>> 0
    h = x % 360
    hueCache.set(id, h)
  }
  return h
}

/** CSS color for a session (null = unattributed activity). */
export function sessionCss(id: string | null): string {
  if (!id) return '#d9a64a'
  return `hsl(${sessionHue(id)} 70% 62%)`
}

/** Same color as a hex number for three.js materials. */
export function sessionHex(id: string | null): number {
  if (!id) return 0xd9a64a
  return hslToHex(sessionHue(id), 0.7, 0.62)
}

function hslToHex(h: number, s: number, l: number): number {
  const f = (n: number) => {
    const k = (n + h / 30) % 12
    const c = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))
    return Math.round(c * 255)
  }
  return (f(0) << 16) | (f(8) << 8) | f(4)
}

export const KIND_CSS: Record<string, string> = {
  'session.start': '#58a6ff',
  'session.end': '#58a6ff',
  prompt: '#f778ba',
  'file.read': '#388bfd',
  'file.edit': '#d29922',
  'file.write': '#3fb950',
  'file.delete': '#f85149',
  'file.rename': '#f85149',
  'command.run': '#a371f7',
  'command.result': '#8b949e',
  'api.usage': '#6e7681',
  commit: '#3fb950',
  'branch.switch': '#3fb950',
  'subagent.start': '#58a6ff',
  'subagent.end': '#58a6ff',
}
