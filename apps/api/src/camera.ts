// The cameras: where each one is, and how to print one without leaking it.
//
// Stream URLs are configured explicitly rather than derived from an IP and a
// password. The project used to build them from one hardcoded shape —
// rtsp://<ip>:5543/<md5(ONVIF_PASSWORD)>/live/channelN — which is what the
// reference camera's vendor documentation described and what the first camera
// tested against actually used. A second camera of the same family did not:
// it serves rtsp://<user>:<pass>@<ip>:554/V_ENC_000, on the standard port,
// with credentials in userinfo and no hash anywhere.
//
// One template cannot cover both, and guessing wrong fails in the worst
// possible way — a config that renders cleanly and silently never connects.
// The operator pastes what their camera actually reports into the web app's
// Settings screen instead. Every ONVIF camera will tell you, via GetStreamUri on
// its device service; the form and the README spell out how to ask.
//
// process.env, not Bun.env: apps/web typechecks this directory through the
// type-only AppType import (docs/ARCHITECTURE.md#the-api-surface) and has no
// @types/bun, so a Bun global here fails the web CI job pointing at a file in
// this app.

export type CameraConfig = {
  /** MediaMTX path name, recordings/ directory, and `cameras.slug`. */
  slug: string
  /** The operator's label. Never used as an identifier. */
  name: string
  /** Recorded continuously. */
  main: string
  /** Live view only, so watching can never disturb the recording. */
  sub: string
  /**
   * Per-camera retention, or null for RECORD_DELETE_AFTER.
   *
   * One fleet-wide value applies to every camera, including one that already
   * has an archive on disk. This is what lets a test feed run at 12h against a
   * laptop disk while a real camera keeps its week, without the short value
   * reaping footage that took a week to accumulate.
   */
  deleteAfter: string | null
}

/** MediaMTX durations — an integer and a unit. Notably no `d`. */
export const DURATION = /^\d+[smh]$/

/**
 * A camera slug, checked when a camera is created from the web.
 *
 * Deliberately narrower than the route validators, because a slug has to
 * survive several namings and this is the only place that can enforce them
 * all at once:
 *
 *   - it is a MediaMTX path name, and every camera also owns `<slug>_sub`, so a
 *     slug with no `_` can never collide with another camera's sub path;
 *   - it is a directory under recordings/, and renaming it later means moving
 *     footage and rewriting stream_events and daily_coverage by hand, because
 *     both foreign keys are ON DELETE CASCADE rather than ON UPDATE.
 */
export const SLUG = /^[a-z][a-z0-9]*$/

/**
 * An RTSP URL with its secret removed, safe to print or log.
 *
 * A stream URL is a credential (docs/ARCHITECTURE.md#the-trust-boundary), and
 * it can carry one in either of two places: as a password in userinfo, or as
 * md5(password) in the path. Both are redacted. The username, host, port and
 * path survive, because those are exactly what somebody debugging a camera
 * needs to read back.
 */
export const maskRtsp = (url: string): string =>
  url
    .replace(/(:\/\/[^/:@]*:)[^@/]*@/, '$1••••••@')
    .replace(/(:\/\/)[^/:@]*@/, '$1••••••@')
    .replace(/[0-9a-f]{32}/gi, '•'.repeat(8))
