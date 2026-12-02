'use client'

import { CircleOffIcon } from 'lucide-react'
import { useCameras } from '@/lib/queries'

/**
 * Says so when the server is not recording.
 *
 * Without it a day with recording switched off draws as one long gap, which
 * reads as every camera failing - the opposite of the truth, and exactly the
 * kind of quiet lie this app exists to avoid. Nothing renders until the API has
 * answered, so it never flashes on a server that does record.
 */
export function RecordingOffBanner() {
  const { data } = useCameras()
  if (data?.recording !== false) return null

  return (
    <div
      role="status"
      className="bg-muted/60 text-secondary-foreground flex items-start gap-3 rounded-lg border px-4 py-3 text-sm"
    >
      <CircleOffIcon aria-hidden className="text-muted-foreground mt-0.5 size-4 shrink-0" />
      <p>
        <span className="text-foreground font-medium">Recording is off on this server.</span>{' '}
        <code className="font-mono text-xs">RECORDING_ENABLED</code> is not <code>true</code> in the
        API&apos;s .env, so nothing new is written to disk. Footage already on disk can still be
        played.
      </p>
    </div>
  )
}
