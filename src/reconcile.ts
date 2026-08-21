import type { DraftEvent } from './types.js'

const WINDOW_MS = 2000

/**
 * FS events are held for the reconciliation window, then committed unless an
 * adapter event for the same path arrived within ±2s — the adapter event is
 * authoritative and the FS echo is dropped. Adapter events pass through
 * immediately. Surviving FS events are exactly the "unattributed changes"
 * the analytics layer alerts on later.
 */
export class Reconciler {
  private recentAdapterTouches = new Map<string, number>() // path -> epoch ms
  private pending = new Map<string, { draft: DraftEvent; timer: NodeJS.Timeout }>()
  private commit: (e: DraftEvent) => void

  constructor(commit: (e: DraftEvent) => void) {
    this.commit = commit
  }

  push(draft: DraftEvent): void {
    const path = typeof draft.payload.path === 'string' ? draft.payload.path : null

    if (draft.source !== 'fs') {
      if (path && isFileKind(draft.kind)) {
        this.recentAdapterTouches.set(path, Date.parse(draft.ts) || Date.now())
        // An adapter event can arrive *after* the FS echo: cancel a pending
        // FS event for the same path.
        const held = this.pending.get(path)
        if (held) {
          clearTimeout(held.timer)
          this.pending.delete(path)
        }
        this.gc()
      }
      this.commit(draft)
      return
    }

    if (!path || !isFileKind(draft.kind)) {
      this.commit(draft)
      return
    }

    const touched = this.recentAdapterTouches.get(path)
    const now = Date.parse(draft.ts) || Date.now()
    if (touched !== undefined && Math.abs(now - touched) <= WINDOW_MS) return // adapter already reported it

    // Replace any earlier pending event for the same path (editor save bursts).
    const prev = this.pending.get(path)
    if (prev) clearTimeout(prev.timer)
    const timer = setTimeout(() => {
      this.pending.delete(path)
      this.commit(draft)
    }, WINDOW_MS + 500)
    timer.unref?.()
    this.pending.set(path, { draft, timer })
  }

  /** Flush everything held (for shutdown/tests). */
  flush(): void {
    for (const [path, { draft, timer }] of this.pending) {
      clearTimeout(timer)
      this.pending.delete(path)
      this.commit(draft)
    }
  }

  private gc(): void {
    const cutoff = Date.now() - WINDOW_MS * 5
    for (const [p, t] of this.recentAdapterTouches) {
      if (t < cutoff) this.recentAdapterTouches.delete(p)
    }
  }
}

function isFileKind(kind: string): boolean {
  return kind.startsWith('file.')
}
