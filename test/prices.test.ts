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
