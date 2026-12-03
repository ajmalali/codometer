/**
 * Prompt + output schema for the architecture pass. The schema is enforced by
 * the claude CLI's `--json-schema` structured output; the prose rules steer
 * the grouping. Everything the model returns is still validated and repaired
 * deterministically in resolve.ts — the schema is a first line of defense,
 * not the contract.
 */

/** JSON Schema handed to `claude --json-schema`. */
export const ARCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'modules'],
  properties: {
    summary: { type: 'string', description: 'One-paragraph plain-language overview of the system.' },
    modules: {
      type: 'array',
      minItems: 2,
      maxItems: 16,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'name', 'description', 'paths'],
        properties: {
          id: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,31}$' },
          name: { type: 'string', maxLength: 40 },
          description: { type: 'string', maxLength: 400 },
          paths: { type: 'array', minItems: 1, maxItems: 64, items: { type: 'string' } },
          keyFiles: {
            type: 'array',
            maxItems: 8,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['path', 'role'],
              properties: {
                path: { type: 'string' },
                role: { type: 'string', maxLength: 80 },
              },
            },
          },
        },
      },
    },
  },
} as const

export function buildPrompt(digest: string): string {
  return `You are producing an architecture map of a codebase for a system-architecture diagram. Group the repository's files into logical modules the way an engineer would draw the system on a whiteboard: entry points / CLI, API or transport layer, core domain logic, data & storage, UI, integrations/adapters, and so on — whatever this specific codebase actually contains. Do not simply mirror the top-level directory names; group by what the code does.

Rules:
- 4–12 modules for a typical repo; fewer only if the repo is tiny.
- Claim files with the "paths" list: a directory path claims its entire subtree, a file path claims that file. Prefer directory claims; add individual file paths only to carve exceptions out of a directory. When two modules claim the same file, the deepest (most specific) claim wins.
- Only use paths that appear in the digest below. Never invent paths.
- Every substantial area of the codebase should be claimed by some module. Anything left unclaimed lands in an automatic "Misc" bucket — that is acceptable for stray config or scratch files, not for real subsystems.
- Keep the diagram about the functional architecture. Fold tests, docs, and build config into at most one supporting module each (only if substantial — otherwise leave them unclaimed).
- "id": short kebab-case slug. "name": short human title (e.g. "API Layer", "DB & Schemas"). "description": 1–2 plain sentences saying what the module does and why it exists.
- "keyFiles": up to 8 files that best explain the module, each with a role of at most ~8 words (e.g. "HTTP route definitions", "Prisma schema").
- "summary": one paragraph describing how the whole system fits together.

Return only the JSON object — no prose, no markdown fences.

${digest}`
}
