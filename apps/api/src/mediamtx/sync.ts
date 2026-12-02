import type { CameraConfig } from '../camera'
import { encryptLegacyRows, loadEnabledCameras } from '../camera-store'
import { defaultDeleteAfter, recordingEnabled } from '../settings'
import { addPath, deletePath, listConfigPaths, MediaMtxError, replacePath } from './client'

// Cameras live in Postgres and are edited from the web; MediaMTX learns about
// them through its control API (/v3/config/paths/*), never through a rendered
// file. mediamtx.yml is static and holds no secret: its pathDefaults carry
// everything that is the same for every camera (record format, segment length,
// record path), and these PathConfs carry only what differs per camera.
//
// MediaMTX keeps paths added this way in memory only, so they are gone after it
// restarts. reconcile() puts them back; the poller calls it when a camera's
// main path goes missing.

/** The PathConf fields this app sets. Everything else comes from pathDefaults. */
export type PathConf = {
  source: string
  sourceOnDemand: boolean
  record: boolean
  recordDeleteAfter?: string
}

export type SyncOptions = {
  /** RECORDING_ENABLED - see settings.ts. */
  recording: boolean
  /** RECORD_DELETE_AFTER, for cameras with no override. */
  deleteAfter: string
}

/**
 * Two paths per camera, named after its slug.
 *
 *   <slug>      main stream: pulled around the clock (sourceOnDemand: no) and
 *               recorded when the server records. Its `ready` is the camera's
 *               online status, which is why it is pulled even when recording
 *               is off.
 *   <slug>_sub  sub-stream: pulled only while a browser watches, never
 *               recorded - so watching can never disturb the recording.
 */
export function desiredPaths(cameras: CameraConfig[], opts: SyncOptions): Map<string, PathConf> {
  const paths = new Map<string, PathConf>()

  for (const camera of cameras) {
    paths.set(camera.slug, {
      source: camera.main,
      sourceOnDemand: false,
      record: opts.recording,
      recordDeleteAfter: camera.deleteAfter ?? opts.deleteAfter,
    })
    paths.set(`${camera.slug}_sub`, {
      source: camera.sub,
      sourceOnDemand: true,
      record: false,
    })
  }

  return paths
}

/** What the server's settings say right now. */
export const currentOptions = (): SyncOptions => ({
  recording: recordingEnabled(),
  deleteAfter: defaultDeleteAfter(),
})

// MediaMTX hands durations back in its own spelling - 168h as `7d`, 12h as
// `12h0m0s` - so a string comparison would call every camera changed and
// replace it. Replacing a path RESTARTS it, which is a cut in the recording, so
// durations are compared by value.
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000, ms: 1 }

function durationMs(value: unknown): number | null {
  if (typeof value !== 'string' || value === '') return null
  let total = 0
  let rest = value
  while (rest !== '') {
    const match = /^(\d+(?:\.\d+)?)(ms|d|h|m|s)/.exec(rest)
    if (!match) return null
    total += Number(match[1]) * UNIT_MS[match[2]!]!
    rest = rest.slice(match[0].length)
  }
  return total
}

// MediaMTX also never hands a credential back: a source with userinfo comes
// back as rtsp://<redacted>:<redacted>@host/... (internal/conf/redact.go -
// each non-empty part of the userinfo is replaced; a hash in the PATH is not).
// So the desired source is redacted the same way before comparing, or every
// camera with a password would be replaced - restarted - on every reconcile.
//
// The cost: reconcile cannot see a password change on its own. It does not need
// to - a password is changed through PATCH /cameras/:slug, which replaces the
// path outright - with one gap: a change saved while MediaMTX was unreachable
// but still RUNNING keeps the old password until the next MediaMTX restart.
const REDACTED = '<redacted>'

function redactLikeMediaMtx(url: string): string {
  const schemeEnd = url.indexOf('://')
  if (schemeEnd < 0) return url
  const start = schemeEnd + 3
  const authorityEnd = url.slice(start).search(/[/?#]/)
  const authority = authorityEnd < 0 ? url.slice(start) : url.slice(start, start + authorityEnd)
  const at = authority.lastIndexOf('@')
  if (at < 0) return url

  const userinfo = authority.slice(0, at)
  const colon = userinfo.indexOf(':')
  const user = colon < 0 ? userinfo : userinfo.slice(0, colon)
  const pass = colon < 0 ? null : userinfo.slice(colon + 1)
  const hide = (part: string) => (part === '' ? part : REDACTED)

  return (
    url.slice(0, start) +
    hide(user) +
    (pass === null ? '' : `:${hide(pass)}`) +
    url.slice(start + at)
  )
}

function differs(actual: Record<string, unknown>, desired: PathConf): boolean {
  return Object.entries(desired).some(([key, want]) => {
    const have = actual[key]
    if (key === 'recordDeleteAfter') return durationMs(have) !== durationMs(want)
    if (key === 'source' && typeof want === 'string') {
      return have !== want && have !== redactLikeMediaMtx(want)
    }
    return have !== want
  })
}

// Every config write goes through one queue. Each function below reads
// MediaMTX's state and then writes based on it, so two running at once - the
// boot sync and the poller's first tick, or a camera saved from the web while
// either runs - both see a path missing and both add it, and the loser gets
// `400 path already exists`. For a save from the web that 400 reads as
// "MediaMTX rejected this camera" and rolls the save back.
let queue: Promise<unknown> = Promise.resolve()

function exclusive<T>(step: () => Promise<T>): Promise<T> {
  const run = queue.then(step, step)
  queue = run.catch(() => {})
  return run
}

/** Configure one path, whether or not MediaMTX already has it. */
async function upsertPath(name: string, conf: PathConf): Promise<void> {
  try {
    await replacePath(name, conf)
  } catch (error) {
    if (!(error instanceof MediaMtxError && error.status === 404)) throw error
    await addPath(name, conf)
  }
}

/**
 * Push one camera's two paths. Throws MediaMtxError: with a status when
 * MediaMTX refused the configuration, without one when it could not be reached.
 */
export function applyCamera(camera: CameraConfig, opts: SyncOptions): Promise<void> {
  return exclusive(async () => {
    for (const [name, conf] of desiredPaths([camera], opts)) await upsertPath(name, conf)
  })
}

/** Remove one camera's two paths. Already gone counts as done. */
export function removeCamera(slug: string): Promise<void> {
  return exclusive(async () => {
    await deletePath(slug)
    await deletePath(`${slug}_sub`)
  })
}

/**
 * Make MediaMTX's paths match the enabled cameras in Postgres.
 *
 * mediamtx.yml configures no paths at all, so every configured path is one this
 * app pushed, and a path no enabled camera wants is deleted. Sequential, and
 * only for what differs: an unchanged path is never touched, because touching
 * it would restart it.
 */
export function reconcile(): Promise<void> {
  return exclusive(async () => {
    const want = desiredPaths(await loadEnabledCameras(), currentOptions())
    const have = await listConfigPaths()

    // Path names only in these lines, never a source: it is a credential.
    for (const [name, conf] of want) {
      const actual = have.get(name)
      if (actual === undefined) {
        await addPath(name, conf)
        console.log(`sync: added ${name}`)
      } else if (differs(actual, conf)) {
        await replacePath(name, conf)
        console.log(`sync: replaced ${name}`)
      }
    }

    for (const name of have.keys()) {
      if (!want.has(name)) {
        await deletePath(name)
        console.log(`sync: removed ${name}`)
      }
    }
  })
}

const BOOT_RETRY_MS = 30_000
const BOOT_ATTEMPTS = 10

/**
 * The boot sync, retried until it succeeds.
 *
 * `docker compose up -d` returns when the containers are CREATED, not when
 * MediaMTX is listening, and `bun dev` runs right after it - so the first
 * attempt failing is the normal case on a fresh start, not an edge one. The
 * same posture as backfillAtBoot in timeline/snapshot.ts. After that the poller
 * reconciles whenever a camera's path goes missing.
 */
async function syncAtBoot(attempt = 1): Promise<void> {
  try {
    // Rows an older seed copied out of .env hold plaintext URLs. Encrypted
    // here, before the first read, and inside the retry - Postgres losing the
    // same boot race must not leave them unreadable until the next restart.
    const legacy = await encryptLegacyRows()
    if (legacy > 0) console.log(`sync: encrypted the stream URLs of ${legacy} camera(s)`)

    await reconcile()
    console.log('sync: MediaMTX paths match the cameras in the database')
  } catch (error) {
    if (attempt >= BOOT_ATTEMPTS) {
      console.error(`sync: gave up after ${attempt} attempts, the poller will retry -`, error)
      return
    }
    console.warn(
      `sync: MediaMTX not ready (${error instanceof Error ? error.message : String(error)}), ` +
        `retrying in ${BOOT_RETRY_MS / 1000}s`,
    )
    setTimeout(() => void syncAtBoot(attempt + 1), BOOT_RETRY_MS)
  }
}

let started = false

/** Started from src/server.ts, never from src/index.ts. */
export function startSync(): void {
  if (started) return
  started = true
  void syncAtBoot()
}
