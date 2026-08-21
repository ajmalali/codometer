import type { DraftEvent } from '../types.js'

export interface Adapter {
  id: string
  /** Is this agent present/active for the repo? */
  detect(): Promise<boolean>
  /** Historical events, oldest first. */
  backfill(): AsyncIterable<DraftEvent>
  /** Live tail. Returns an unsubscribe function. */
  subscribe(onEvent: (e: DraftEvent) => void): () => void
}
