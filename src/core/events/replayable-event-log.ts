import { randomBytes } from 'node:crypto'
import { Events } from '@shared/protocol/events'

export const REPLAY_WINDOW = 512

/** The only three channels that carry id/seq/epoch and enter the ring. */
export const LOGGED_CHANNELS: readonly string[] = [
  Events.TaskEvent,
  Events.ProbeEvent,
  Events.RouteEvent,
]

export interface ReplayableFrame {
  channel: string
  args: unknown[]
  id: string
  seq: number
  epoch: string
}

export interface ResyncFrame {
  channel: typeof Events.Resync
  args: [
    {
      reason: 'epoch_changed' | 'cursor_expired'
      epoch: string
      last_event_id: string
      oldest_seq: number
    },
  ]
}

export interface ParsedCursor {
  epoch: string
  seq: number
}

/** `?last_event_id=<epoch>-<seq>`; the token never rides the URL. */
export function parseLastEventId(raw: unknown): ParsedCursor | null {
  if (typeof raw !== 'string') return null
  const m = /^([0-9a-f]{8})-(\d+)$/.exec(raw.trim())
  if (!m) return null
  return { epoch: m[1], seq: Number(m[2]) }
}

export function isLoggedChannel(channel: string): boolean {
  return LOGGED_CHANNELS.includes(channel)
}

/**
 * Shared ring/seq replay log. Same semantics as the
 * Epoch-seq contract: one counter shared by the three logged
 * channels, `id = <epoch>-<seq>`, fixed 512-frame window, and the replay slice
 * + live subscription registered in one synchronous block.
 */
export class ReplayableEventLog {
  readonly epoch: string
  private next = 1
  private readonly ring: ReplayableFrame[] = []
  private readonly listeners = new Set<
    (frame: ReplayableFrame | ResyncFrame) => void
  >()

  constructor(epoch?: string) {
    this.epoch = epoch ?? randomBytes(4).toString('hex')
  }

  /** Record a logged frame; callers must hold `isLoggedChannel` first. */
  record(channel: string, args: unknown[]): ReplayableFrame {
    const seq = this.next++
    const frame: ReplayableFrame = {
      channel,
      args,
      id: `${this.epoch}-${seq}`,
      seq,
      epoch: this.epoch,
    }
    this.ring.push(frame)
    if (this.ring.length > REPLAY_WINDOW) this.ring.shift()
    for (const listener of this.listeners) {
      try {
        listener(frame)
      } catch {
        // a broken socket must not break the bus
      }
    }
    return frame
  }

  /** Oldest seq still replayable (equals next seq when the ring is empty). */
  get oldestSeq(): number {
    return this.ring.length > 0 ? this.ring[0].seq : this.next
  }

  get latestSeq(): number {
    return this.next - 1
  }

  get size(): number {
    return this.ring.length
  }

  /**
   * Replay + subscribe atomically. Returns the resync control frame (to be
   * sent before any replayed frame) when the cursor is unusable:
   *  - different epoch  → `epoch_changed`, then replay the whole new-epoch ring
   *  - seq older than the window → `cursor_expired`, then replay the ring
   */
  subscribeAfter(
    cursor: ParsedCursor | null,
    onFrame: (frame: ReplayableFrame | ResyncFrame) => void
  ): { resync: ResyncFrame | null } {
    let resync: ResyncFrame | null = null
    let replay: ReplayableFrame[] = []
    if (cursor) {
      if (cursor.epoch !== this.epoch) {
        resync = {
          channel: Events.Resync,
          args: [
            {
              reason: 'epoch_changed',
              epoch: this.epoch,
              last_event_id: `${cursor.epoch}-${cursor.seq}`,
              oldest_seq: this.oldestSeq,
            },
          ],
        }
        replay = [...this.ring]
      } else if (cursor.seq < this.oldestSeq - 1) {
        resync = {
          channel: Events.Resync,
          args: [
            {
              reason: 'cursor_expired',
              epoch: this.epoch,
              last_event_id: `${cursor.epoch}-${cursor.seq}`,
              oldest_seq: this.oldestSeq,
            },
          ],
        }
        replay = [...this.ring]
      } else {
        replay = this.ring.filter((frame) => frame.seq > cursor.seq)
      }
    }
    // Resync first, then the replay slice, then live — all in one synchronous
    // block so no frame can interleave between replay and subscription.
    this.listeners.add(onFrame)
    if (resync) onFrame(resync)
    for (const frame of replay) onFrame(frame)
    return { resync }
  }

  unsubscribe(onFrame: (frame: ReplayableFrame | ResyncFrame) => void): void {
    this.listeners.delete(onFrame)
  }

  countListeners(): number {
    return this.listeners.size
  }
}
