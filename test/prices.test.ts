import { test } from 'node:test'
import assert from 'node:assert/strict'
import { estimateCost } from '../src/analytics/prices.js'

const M = 1_000_000

test('dotted gpt-5.x ids match their own entry, not the bare gpt-5 prefix', () => {
  // gpt-5.4 input is $2.50/M; a fall-through to gpt-5 would price it at $1.25/M.
  assert.equal(estimateCost('gpt-5.4', { inputTokens: M }), 2.5)
  assert.equal(estimateCost('gpt-5.6-sol', { inputTokens: M }), 5)
  assert.equal(estimateCost('gpt-5', { inputTokens: M }), 1.25)
  assert.equal(estimateCost('gpt-5-codex', { inputTokens: M }), 1.25)
})

test('OpenAI cache reads use the explicit cached price, not the Anthropic 0.1x rule', () => {
  assert.equal(estimateCost('o3-mini', { cacheReadTokens: M }), 0.55) // input is 1.10 — 0.1x would be 0.11
})

test('unknown models stay unpriced', () => {
  assert.equal(estimateCost('grok-4', { inputTokens: M }), null)
  assert.equal(estimateCost(undefined, { inputTokens: M }), null)
})

test('current Claude prices: every model id costs what the table says', () => {
  const u = { inputTokens: M, cacheCreationTokens: M, cacheReadTokens: M, outputTokens: M }
  // [model, input + cache write + cache read + output], per million tokens
  const table: [string, number][] = [
    ['claude-fable-5-2', 8 + 10 + 0.2 + 40],
    ['claude-mythos-5-2', 8 + 10 + 0.2 + 40],
    ['claude-fable-5-1', 10 + 12.5 + 0.25 + 50],
    ['claude-mythos-5-1', 10 + 12.5 + 0.25 + 50],
    ['claude-fable-5', 10 + 12.5 + 1 + 50],
    ['claude-mythos-5', 10 + 12.5 + 1 + 50],
    ['claude-opus-5-5', 4 + 5 + 0.2 + 20],
    ['claude-opus-5', 5 + 6.25 + 0.5 + 25],
    ['claude-sonnet-5-5', 2 + 2.5 + 0.1 + 10],
    ['claude-sonnet-5', 2 + 2.5 + 0.2 + 10],
    ['claude-haiku-5-5', 0.5 + 0.625 + 0.05 + 2.5], // 3M-token prompt: long tier
  ]
  for (const [model, want] of table) assert.ok(Math.abs(estimateCost(model, u)! - want) < 1e-9, model)
})

test('haiku long prompt: over 100k prompt tokens prices the whole request at the higher rates', () => {
  const at = { inputTokens: 40_000, cacheReadTokens: 40_000, cacheCreationTokens: 20_000, outputTokens: 1000 }
  const over = { ...at, inputTokens: 40_001 }
  const cost = (u: typeof at) => estimateCost('claude-haiku-5-5', u)!
  assert.ok(Math.abs(cost(at) - (40_000 * 0.1 + 40_000 * 0.01 + 20_000 * 0.125 + 1000 * 0.5) / M) < 1e-12)
  assert.ok(Math.abs(cost(over) - (40_001 * 0.5 + 40_000 * 0.05 + 20_000 * 0.625 + 1000 * 2.5) / M) < 1e-12)
})
