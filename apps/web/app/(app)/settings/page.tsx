import { CameraSettings, RecordingRows } from '@/components/camera-settings'
import { Mono, Row, Section } from '@/components/settings-section'
import { SignOutButton } from '@/components/sign-out-button'
import { CAMERA_TZ } from '@/lib/camera-time'
import { LOW_HEADROOM_DAYS } from '@/lib/format'
import {
  LAST_MEASURE_OUTPUT,
  LAST_MEASURE_RUN,
  RECORD_FORMAT,
  SEGMENT_DURATION,
} from '@/lib/config'

// A server component that renders two client islands: the camera list, which
// writes, and the recording rows, which read the server's settings from the
// API. Everything else here is a constant or a piece of prose explaining a
// decision.
//
// Deliberately NOT here: a recording switch, a retention field, and "run
// doctor" / "run measure". Recording and the default retention are properties
// of the machine, set in the API's .env (RECORDING_ENABLED, RECORD_DELETE_AFTER)
// and read at start. doctor and measure need a real camera and real elapsed
// time, which is why they are CLI scripts that stay out of CI
// (docs/ARCHITECTURE.md#measurement). A control that pretends otherwise is the
// same class of lie as a timeline that hides its gaps.
export default function SettingsPage() {
  return (
    <div className="grid max-w-[1560px] gap-4 px-7 pt-5 pb-8 lg:grid-cols-2">
      <div className="flex flex-col gap-4">
        <CameraSettings />

        <Section
          title="Streams"
          blurb="Two paths per camera. Watching reads the sub-stream, so a viewer can never disturb the recording."
        >
          <Row
            label="Main stream · <slug>"
            detail="sourceOnDemand: no — pulled around the clock, so the camera's status is always current. Recorded when recording is on."
            value={<Mono>record: per server</Mono>}
          />
          <Row
            label="Sub stream · <slug>_sub"
            detail="sourceOnDemand: yes — pulled only while a browser is connected, and never recorded."
            value={<Mono>on demand</Mono>}
          />
          <Row
            label="Camera timezone"
            detail="Every wall-clock string in the app is rendered in this zone, once, at the boundary."
            value={<Mono>{CAMERA_TZ}</Mono>}
          />
        </Section>

        <Section
          title="Recording & disk policy"
          blurb="Segments are ten minutes rather than the one-hour default: MediaMTX's reported durations can disagree with what is on disk, and a shorter segment bounds that error to ten minutes."
        >
          <RecordingRows />
          <Row label="Segment duration" detail="recordSegmentDuration" value={SEGMENT_DURATION} />
          <Row
            label="Record format"
            detail="recordFormat / recordPartDuration"
            value={RECORD_FORMAT}
          />
          <Row
            label="Low-headroom warning"
            detail="Health warns below this many projected days. Projected from bytes actually written, never from the retention setting."
            value={`${LOW_HEADROOM_DAYS} days`}
          />
        </Section>
      </div>

      <div className="flex flex-col gap-4">
        <Section
          title="Diagnostics"
          blurb={
            <>
              <Mono>bun run doctor</Mono> and <Mono>bun run measure</Mono> need a real camera and
              real elapsed time, so they stay manual and out of CI — and cannot be triggered from
              here. The block below is the last run committed to the README, not a live reading.
            </>
          }
        >
          <div className="px-4 py-3.5">
            <p className="text-muted-foreground text-[11px] font-semibold tracking-[0.07em] uppercase">
              Recorded run — {LAST_MEASURE_RUN}
            </p>
            <pre className="bg-muted text-secondary-foreground mt-2.5 overflow-x-auto rounded-md p-3.5 font-mono text-[11.5px] leading-relaxed">
              {LAST_MEASURE_OUTPUT}
            </pre>
            <p className="text-muted-foreground mt-2.5 text-[12.5px] leading-relaxed">
              65.35% is a bad number and it is the real one — a development laptop that slept.
              Publishing a figure from a cherry-picked window would defeat the only purpose the
              figure has.
            </p>
          </div>
        </Section>

        <Section
          title="Operator account"
          blurb="Sign-up is disabled. There is one operator account and the seed script is the only thing that can create it."
        >
          <div className="flex items-center gap-3 px-4 py-3.5">
            <span
              aria-hidden
              className="bg-muted text-secondary-foreground flex size-9 shrink-0 items-center justify-center rounded-full text-xs font-bold"
            >
              OP
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-medium">Signed in</div>
              <div className="text-muted-foreground text-[11.5px]">
                Session cookie, this browser only.
              </div>
            </div>
            <SignOutButton />
          </div>
        </Section>
      </div>
    </div>
  )
}
