// Server-wide settings that belong to the MACHINE, not to any camera: whether
// it records at all, and how long it keeps footage by default. Everything that
// describes a camera lives in Postgres and is edited from the web.
//
// process.env, not Bun.env: routes/cameras.ts reads these, and apps/web
// typechecks that file through the type-only AppType import with no @types/bun.

import { DURATION } from './camera'

type Env = Record<string, string | undefined>

/**
 * Whether the main path of every camera is recorded.
 *
 * Unset means OFF. A variable nobody set on a fresh laptop must not fill its
 * disk; the web app says "Recording is off" wherever footage would otherwise
 * be expected, so the default is loud rather than quiet. Only `true` and
 * `false` are accepted - `yes`, `1` and an empty value each read as "on" to
 * somebody, and a typo here costs either a disk or a day of footage.
 */
export function recordingEnabled(env: Env = process.env): boolean {
  const value = env.RECORDING_ENABLED
  if (value === undefined || value === 'false') return false
  if (value === 'true') return true
  throw new Error(`RECORDING_ENABLED=${value || '(empty)'} - expected true or false`)
}

/**
 * Which stream live view watches: the sub-stream unless LIVE_SOURCE is exactly
 * `main` (routes/live.ts explains the trade). The web app reads it from
 * GET /cameras so the Live page describes the stream it is actually showing.
 */
export function liveSource(env: Env = process.env): 'main' | 'sub' {
  return env.LIVE_SOURCE === 'main' ? 'main' : 'sub'
}

/**
 * The fleet-wide retention, applied to every camera that has no override.
 *
 * Deletion is by age only - MediaMTX has no size cap and nothing evicts under
 * disk pressure - so this times the number of cameras has to fit the disk.
 * Raise it from a measured bytesPerHour on /health, never from a datasheet.
 */
export function defaultDeleteAfter(env: Env = process.env): string {
  const value = env.RECORD_DELETE_AFTER ?? '168h'
  if (!DURATION.test(value)) {
    throw new Error(
      `RECORD_DELETE_AFTER=${value || '(empty)'} is not a MediaMTX duration - an integer and s, m or h, e.g. 168h`,
    )
  }
  return value
}

/** Seconds in a duration already checked against DURATION, e.g. `168h`. */
export function durationSeconds(value: string): number {
  const unit = value.at(-1)
  return Number.parseInt(value, 10) * (unit === 'h' ? 3600 : unit === 'm' ? 60 : 1)
}
