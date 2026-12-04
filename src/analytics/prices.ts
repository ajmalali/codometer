/**
 * Bundled, versioned price table (§5, §11: "cost from a bundled, updatable
 * price table, always labeled estimated"). USD per million tokens.
 * Anthropic entries use the standard multipliers (cache write = 5-minute rate,
 * 1.25× input; cache read = 0.1× input) except Fable and Mythos 5.1 and 5.2
 * (cache read 0.025×) and Opus 5.5 and Sonnet 5.5 (0.05×). Data residency,
 * batch, fast mode and 1-hour cache writes are not modelled: transcripts don't
 * say which applied. Haiku 5.5 bills a request over 100k prompt tokens at
 * higher rates. OpenAI entries carry explicit cached
 * prices; cache writes are not billed separately except the gpt-5.6 family
 * (2026-08 pricing page). Models with no entry are counted but unpriced
 * rather than guessed at.
 */

export const PRICE_TABLE_VERSION = '2026-12-04'

export interface ModelPrice {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

function p(input: number, output: number, cacheRead = input * 0.1): ModelPrice {
  return { input, output, cacheRead, cacheWrite: input * 1.25 }
}

/** OpenAI: explicit cached-input price; cache writes bill as plain input unless priced. */
function oai(input: number, cacheRead: number, output: number, cacheWrite = input): ModelPrice {
  return { input, output, cacheRead, cacheWrite }
}

/** Substring-matched in order — keep specific ids before their prefixes. */
const PRICES: [pattern: string, price: ModelPrice][] = [
  ['claude-fable-5-2', p(8, 40, 0.2)],
  ['claude-mythos-5-2', p(8, 40, 0.2)],
  ['claude-fable-5-1', p(10, 50, 0.25)],
  ['claude-mythos-5-1', p(10, 50, 0.25)],
  ['claude-fable-5', p(10, 50)],
  ['claude-mythos', p(10, 50)],
  ['claude-opus-5-5', p(4, 20, 0.2)],
  ['claude-opus-5', p(5, 25)],
  ['claude-opus-4-8', p(5, 25)],
  ['claude-opus-4-7', p(5, 25)],
  ['claude-opus-4-6', p(5, 25)],
  ['claude-opus-4-5', p(5, 25)],
  ['claude-opus-4', p(15, 75)], // opus 4.0 / 4.1
  ['claude-sonnet-5-5', p(2, 10, 0.1)],
  ['claude-sonnet-5', p(2, 10, 0.2)],
  ['claude-sonnet-4', p(3, 15)], // sonnet 4.0 / 4.5 / 4.6
  ['claude-haiku-5-5', p(0.1, 0.5)], // long-prompt tier: see LONG_PROMPT
  ['claude-haiku-4', p(1, 5)],
  ['claude-3-7-sonnet', p(3, 15)],
  ['claude-3-5-haiku', p(0.8, 4)],
  // OpenAI (Codex CLI) — keep every dotted gpt-5.x before the bare 'gpt-5' prefix.
  ['gpt-5.6-sol', oai(5, 0.5, 30, 6.25)],
  ['gpt-5.6-terra', oai(2, 0.2, 12, 2.5)],
  ['gpt-5.6-luna', oai(0.2, 0.02, 1.2, 0.25)],
  ['gpt-5.5-pro', oai(30, 30, 180)],
  ['gpt-5.5', oai(5, 0.5, 30)],
  ['gpt-5.4-pro', oai(30, 30, 180)],
  ['gpt-5.4-nano', oai(0.2, 0.02, 1.25)],
  ['gpt-5.4-mini', oai(0.75, 0.075, 4.5)],
  ['gpt-5.4', oai(2.5, 0.25, 15)],
  ['gpt-5.3', oai(1.75, 0.175, 14)], // gpt-5.3-codex
  ['gpt-5.2-pro', oai(21, 21, 168)],
  ['gpt-5.2', oai(1.75, 0.175, 14)],
  ['gpt-5.1', oai(1.25, 0.125, 10)], // incl. retired gpt-5.1-codex(-mini)
  ['gpt-5-pro', oai(15, 15, 120)],
  ['gpt-5-mini', oai(0.25, 0.025, 2)],
  ['gpt-5-nano', oai(0.05, 0.005, 0.4)],
  ['gpt-5', oai(1.25, 0.125, 10)], // incl. retired gpt-5-codex
  ['o4-mini', oai(1.1, 0.275, 4.4)],
  ['o3-pro', oai(20, 20, 80)],
  ['o3-mini', oai(1.1, 0.55, 4.4)],
  ['o3', oai(2, 0.5, 8)],
]

/** Haiku 5.5 prices the whole request at these rates once its prompt passes 100k tokens. */
const LONG_PROMPT = { pattern: 'claude-haiku-5-5', tokens: 100_000, price: p(0.5, 2.5) }

export interface UsageTokens {
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheCreationTokens?: number
}

/** Estimated USD for one api.usage event, or null if the model has no entry. */
export function estimateCost(model: unknown, u: UsageTokens): number | null {
  if (typeof model !== 'string') return null
  const entry = PRICES.find(([pattern]) => model.includes(pattern))
  if (!entry) return null
  let price = entry[1]
  const prompt = (u.inputTokens ?? 0) + (u.cacheReadTokens ?? 0) + (u.cacheCreationTokens ?? 0)
  if (entry[0] === LONG_PROMPT.pattern && prompt > LONG_PROMPT.tokens) price = LONG_PROMPT.price
  return (
    ((u.inputTokens ?? 0) * price.input +
      (u.outputTokens ?? 0) * price.output +
      (u.cacheReadTokens ?? 0) * price.cacheRead +
      (u.cacheCreationTokens ?? 0) * price.cacheWrite) /
    1_000_000
  )
}
