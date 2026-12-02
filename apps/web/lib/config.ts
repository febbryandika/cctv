// A read-only mirror of mediamtx.yml's pathDefaults, for the Settings screen.
//
// This is a SECOND reader of that file and it drifts if the file changes —
// there is no endpoint that reports MediaMTX's configuration, and adding one to
// serve a display-only screen would put a second parser of the media config in
// a second process for no operational gain. Anything here that stops matching
// mediamtx.yml is a bug in this file, not in the recorder. Retention and
// whether the server records come from the API instead (GET /cameras/config):
// they live in the API's .env, not in that file.

export const SEGMENT_DURATION = '10 minutes'
export const RECORD_FORMAT = 'fMP4, 1s parts'

// The last run committed to README.md, reproduced verbatim. It is a record, not
// a reading: both scripts need a real camera and real elapsed time, so neither
// runs in CI and neither can be triggered from here
// (docs/ARCHITECTURE.md#measurement).
export const LAST_MEASURE_RUN = '28 Aug 2026'
export const LAST_MEASURE_OUTPUT = `measure: coverage (yard)
  coverage          65.35%
  gaps              5 over 2s

  from                 duration   cause
  27/08/2026, 18:19:08 37m 21s    unknown
  28/08/2026, 02:08:17 7h 7m      unknown
  28/08/2026, 11:18:24 3m 11s     camera_down
  28/08/2026, 11:59:07 30m 3s     unknown
  28/08/2026, 13:56:05 1m 7s      camera_down

measure: storage (yard)
  written           2.95 GB in 24h (123 MB/hour)
  projected         2.95 GB/day, 55.14 GB free = 18.7 days
  reported          15h 41m from MediaMTX /list
  on disk           15h 45m implied by size at 52.0 kB/s
  discrepancy       -4m 14s (-0.45%)

measure: time to first frame (median of 5, yard)
  whep post         25 ms
  first frame       795 ms`
