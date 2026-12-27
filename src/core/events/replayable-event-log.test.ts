import { Events } from '@shared/protocol/events'
import { describe, expect, it } from 'vitest'
import {
  isLoggedChannel,
  parseLastEventId,
  REPLAY_WINDOW,
  ReplayableEventLog,
  type ReplayableFrame,
  type ResyncFrame,
} from './replayable-event-log'

describe('ReplayableEventLog', () => {
  it('assigns epoch-seq ids from one shared counter across logged channels', () => {
    const log = new ReplayableEventLog('abcdef01')
    const a = log.record(Events.TaskEvent, [
      { task_id: 't1', status: 'created' },
    ])
    const b = log.record(Events.ProbeEvent, [{ ok: true }])
    expect(a.id).toBe('abcdef01-1')
    expect(b.seq).toBe(2)
    expect(b.id).toBe('abcdef01-2')
    expect(log.oldestSeq).toBe(1)
    expect(log.latestSeq).toBe(2)
  })

  it('only the three dl channels are logged', () => {
    expect(isLoggedChannel(Events.TaskEvent)).toBe(true)
    expect(isLoggedChannel(Events.ProbeEvent)).toBe(true)
    expect(isLoggedChannel(Events.RouteEvent)).toBe(true)
    expect(isLoggedChannel(Events.TaskUpdated)).toBe(false)
  })

  it('replays exactly seq > cursor, then continues live', () => {
    const log = new ReplayableEventLog('aaaaaaaa')
    log.record(Events.TaskEvent, [{ n: 1 }])
    log.record(Events.TaskEvent, [{ n: 2 }])
    log.record(Events.TaskEvent, [{ n: 3 }])
    const seen: number[] = []
    const { resync } = log.subscribeAfter(
      { epoch: 'aaaaaaaa', seq: 1 },
      (f) => {
        if ('seq' in f) seen.push(f.seq)
      }
    )
    expect(resync).toBeNull()
    expect(seen).toEqual([2, 3])
    log.record(Events.RouteEvent, [{ n: 4 }])
    expect(seen).toEqual([2, 3, 4])
    expect(log.countListeners()).toBe(1)
  })

  it('epoch mismatch sends resync(epoch_changed) first, then the new-epoch ring', () => {
    const log = new ReplayableEventLog('bbbbbbbb')
    const frames: Array<ReplayableFrame | ResyncFrame> = []
    const { resync } = log.subscribeAfter({ epoch: 'aaaaaaaa', seq: 9 }, (f) =>
      frames.push(f)
    )
    expect(resync).not.toBeNull()
    expect(frames[0]).toBe(resync)
    expect(resync?.channel).toBe(Events.Resync)
    expect(resync?.args[0]).toMatchObject({
      reason: 'epoch_changed',
      epoch: 'bbbbbbbb',
      last_event_id: 'aaaaaaaa-9',
      oldest_seq: 1,
    })
    expect('id' in (frames[0] as object)).toBe(false)
  })

  it('cursor older than the 512 window sends resync(cursor_expired)', () => {
    const log = new ReplayableEventLog('cccccccc')
    for (let i = 0; i < REPLAY_WINDOW + 5; i++) {
      log.record(Events.TaskEvent, [{ n: i }])
    }
    expect(log.oldestSeq).toBe(6)
    const frames: Array<ReplayableFrame | ResyncFrame> = []
    const { resync } = log.subscribeAfter({ epoch: 'cccccccc', seq: 1 }, (f) =>
      frames.push(f)
    )
    expect(resync?.args[0]).toMatchObject({
      reason: 'cursor_expired',
      epoch: 'cccccccc',
      last_event_id: 'cccccccc-1',
      oldest_seq: 6,
    })
    expect(frames[0]).toBe(resync)
    // resync + the whole remaining ring
    expect(frames.length).toBe(1 + REPLAY_WINDOW)
  })

  it('parses epoch-seq cursors and rejects garbage', () => {
    expect(parseLastEventId('abcdef01-42')).toEqual({
      epoch: 'abcdef01',
      seq: 42,
    })
    expect(parseLastEventId('nope')).toBeNull()
    expect(parseLastEventId(undefined)).toBeNull()
  })
})
