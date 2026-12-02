import type { CameraConfig } from '../camera'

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
