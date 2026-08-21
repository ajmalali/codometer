import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * Install/remove Claude Code hooks that push session boundaries to a running
 * codometer server. Written to <repo>/.claude/settings.local.json — personal,
 * not checked in, and merged by Claude Code with every other settings layer.
 *
 * The hook command must never block or fail the agent: short timeout, output
 * discarded, `|| true`. Codometer entries are identified for idempotent
 * install/uninstall by the /api/hook marker in the command string.
 */

const MARKER = '/api/hook'
const EVENTS = ['SessionStart', 'SessionEnd'] as const

export function hookCommand(port: number): string {
  return `curl -sf -m 2 -X POST -H 'Content-Type: application/json' --data-binary @- http://127.0.0.1:${port}${MARKER} >/dev/null 2>&1 || true`
}

type HookEntry = { matcher?: string; hooks: { type: string; command: string; timeout?: number }[] }
type Settings = { hooks?: Record<string, HookEntry[]> } & Record<string, unknown>

function isOurs(entry: HookEntry): boolean {
  return (entry.hooks ?? []).some((h) => typeof h.command === 'string' && h.command.includes(MARKER))
}

/** Pure merge: returns new settings with codometer hooks present exactly once. */
export function withCodometerHooks(settings: Settings, port: number): Settings {
  const hooks: Record<string, HookEntry[]> = { ...(settings.hooks ?? {}) }
  for (const ev of EVENTS) {
    const kept = (hooks[ev] ?? []).filter((e) => !isOurs(e))
    kept.push({ hooks: [{ type: 'command', command: hookCommand(port), timeout: 5 }] })
    hooks[ev] = kept
  }
  return { ...settings, hooks }
}

/** Pure removal: strips codometer entries, dropping empty arrays/objects. */
export function withoutCodometerHooks(settings: Settings): Settings {
  if (!settings.hooks) return settings
  const hooks: Record<string, HookEntry[]> = {}
  for (const [ev, entries] of Object.entries(settings.hooks)) {
    const kept = (entries ?? []).filter((e) => !isOurs(e))
    if (kept.length > 0) hooks[ev] = kept
  }
  const out = { ...settings, hooks }
  if (Object.keys(hooks).length === 0) delete (out as Settings).hooks
  return out
}

export function settingsPath(repoRoot: string): string {
  return join(repoRoot, '.claude', 'settings.local.json')
}

function readSettings(path: string): Settings {
  if (!existsSync(path)) return {}
  const raw = readFileSync(path, 'utf8')
  const parsed = JSON.parse(raw) // malformed settings should abort loudly, not be overwritten
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${path} is not a JSON object`)
  }
  return parsed as Settings
}

export function installHooks(repoRoot: string, port: number): string {
  const path = settingsPath(repoRoot)
  const next = withCodometerHooks(readSettings(path), port)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(next, null, 2) + '\n')
  return path
}

export function uninstallHooks(repoRoot: string): string | null {
  const path = settingsPath(repoRoot)
  if (!existsSync(path)) return null
  writeFileSync(path, JSON.stringify(withoutCodometerHooks(readSettings(path)), null, 2) + '\n')
  return path
}

/** Can we reach a codometer server on this port? Used by install verification. */
export async function pingServer(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/hook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hook_event_name: 'Ping', session_id: 'ping' }),
      signal: AbortSignal.timeout(2000),
    })
    return res.ok
  } catch {
    return false
  }
}
