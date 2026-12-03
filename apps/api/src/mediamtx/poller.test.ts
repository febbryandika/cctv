import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MediaMtxError, type MediaMtxPath } from './client'
import type * as MediaMtxClient from './client'

// Two mocks, one reason each:
//   ../db     the poller reads the camera list and writes transitions;
//             importing it for real opens a postgres pool at module load.
//   ./client  no test may depend on a running MediaMTX.
//
// The client mock is a plain factory rather than recordings.test.ts's
// importOriginal spread: that file needs the real MediaMtxError because its
// route branches on `instanceof`, and this poller catches every failure the
// same way. MediaMtxPath is a type and erases.
const { select, queue } = vi.hoisted(() => {
  // The same queue-based stub as routes/recordings.test.ts, duplicated rather
  // than shared: this repo has no test-util module and every suite is
  // self-contained, so twelve copied lines beat a fixture that couples two
  // files. initialise() makes two shapes of read - .from().where() for the
  // camera list and .from().where().orderBy().limit() for the last event - and
  // one stub covers both by making every stage thenable.
  const queue: unknown[][] = []

  const select = vi.fn(() => {
    const rows = queue.shift() ?? []
    const tail = Object.assign(Promise.resolve(rows), { limit: () => Promise.resolve(rows) })
    const where = vi.fn(() =>
      Object.assign(Promise.resolve(rows), {
        limit: () => Promise.resolve(rows),
        orderBy: () => tail,
      }),
    )
    return { from: vi.fn(() => ({ where })) }
  })

  return { select, queue }
})

const { insert, inserted, fail } = vi.hoisted(() => {
  const inserted: Record<string, unknown>[] = []
  // A mutable box rather than a queue: exactly one test needs a failed write,
  // and a queue that must be drained in the right order is a second thing to
  // get wrong.
  const fail = { next: false }

  const insert = vi.fn(() => ({
    values: vi.fn((row: Record<string, unknown>) => {
      if (fail.next) {
        fail.next = false
        return Promise.reject(new Error('insert failed'))
      }
      inserted.push(row)
      return Promise.resolve([])
    }),
  }))

  return { insert, inserted, fail }
})
vi.mock('../db', () => ({ db: { select, insert } }))

const { listPaths } = vi.hoisted(() => ({ listPaths: vi.fn() }))
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof MediaMtxClient>()),
  listPaths,
}))

// Pushing paths to MediaMTX is sync.test.ts's subject. Here it is only WHEN the
// poller asks for it.
const { reconcile } = vi.hoisted(() => ({ reconcile: vi.fn() }))
vi.mock('./sync', () => ({ reconcile }))

// Integer literals, never new Date('...'): the suite runs under both TZ=UTC and
// TZ=Asia/Jakarta and must produce identical output.
const NOW = 1787884259000 // 2026-08-28T02:30:59Z

const path = (name: string, ready: boolean): MediaMtxPath => ({
  name,
  ready,
  readyTime: ready ? NOW - 60_000 : null,
  tracks: ready ? ['H264'] : [],
  source: null,
})

const YARD_UP = path('yard', true)
const YARD_DOWN = path('yard', false)
// sourceOnDemand: yes, so it is legitimately not-ready whenever nobody is
// watching. It has no row in `cameras`.
const SUB_IDLE = path('yard_sub', false)

// initialise() reads the camera list, then one last-event row per camera.
const primeInit = (slugs: string[], lastKinds: (('up' | 'down') | null)[]) => {
  queue.push(slugs.map((slug) => ({ slug })))
  for (const kind of lastKinds) queue.push(kind ? [{ kind }] : [])
}

// The module keeps last-known state in a module-level Map, so each test needs a
// fresh copy of the module. resetModules() rather than an exported reset:
// rate-limit.ts exposes reset() because its store is a CLOSURE a test cannot
// otherwise reach, and explicitly so "production code still cannot clear it".
// A module global is already reachable this way, so shipping an affordance
// would be the opposite of that precedent. Hoisted mocks keep their identity
// across the reload.
const load = () => import('./poller')

let errorSpy: ReturnType<typeof vi.spyOn>
let logSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  vi.resetModules()
  queue.length = 0
  inserted.length = 0
  fail.next = false
  select.mockClear()
  insert.mockClear()
  listPaths.mockReset().mockResolvedValue([YARD_UP, SUB_IDLE])
  reconcile.mockReset().mockResolvedValue(undefined)
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  errorSpy.mockRestore()
  logSpy.mockRestore()
  vi.unstubAllEnvs()
})

describe('transitions', () => {
  const KNOWN_UP = new Map([['yard', 'up' as const]])
  const KNOWN_DOWN = new Map([['yard', 'down' as const]])

  it('emits nothing when a known-up camera is still ready', async () => {
    const { transitions } = await load()

    expect(transitions(KNOWN_UP, [YARD_UP])).toEqual([])
  })

  it('emits nothing when a known-down camera is still not ready', async () => {
    const { transitions } = await load()

    expect(transitions(KNOWN_DOWN, [YARD_DOWN])).toEqual([])
  })

  it('emits a down when a known-up camera stops being ready', async () => {
    const { transitions } = await load()

    expect(transitions(KNOWN_UP, [YARD_DOWN])).toEqual([
      { slug: 'yard', kind: 'down', detail: null },
    ])
  })

  it('emits an up when a known-down camera becomes ready', async () => {
    const { transitions } = await load()

    expect(transitions(KNOWN_DOWN, [YARD_UP])).toEqual([{ slug: 'yard', kind: 'up', detail: null }])
  })

  // Paths are pushed at runtime and MediaMTX forgets them when it restarts. A
  // missing path says MediaMTX lost its configuration, not that the camera went
  // down, so it is no transition at all - pollOnce reconciles instead.
  it('skips a camera absent from the path list', async () => {
    const { transitions } = await load()

    expect(transitions(KNOWN_UP, [])).toEqual([])
    expect(transitions(KNOWN_DOWN, [])).toEqual([])
  })

  // The highest-value case here. stream_events.cameraSlug references
  // cameras.slug, and yard_sub has no row - so a poller that iterated the path
  // list instead of the known map would attempt a foreign-key violation every
  // ten seconds, forever, every time somebody opened the live view.
  it('ignores MediaMTX paths that are not cameras', async () => {
    const { transitions } = await load()

    expect(transitions(KNOWN_UP, [YARD_UP, SUB_IDLE])).toEqual([])
    expect(transitions(new Map(), [SUB_IDLE, path('yard_sub', true)])).toEqual([])
  })

  it('reads ready, not online, for a path that is up but idle', async () => {
    const { transitions } = await load()

    // A MediaMTX payload where `online` would say true and `ready` says false.
    // `online` is absent from the schema, so the only signal here is `ready`.
    expect(transitions(KNOWN_UP, [{ ...YARD_DOWN, readyTime: NOW - 3_600_000 }])).toEqual([
      { slug: 'yard', kind: 'down', detail: null },
    ])
  })

  it('emits one entry per changed camera and skips the unchanged one', async () => {
    const { transitions } = await load()
    const known = new Map([
      ['yard', 'up' as const],
      ['gate', 'down' as const],
      ['door', 'up' as const],
    ])

    expect(transitions(known, [YARD_DOWN, path('gate', true), path('door', true)])).toEqual([
      { slug: 'yard', kind: 'down', detail: null },
      { slug: 'gate', kind: 'up', detail: null },
    ])
  })

  it('does not mutate the map it is given', async () => {
    const { transitions } = await load()
    const known = new Map([['yard', 'up' as const]])

    transitions(known, [YARD_DOWN])

    expect(known.get('yard')).toBe('up')
  })
})

describe('pollOnce', () => {
  it('writes exactly one row for a down transition, stamped at the detection instant', async () => {
    primeInit(['yard'], ['up'])
    listPaths.mockResolvedValue([YARD_DOWN, SUB_IDLE])
    const { pollOnce } = await load()

    await pollOnce()

    expect(inserted).toHaveLength(1)
    expect(inserted[0]).toMatchObject({ cameraSlug: 'yard', kind: 'down', detail: null })
    // The detection instant, never readyTime: inferCause() matches a `down`
    // only inside [gap.start, gap.end), and a backdated one lands before the
    // gap begins and silently reads `unknown`.
    expect((inserted[0]?.at as Date).getTime()).toBe(NOW)
  })

  // M7 in the mutation pass: backdating `at` to the path's readyTime survived
  // every other assertion, because a not-ready path usually reports null. These
  // two pin the rule from both sides, because readyTime is the single most
  // tempting "improvement" a later reader will propose - and inferCause() only
  // matches a `down` inside [gap.start, gap.end), so a backdated one reads
  // `unknown` with nothing wrong in any log.
  it('stamps an up at the detection instant, not at readyTime', async () => {
    primeInit(['yard'], ['down'])
    // Ready for an hour already; the transition is only now being observed.
    listPaths.mockResolvedValue([{ ...YARD_UP, readyTime: NOW - 3_600_000 }])
    const { pollOnce } = await load()

    await pollOnce()

    expect((inserted[0]?.at as Date).getTime()).toBe(NOW)
  })

  it('stamps a down at the detection instant, not at a stale readyTime', async () => {
    primeInit(['yard'], ['up'])
    // MediaMTX keeps reporting the last time the path WAS ready, which is
    // before the gap this down explains.
    listPaths.mockResolvedValue([{ ...YARD_DOWN, readyTime: NOW - 600_000 }])
    const { pollOnce } = await load()

    await pollOnce()

    expect((inserted[0]?.at as Date).getTime()).toBe(NOW)
  })

  it('writes nothing when the state has not changed', async () => {
    primeInit(['yard'], ['up'])
    const { pollOnce } = await load()

    await pollOnce()

    expect(inserted).toHaveLength(0)
  })

  // The assertion this build-order step is defined by.
  it('writes exactly one row per change, not one per poll', async () => {
    primeInit(['yard'], ['up'])
    listPaths.mockResolvedValue([YARD_DOWN, SUB_IDLE])
    const { pollOnce } = await load()

    await pollOnce()
    await pollOnce()
    await pollOnce()

    expect(inserted).toHaveLength(1)
  })

  it('writes down, up and down again across a flap', async () => {
    primeInit(['yard'], ['up'])
    const { pollOnce } = await load()

    listPaths.mockResolvedValue([YARD_DOWN])
    await pollOnce()
    listPaths.mockResolvedValue([YARD_UP])
    await pollOnce()
    listPaths.mockResolvedValue([YARD_DOWN])
    await pollOnce()

    expect(inserted.map((row) => row.kind)).toEqual(['down', 'up', 'down'])
  })

  // Build order step 9, task 3: a restart must not manufacture a transition.
  it('writes nothing when a restart finds the camera as the table left it', async () => {
    primeInit(['yard'], ['down'])
    listPaths.mockResolvedValue([YARD_DOWN, SUB_IDLE])
    const { pollOnce } = await load()

    await pollOnce()

    expect(inserted).toHaveLength(0)
  })

  it('writes nothing on a fresh table when the camera is already up', async () => {
    primeInit(['yard'], [null])
    const { pollOnce } = await load()

    await pollOnce()

    expect(inserted).toHaveLength(0)
  })

  it('writes one down on a fresh table when the camera is already down', async () => {
    primeInit(['yard'], [null])
    listPaths.mockResolvedValue([YARD_DOWN])
    const { pollOnce } = await load()

    await pollOnce()

    expect(inserted).toHaveLength(1)
    expect(inserted[0]).toMatchObject({ kind: 'down' })
  })

  it('skips disabled cameras entirely', async () => {
    // initialise() filters on enabled, so a disabled camera never reaches the
    // known map and cannot produce a row.
    primeInit([], [])
    listPaths.mockResolvedValue([YARD_DOWN])
    const { pollOnce } = await load()

    await pollOnce()

    expect(inserted).toHaveLength(0)
  })

  it('does not treat an unreachable control API as a camera going down', async () => {
    primeInit(['yard'], ['up'])
    listPaths.mockRejectedValue(new MediaMtxError('unreachable'))
    const { pollOnce } = await load()

    await expect(pollOnce()).resolves.toBeUndefined()

    expect(inserted).toHaveLength(0)
    expect(errorSpy).toHaveBeenCalled()
  })

  // The half that proves in-memory state survived the failure.
  it('still records the transition on the poll after MediaMTX comes back', async () => {
    primeInit(['yard'], ['up'])
    listPaths.mockRejectedValueOnce(new MediaMtxError('unreachable'))
    listPaths.mockResolvedValue([YARD_DOWN])
    const { pollOnce } = await load()

    await pollOnce()
    await pollOnce()

    expect(inserted).toHaveLength(1)
    expect(inserted[0]).toMatchObject({ kind: 'down' })
  })

  it('retries a failed insert on the next poll with a later timestamp', async () => {
    primeInit(['yard'], ['up'])
    listPaths.mockResolvedValue([YARD_DOWN])
    fail.next = true
    const { pollOnce } = await load()

    await expect(pollOnce()).resolves.toBeUndefined()
    expect(inserted).toHaveLength(0)

    vi.setSystemTime(NOW + 10_000)
    await pollOnce()

    expect(inserted).toHaveLength(1)
    expect((inserted[0]?.at as Date).getTime()).toBe(NOW + 10_000)
  })

  it('survives a startup read failure and initialises on the next poll', async () => {
    select.mockImplementationOnce(() => {
      throw new Error('postgres not ready')
    })
    const { pollOnce } = await load()

    await expect(pollOnce()).resolves.toBeUndefined()
    expect(inserted).toHaveLength(0)

    primeInit(['yard'], ['up'])
    listPaths.mockResolvedValue([YARD_DOWN])
    await pollOnce()

    expect(inserted).toHaveLength(1)
  })

  it('stamps every transition in one poll with the same instant', async () => {
    primeInit(['yard', 'gate'], ['up', 'up'])
    listPaths.mockResolvedValue([YARD_DOWN, path('gate', false)])
    const { pollOnce } = await load()

    await pollOnce()

    expect(inserted).toHaveLength(2)
    expect((inserted[0]?.at as Date).getTime()).toBe((inserted[1]?.at as Date).getTime())
  })

  it('records the surviving camera when another write fails', async () => {
    primeInit(['yard', 'gate'], ['up', 'up'])
    listPaths.mockResolvedValue([YARD_DOWN, path('gate', false)])
    fail.next = true
    const { pollOnce } = await load()

    await pollOnce()

    expect(inserted).toHaveLength(1)
    expect(inserted[0]).toMatchObject({ cameraSlug: 'gate' })
  })

  // Two ticks overlapping is not hypothetical: a cold Neon compute plus
  // listPaths()'s 3s timeout can push one poll past the 10s interval, and
  // stream_events has no unique constraint to catch the duplicate row.
  it('does not run twice concurrently', async () => {
    primeInit(['yard'], ['up'])
    listPaths.mockResolvedValue([YARD_DOWN])
    const { pollOnce } = await load()

    await Promise.all([pollOnce(), pollOnce()])

    expect(inserted).toHaveLength(1)
    // The camera list plus one last-event read, once - not twice.
    expect(select).toHaveBeenCalledTimes(2)
  })
})

// The SSE feed for /health/events. In-process pub/sub, which only works because
// the poller and the API are the same process - the SPEC 2.3 argument for a
// separate API server showing up as a feature rather than as a cost.
describe('subscribe', () => {
  it('delivers a transition, stamped with the detection instant', async () => {
    primeInit(['yard'], ['up'])
    listPaths.mockResolvedValue([YARD_DOWN])
    const { pollOnce, subscribe } = await load()

    const seen: unknown[] = []
    subscribe((event) => seen.push(event))
    await pollOnce()

    // The DETECTION instant, matching the row that was written - never
    // readyTime, which would predate the gap the transition explains.
    expect(seen).toEqual([{ slug: 'yard', kind: 'down', detail: null, at: NOW }])
  })

  // The audit trail wins. A subscriber told about a transition that was not
  // persisted would put the health page and stream_events into disagreement,
  // and the next poll retries the write - which would then emit it twice.
  it('says nothing when the write failed', async () => {
    primeInit(['yard'], ['up'])
    listPaths.mockResolvedValue([YARD_DOWN])
    fail.next = true
    const { pollOnce, subscribe } = await load()

    const seen: unknown[] = []
    subscribe((event) => seen.push(event))
    await pollOnce()

    expect(inserted).toHaveLength(0)
    expect(seen).toEqual([])
  })

  it('stops delivering once unsubscribed', async () => {
    primeInit(['yard'], ['up'])
    listPaths.mockResolvedValue([YARD_DOWN])
    const { pollOnce, subscribe } = await load()

    const seen: unknown[] = []
    const unsubscribe = subscribe((event) => seen.push(event))
    unsubscribe()
    await pollOnce()

    expect(inserted).toHaveLength(1)
    expect(seen).toEqual([])
  })

  // A dropped SSE frame is a page that refreshes a beat late; an exception
  // escaping into setInterval is a camera that stops being watched.
  it('one listener throwing takes down neither the poll nor another listener', async () => {
    primeInit(['yard'], ['up'])
    listPaths.mockResolvedValue([YARD_DOWN])
    const { pollOnce, subscribe } = await load()

    const seen: unknown[] = []
    subscribe(() => {
      throw new Error('listener blew up')
    })
    subscribe((event) => seen.push(event))

    await expect(pollOnce()).resolves.toBeUndefined()

    expect(inserted).toHaveLength(1)
    expect(seen).toHaveLength(1)
    expect(errorSpy).toHaveBeenCalled()
  })
})

// No `does nothing while VITEST is set` case any more: that guard is gone. It
// was replaced by the src/server.ts entrypoint split, so nothing under test
// imports the module that calls startPoller at all - which is why this suite can
// call it directly with no environment stubbing.
describe('startPoller', () => {
  it('polls immediately and then on the interval, and ignores a second start', async () => {
    primeInit(['yard'], ['up'])
    const { startPoller } = await load()

    startPoller()
    startPoller()
    await vi.advanceTimersByTimeAsync(0)
    expect(listPaths).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(10_000)

    // Two, not three: the second startPoller() did not open a second interval.
    expect(listPaths).toHaveBeenCalledTimes(2)
  })
})

describe('a camera whose path is missing', () => {
  it('skips transitions for cameras whose path is missing and reconciles', async () => {
    primeInit(['yard', 'gate'], ['up', 'up'])
    listPaths.mockResolvedValue([path('gate', false)])
    const { pollOnce } = await load()

    await pollOnce()

    expect(reconcile).toHaveBeenCalledOnce()
    // gate's path is present and down: that is still a transition.
    expect(inserted).toHaveLength(1)
    expect(inserted[0]).toMatchObject({ cameraSlug: 'gate', kind: 'down' })
  })

  // A path MediaMTX keeps refusing would otherwise mean a database read and a
  // round of config calls every ten seconds, forever.
  it('reconciles at most once a minute', async () => {
    primeInit(['yard'], ['up'])
    listPaths.mockResolvedValue([])
    const { pollOnce } = await load()

    await pollOnce()
    vi.setSystemTime(NOW + 30_000)
    await pollOnce()
    expect(reconcile).toHaveBeenCalledTimes(1)

    vi.setSystemTime(NOW + 61_000)
    await pollOnce()
    expect(reconcile).toHaveBeenCalledTimes(2)
  })

  it('survives a failed reconcile', async () => {
    primeInit(['yard'], ['up'])
    listPaths.mockResolvedValue([])
    reconcile.mockRejectedValue(new Error('mediamtx: unreachable'))
    const { pollOnce } = await load()

    await expect(pollOnce()).resolves.toBeUndefined()
    expect(inserted).toHaveLength(0)
  })

  it('does not reconcile when every camera has its path', async () => {
    primeInit(['yard'], ['up'])
    const { pollOnce } = await load()

    await pollOnce()

    expect(reconcile).not.toHaveBeenCalled()
  })
})

describe('invalidateCameras', () => {
  it('re-reads the camera list on the next tick', async () => {
    primeInit(['yard'], ['up'])
    const { invalidateCameras, pollOnce } = await load()
    await pollOnce()
    const reads = select.mock.calls.length

    primeInit(['yard', 'gate'], ['up', 'up'])
    listPaths.mockResolvedValue([YARD_UP, path('gate', false)])
    invalidateCameras()
    await pollOnce()

    expect(select.mock.calls.length).toBe(reads + 3)
    expect(inserted).toEqual([expect.objectContaining({ cameraSlug: 'gate', kind: 'down' })])
  })
})

// No-video detection. Some Bardi firmware stops sending VIDEO on the main
// session when its sub session is torn down; audio keeps the path `ready`. The
// bitrate is the only signal MediaMTX's path list carries: measured 2026-12-03,
// audio alone ~65 kbps, the lowest stream with video ~160 kbps.
const TICK = 10_000
// Bytes that arrive in one 10s tick at a given bitrate.
const per10s = (kbps: number) => (kbps * 1000 * 10) / 8
const withBytes = (p: MediaMtxPath, inboundBytes: number): MediaMtxPath => ({ ...p, inboundBytes })

describe('trackVideo', () => {
  // Feeds one camera's successive byte counters through trackVideo, one tick
  // apart, and returns the last result.
  const run = async (counters: (number | 'not-ready' | 'missing')[]) => {
    const { trackVideo } = await load()
    let samples = new Map()
    let result = trackVideo(samples, ['yard'], [], NOW)
    counters.forEach((counter, i) => {
      const paths =
        counter === 'missing'
          ? []
          : counter === 'not-ready'
            ? [YARD_DOWN]
            : [withBytes(YARD_UP, counter)]
      result = trackVideo(samples, ['yard'], paths, NOW + i * TICK)
      samples = result.samples
    })
    return result
  }

  const low = (n: number) => Array.from({ length: n + 1 }, (_, i) => i * per10s(65))

  it('takes the first reading as a baseline, never a verdict', async () => {
    expect((await run([0])).noVideo.size).toBe(0)
  })

  it('flags a camera after three polls under the floor, with the bitrate', async () => {
    expect((await run(low(3))).noVideo.get('yard')).toBe(65)
  })

  it('does not flag after only two low polls', async () => {
    expect((await run(low(2))).noVideo.has('yard')).toBe(false)
  })

  it('clears the flag on a reading above the floor', async () => {
    const counters = low(3)
    counters.push(counters.at(-1)! + per10s(400))
    expect((await run(counters)).noVideo.has('yard')).toBe(false)
  })

  // The reconnect replaces the path, and MediaMTX restarts its counter from 0.
  // That tick is "no reading": clearing the flag there would write an `up` for
  // a camera nobody has seen video from yet.
  it('keeps the flag when the counter goes backwards', async () => {
    expect((await run([...low(3), 1000])).noVideo.get('yard')).toBe(65)
  })

  it('keeps the flag through a tick where the path is missing', async () => {
    expect((await run([...low(3), 'missing'])).noVideo.get('yard')).toBe(65)
  })

  it('drops a camera whose path is not ready - that is a plain down', async () => {
    const result = await run([...low(3), 'not-ready'])
    expect(result.noVideo.has('yard')).toBe(false)
    expect(result.samples.has('yard')).toBe(false)
  })

  it('treats a path without inboundBytes as no reading', async () => {
    const { trackVideo } = await load()
    const first = trackVideo(new Map(), ['yard'], [YARD_UP], NOW)
    expect(first.samples.has('yard')).toBe(false)
    expect(first.noVideo.size).toBe(0)
  })
})

describe('transitions with a no-video verdict', () => {
  const KNOWN_UP = new Map([['yard', 'up' as const]])
  const KNOWN_DOWN = new Map([['yard', 'down' as const]])
  const NO_VIDEO = new Map([['yard', 65]])

  it('writes a down that says why, for a ready path with no video', async () => {
    const { transitions } = await load()
    expect(transitions(KNOWN_UP, [YARD_UP], NO_VIDEO)).toEqual([
      { slug: 'yard', kind: 'down', detail: 'no video (65 kbps)' },
    ])
  })

  it('keeps a not-ready path a plain down', async () => {
    const { transitions } = await load()
    expect(transitions(KNOWN_UP, [YARD_DOWN], NO_VIDEO)).toEqual([
      { slug: 'yard', kind: 'down', detail: null },
    ])
  })

  it('writes no up while the video is still missing', async () => {
    const { transitions } = await load()
    expect(transitions(KNOWN_DOWN, [YARD_UP], NO_VIDEO)).toEqual([])
  })
})

describe('pollOnce no-video handling', () => {
  // Polls once per tick, with `counters` as yard's inboundBytes.
  const pollTicks = async (counters: number[], from = 0) => {
    const { pollOnce } = await load()
    for (const [i, counter] of counters.entries()) {
      vi.setSystemTime(NOW + (from + i) * TICK)
      listPaths.mockResolvedValueOnce([withBytes(YARD_UP, counter), SUB_IDLE])
      await pollOnce()
    }
  }
  const LOW = [0, 1, 2, 3].map((i) => i * per10s(65))

  it('records one down, saying why, after three low polls', async () => {
    primeInit(['yard'], ['up'])

    await pollTicks(LOW)

    expect(inserted).toEqual([
      {
        cameraSlug: 'yard',
        kind: 'down',
        at: new Date(NOW + 3 * TICK),
        detail: 'no video (65 kbps)',
      },
    ])
  })

  // An automatic reconnect was built and removed on 2026-12-03: replacing the
  // main path made these cameras refuse every new session for over ten
  // minutes. Detection must never write to MediaMTX's configuration.
  it('never touches the MediaMTX configuration over a no-video verdict', async () => {
    primeInit(['yard'], ['up'])

    await pollTicks(Array.from({ length: 20 }, (_, i) => i * per10s(65)))

    expect(reconcile).not.toHaveBeenCalled()
  })

  it('writes nothing more while the video stays gone', async () => {
    primeInit(['yard'], ['up'])

    await pollTicks([...LOW, 4 * per10s(65), 5 * per10s(65)])

    expect(inserted).toHaveLength(1)
  })

  it('writes no up on a counter reset, and an up once video arrives', async () => {
    primeInit(['yard'], ['up'])

    // Low x3, then the source reconnects and its counter restarts, then video.
    await pollTicks([...LOW, 1000, 1000 + per10s(400)])

    expect(inserted.map((row) => row.kind)).toEqual(['down', 'up'])
    expect(inserted[1]?.at).toEqual(new Date(NOW + 5 * TICK))
  })

  it('reports the verdict for GET /cameras', async () => {
    primeInit(['yard'], ['up'])
    const { noVideoSlugs } = await load()

    expect(noVideoSlugs().has('yard')).toBe(false)
    await pollTicks(LOW)
    expect(noVideoSlugs().has('yard')).toBe(true)
  })
})
