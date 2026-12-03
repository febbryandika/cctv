import { desc, eq } from 'drizzle-orm'
import { db } from '../db'
import { cameras, streamEvents } from '../db/schema'
import { listPaths, type MediaMtxPath } from './client'
import { reconcile } from './sync'

// The up/down audit trail (docs/ARCHITECTURE.md#observability). Every row here
// is what turns an anonymous hole in the timeline into "the camera went down at
// 03:14" - inferCause() reads them and nothing else does.
//
// The last known state lives in MEMORY, and that is the design rather than an
// optimisation. db/index.ts sets idle_timeout: 30 so Neon's Free compute can
// scale to zero after five minutes; a poller that re-read the last event every
// tick would keep it awake ~730 h/month against a 100 CU-hour budget and get
// the project suspended partway through the month. Postgres is therefore
// touched exactly twice at startup and once per transition - which, for a
// camera that stays up, is never again.
//
// process.env and global setInterval, never Bun.*: apps/web typechecks a
// type-only import of ../index, which pulls this file into ITS program, and
// that program has no @types/bun.

// SPEC 2.1 fixes this at 10s, and it is a constant rather than an env var on
// purpose: inferCause() in timeline/coverage.ts documents that a gap shorter
// than this interval is honestly `unknown`, and a configurable interval would
// make that comment a lie for some deployments.
const POLL_INTERVAL_MS = 10_000

type Kind = 'up' | 'down'

export type Transition = { slug: string; kind: Kind; detail: string | null }

// null until the first FULLY successful read. A partial read must leave it null
// so the next tick retries; adopting half a camera list would silently default
// the rest to `up` for the life of the process.
let known: Map<string, Kind> | null = null

// Re-entrancy guard, and it is load-bearing. A cold Neon compute plus
// listPaths()'s 3s timeout can push one poll past the 10s interval, and
// setInterval does not wait. Two overlapping polls would both see known ===
// null, both initialise, both compute the same transition and both insert -
// and stream_events has no unique constraint to catch the duplicate. Set
// synchronously before the first await, which is what makes it work.
let polling = false

// A path MediaMTX keeps refusing would otherwise cost a database read and a
// round of config calls every tick, forever - and on Neon's Free plan, a
// compute that never sleeps (db/index.ts). One attempt a minute is plenty to
// recover from a MediaMTX restart.
const RECONCILE_MIN_INTERVAL_MS = 60_000
let lastReconcile = -Infinity

// Set by invalidateCameras(), consumed at the start of the next tick. A flag
// rather than clearing `known` directly: a tick already in flight holds on to
// `known` across awaits, and nulling it under that tick would crash it.
let stale = false

/**
 * Re-read the camera list on the next tick. Called after every camera write
 * from the web, so a camera added, disabled or deleted is polled - or not - from
 * the next tick on rather than from the next restart.
 */
export function invalidateCameras(): void {
  stale = true
}

// A boolean rather than the timer handle: nothing ever stops the poller - the
// process is the lifecycle (docs/ARCHITECTURE.md#why-a-separate-api-server) -
// so the handle would be dead weight.
let started = false

// What /health/events streams to the browser. `at` is the DETECTION instant the
// row was written with, epoch ms - not readyTime, for the reason spelled out at
// the insert below.
export type Emitted = Transition & { at: number }

// In-process pub/sub, and it only works because the poller and the API are the
// same process. That is the SPEC 2.3 argument for a separate API server showing
// up as a feature rather than as a cost: a long-lived job here is plain module
// code, and an SSE handler can subscribe to it with no broker in between.
const listeners = new Set<(event: Emitted) => void>()

/** Listen for transitions as they are recorded. Returns an unsubscribe. */
export function subscribe(listener: (event: Emitted) => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

// One listener's failure must not take the poller - or any other listener -
// down with it. A dropped SSE frame is a page that refreshes a beat late; an
// unhandled rejection inside setInterval is a camera that stops being watched.
function emit(event: Emitted): void {
  for (const listener of listeners) {
    try {
      listener(event)
    } catch (error) {
      console.error('poller: transition listener failed -', error)
    }
  }
}

// Enabled cameras and the last transition recorded for each, read ONCE per
// process. This is what makes an API restart quiet: the poller compares against
// what is already in the table rather than against a blank slate, so restarting
// while the camera is up writes nothing.
//
// N+1: one query for the camera list, then one per camera for its last
// transition. N is the number of cameras, this runs once per process, and the
// app seeds exactly one - so it is two queries at startup and never again. If N
// ever grows the fix is db.selectDistinctOn([streamEvents.cameraSlug], ...)
// ordered by (cameraSlug, desc(at)), which is still two queries; the DISTINCT ON
// ordering rule is not worth learning for one camera. What it must NOT become is
// "read every event and take the first per slug in JS" - that reads a table
// which grows without bound.
async function initialise(): Promise<Map<string, Kind>> {
  const rows = await db
    .select({ slug: cameras.slug })
    .from(cameras)
    .where(eq(cameras.enabled, true))

  const state = new Map<string, Kind>()

  for (const row of rows) {
    const [last] = await db
      .select({ kind: streamEvents.kind })
      .from(streamEvents)
      .where(eq(streamEvents.cameraSlug, row.slug))
      .orderBy(desc(streamEvents.at))
      .limit(1)

    // `up` when there is no history at all. A fresh database plus a camera that
    // is already up then writes nothing, and one that is already down writes a
    // single `down` - which is the interesting half. Defaulting to `down`
    // instead would write a spurious `up` on every first start, and an `up` is
    // not a transition.
    state.set(row.slug, last?.kind ?? 'up')
  }

  return state
}

// No-video detection. `ready` is not enough: some Bardi firmware stops sending
// VIDEO on the main RTSP session when the sub session is torn down, while the
// audio keeps flowing and keeps the path `ready` - so the camera reads `up`, the
// live tile decodes nothing, and a recording would be audio only. MediaMTX's
// path list has no per-track counters, so the bitrate is the signal.
//
// Measured on 2026-12-03 against the reference fleet: audio alone (G.711) is
// ~65 kbps; the lowest stream WITH video was ~160 kbps, and a 2304x1296 H.265
// keyframe every ~3 s is ~220 kbps on its own. 100 kbps sits between the two.
// Constants, not env vars, for the same reason POLL_INTERVAL_MS is one. The
// cost if wrong: a camera whose main stream is legitimately under 100 kbps is
// shown offline while it works.
export const VIDEO_FLOOR_KBPS = 100
// Three polls (~30 s) under the floor, so one quiet stretch is not a verdict.
export const NO_VIDEO_POLLS = 3

/** The last byte counter seen for a camera's main path. */
export type VideoSample = {
  bytes: number
  at: number
  // Consecutive readings under the floor.
  low: number
  // The last bitrate measured, for the `down` row's detail.
  kbps: number | null
}

// Pure, like transitions(): the previous samples plus what MediaMTX reports
// now, out come the next samples and the cameras with no video (slug -> kbps).
//
// "No reading" never changes a verdict either way. A first sample, a counter
// that went backwards (the source reconnected or the path was replaced, and
// MediaMTX restarted its counter at 0) and a path missing or without a counter
// all keep what was known - otherwise that tick would clear the flag and write
// an `up` for a camera nobody has seen video from yet. A path that is not
// ready drops its sample: that camera is a plain `down` already.
export function trackVideo(
  prev: ReadonlyMap<string, VideoSample>,
  slugs: Iterable<string>,
  paths: MediaMtxPath[],
  now: number,
): { samples: Map<string, VideoSample>; noVideo: Map<string, number> } {
  const byName = new Map(paths.map((path) => [path.name, path]))
  const samples = new Map<string, VideoSample>()
  const noVideo = new Map<string, number>()

  for (const slug of slugs) {
    const path = byName.get(slug)
    const last = prev.get(slug)
    let next: VideoSample | undefined

    if (path !== undefined && !path.ready) {
      next = undefined
    } else if (path?.inboundBytes === undefined) {
      next = last
    } else if (last === undefined) {
      next = { bytes: path.inboundBytes, at: now, low: 0, kbps: null }
    } else if (path.inboundBytes < last.bytes || now <= last.at) {
      next = { ...last, bytes: path.inboundBytes, at: now }
    } else {
      // bits per millisecond is kilobits per second.
      const kbps = ((path.inboundBytes - last.bytes) * 8) / (now - last.at)
      next = {
        bytes: path.inboundBytes,
        at: now,
        low: kbps < VIDEO_FLOOR_KBPS ? last.low + 1 : 0,
        kbps,
      }
    }

    if (next === undefined) continue
    samples.set(slug, next)
    if (next.low >= NO_VIDEO_POLLS) noVideo.set(slug, Math.round(next.kbps ?? 0))
  }

  return { samples, noVideo }
}

let samples = new Map<string, VideoSample>()
let noVideo = new Map<string, number>()

/**
 * Cameras whose main path is ready but carries no video, as of the last poll.
 * GET /cameras reports them offline: audio alone is not a camera that works.
 */
export function noVideoSlugs(): ReadonlySet<string> {
  return new Set(noVideo.keys())
}

// Pure: last-known state plus what MediaMTX reports, out come the rows to
// write. No I/O and no clock, which is what lets "transitions only" be tested
// with no mocking at all - the same bargain joinStatus() makes in
// routes/cameras.ts.
//
// It iterates KNOWN, never `paths`, and that is the difference between working
// and a foreign-key violation every ten seconds. `yard_sub` is
// sourceOnDemand: yes, so its `ready` flips every time somebody opens or closes
// the live view; it is a MediaMTX path with no row in `cameras`, and
// stream_events.cameraSlug references cameras.slug. Iterating what MediaMTX
// reports would try to write events for it forever.
export function transitions(
  known: ReadonlyMap<string, Kind>,
  paths: MediaMtxPath[],
  noVideo: ReadonlyMap<string, number> = new Map(),
): Transition[] {
  const byName = new Map(paths.map((path) => [path.name, path]))
  const out: Transition[] = []

  for (const [slug, last] of known) {
    const path = byName.get(slug)

    // No path is not a camera going down. Paths are pushed at runtime
    // (./sync.ts) and MediaMTX forgets them when it restarts, so a missing path
    // means MediaMTX lost its configuration - pollOnce reconciles, and the
    // camera is judged again once its path is back. Recording it as `down`
    // would blame the camera for a restart and label the gap camera_down.
    if (path === undefined) continue

    // `ready`, never `online`. MediaMTX reports online: true for an idle
    // on-demand path, so `online` would call a camera that has been down for
    // hours live; it is deliberately absent from the Zod schema in client.ts.
    // And `ready` alone is not `up` either: audio with no video is down.
    const kbps = path.ready ? noVideo.get(slug) : undefined
    const kind: Kind = path.ready && kbps === undefined ? 'up' : 'down'
    if (kind === last) continue

    out.push({ slug, kind, detail: kbps === undefined ? null : `no video (${kbps} kbps)` })
  }

  return out
}

// One tick. Exported so the tests can drive it directly instead of waiting on
// an interval. Never rejects: an unhandled rejection inside setInterval would
// take the API process down, and a camera poller may not be able to do that.
export async function pollOnce(): Promise<void> {
  if (polling) return
  polling = true

  try {
    if (stale) {
      stale = false
      known = null
    }

    if (!known) {
      try {
        known = await initialise()
      } catch (error) {
        // Postgres not up yet, or Neon still cold. Leave known null and try
        // again in ten seconds rather than making a slow database fatal to a
        // process whose other job is serving video.
        console.error('poller: startup read failed -', error)
        return
      }
    }

    let paths: MediaMtxPath[]
    try {
      paths = await listPaths()
    } catch (error) {
      // NOT a `down`. routes/cameras.ts keeps "this camera is down" and "we
      // could not tell" as different facts, and so does this: writing `down`
      // here would blame the camera for the API server's own blindness, and
      // label the resulting gap camera_down on no evidence. The gap reads
      // `unknown`, which SPEC 4.4 calls the interesting one. State is left
      // untouched, so the transition is still detected once MediaMTX answers.
      console.error('poller: control API unreachable -', error)
      return
    }

    // Before reconcile and the inserts, so the clock is the moment the counters
    // were read rather than whenever the database answered.
    const readAt = Date.now()
    const tracked = trackVideo(samples, known.keys(), paths, readAt)
    samples = tracked.samples
    noVideo = tracked.noVideo

    // MediaMTX restarted and forgot the paths this app pushed, or never got
    // them. Put them back; the cameras concerned are skipped by transitions()
    // this tick and judged on the next one.
    if ([...known.keys()].some((slug) => !paths.some((path) => path.name === slug))) {
      const now = Date.now()
      if (now - lastReconcile >= RECONCILE_MIN_INTERVAL_MS) {
        lastReconcile = now
        await reconcile().catch((error: unknown) => {
          console.error('poller: reconcile failed -', error)
        })
      }
    }

    // One instant, shared by every row this tick writes, captured after the
    // fetch so it is the moment we actually learned the state.
    //
    // The DETECTION instant, and never readyTime. inferCause() matches a `down`
    // only inside [gap.start, gap.end), and a down written a few seconds late
    // lands just inside the gap it explains - which is why coverage.ts's own
    // comment endorses the lateness. Backdating to readyTime would place it
    // before the gap began, inferCause would decline to match, and the gap
    // would read `unknown` with nothing wrong in any log.
    const at = new Date()

    // Sequentially, each in its own try: one camera's failed write must not
    // abort another's, and a fan-out would open concurrent connections against
    // a pool capped at max: 5.
    for (const { slug, kind, detail } of transitions(known, paths, noVideo)) {
      try {
        await db.insert(streamEvents).values({ cameraSlug: slug, kind, at, detail })

        // Only after the insert resolves. A failed write leaves the in-memory
        // state where it was, so the next tick retries with a fresh timestamp
        // rather than losing the transition silently - and a permanent failure
        // is a loud line every ten seconds, which beats quietly erasing
        // something the poller actually observed.
        known.set(slug, kind)
        console.log(`poller: ${slug} ${kind}`)

        // AFTER the insert resolves and after known.set, never before. A
        // subscriber told about a transition that was not persisted would put
        // the health page and stream_events into disagreement, and
        // stream_events is the audit trail - it wins.
        emit({ slug, kind, detail, at: at.getTime() })
      } catch (error) {
        console.error(`poller: could not record ${slug} ${kind} -`, error)
      }
    }

    // Detection only - NO automatic reconnect. One was built and removed the
    // same day (2026-12-03): replacing the main path of a Streaming/Channels
    // Bardi camera made it answer every new RTSP session with 404 and hang up,
    // for longer than ten minutes, turning a camera with no video into a camera
    // with nothing at all. The verdict is recorded and shown; the cure is a
    // person restarting the camera.
  } finally {
    polling = false
  }
}

// Module-level and long-lived, which is half the reason this API is its own
// process (docs/ARCHITECTURE.md#why-a-separate-api-server): in Next this would
// be a lifecycle hook plus a globalThis guard to survive HMR. Under
// `bun --watch` an edit restarts the whole process, and initialise() then
// re-reads the last kind from Postgres, so in-memory state comes back
// consistent - editing a file mid-outage cannot produce a duplicate `down`.
export function startPoller(): void {
  // No test-runner check here any more. This is called only from src/server.ts,
  // which nothing under test imports - smoke.test.ts imports ./index, which is
  // now the app and nothing else. That entrypoint split is what replaced the
  // `process.env.VITEST` branch this function used to open with.
  if (started) return
  started = true

  // Immediately, then on the interval: a camera already down at boot should be
  // recorded now rather than in ten seconds.
  void pollOnce()
  setInterval(() => void pollOnce(), POLL_INTERVAL_MS)
}
