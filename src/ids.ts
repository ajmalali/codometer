const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

let lastTime = 0
let lastRand: number[] = []

/**
 * Monotonic ULID. Accepts an explicit timestamp so backfilled events sort
 * by their original occurrence time, not ingest time.
 */
export function ulid(time: number = Date.now()): string {
  let t = Math.max(0, Math.floor(time))
  if (t === lastTime) {
    // increment the random part so ids stay monotonic within one millisecond
    for (let i = lastRand.length - 1; i >= 0; i--) {
      const v = lastRand[i]!
      if (v < 31) {
        lastRand[i] = v + 1
        break
      }
      lastRand[i] = 0
    }
  } else {
    lastTime = t
    lastRand = Array.from({ length: 16 }, () => Math.floor(Math.random() * 32))
  }
  let ts = ''
  for (let i = 9; i >= 0; i--) {
    ts = B32[t % 32] + ts
    t = Math.floor(t / 32)
  }
  return ts + lastRand.map((v) => B32[v]).join('')
}
