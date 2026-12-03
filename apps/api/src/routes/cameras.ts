import { zValidator } from '@hono/zod-validator'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { z } from 'zod'
import { DURATION, SLUG } from '../camera'
import { cameraConfigOf, listCameraSettings, loadCamera, toStored } from '../camera-store'
import { db } from '../db'
import { cameras } from '../db/schema'
import { listPaths, MediaMtxError, type MediaMtxPath } from '../mediamtx/client'
import { invalidateCameras, noVideoSlugs } from '../mediamtx/poller'
import { applyCamera, currentOptions, removeCamera } from '../mediamtx/sync'
import { requireSession, type SessionEnv } from '../middleware/session'
import { defaultDeleteAfter, liveSource, recordingEnabled } from '../settings'

export type CameraRow = { slug: string; name: string; enabled: boolean }

// Pure: rows plus paths in, response out. `paths === null` means the control
// API could not be asked at all — which is the case that has to keep working,
// and this signature is what makes it testable with no network and no mocking.
//
// `noVideo` is the poller's verdict (mediamtx/poller.ts): cameras whose main
// path is ready on audio alone. Passed in rather than read here, to keep this
// function pure.
export function joinStatus(
  rows: CameraRow[],
  paths: MediaMtxPath[] | null,
  noVideo: ReadonlySet<string> = new Set(),
) {
  const byName = new Map((paths ?? []).map((path) => [path.name, path]))

  return {
    // "this camera is down" and "we could not tell" are different facts, and
    // saying which is the entire point of this project
    // (docs/ARCHITECTURE.md#timeline-gaps-and-coverage, #observability). Both
    // still render offline.
    mediamtx: paths === null ? ('down' as const) : ('up' as const),

    // Disabled cameras are returned, not filtered. A camera that silently
    // vanishes from the list is exactly the kind of quiet lie the timeline
    // (docs/ARCHITECTURE.md#timeline-gaps-and-coverage) is about.
    cameras: rows.map((row) => {
      // The camera row's slug IS the MediaMTX path name, and it is the MAIN
      // recorded path. Not <slug>_sub: the sub-stream is sourceOnDemand, so it
      // is legitimately not-ready whenever nobody is watching, and reporting
      // that as "offline" would call a healthy camera down.
      const path = byName.get(row.slug)

      // `ready`, never `online`. MediaMTX reports online:true for an idle
      // on-demand path — yard_sub sits at online:true with a zero-value
      // onlineTime while nothing is connected — so `online` would report a
      // camera that has been down for hours as live. And ready on audio alone
      // is not online either.
      const online = (path?.ready ?? false) && !noVideo.has(row.slug)

      return {
        slug: row.slug,
        name: row.name,
        enabled: row.enabled,
        online,
        // Epoch ms UTC (docs/ARCHITECTURE.md#timeline-gaps-and-coverage).
        // Returned but not rendered yet: formatting it means camera-local time
        // and the web app has no camera timezone, so browser-local formatting
        // would plant a timezone bug in exactly the place that section warns
        // about.
        readyAt: online ? (path?.readyTime ?? null) : null,
      }
    }),
  }
}

// Input rules for the camera routes. The slug is checked against SLUG from
// camera.ts - narrower than routes/live.ts's URL-shape validator on purpose.
// A URL may not contain whitespace (RFC 3986): one that does is a paste that
// wrapped or picked up a trailing space, and it would connect to nothing.
const rtspUrl = z
  .string()
  .max(2048)
  .regex(/^rtsps?:\/\/\S+$/, 'must be an rtsp:// or rtsps:// URL with no spaces')
const cameraName = z.string().trim().min(1).max(100)
const retention = z.string().regex(DURATION, 'an integer and s, m or h, e.g. 168h').nullable()
const slug = z.string().max(64).regex(SLUG, 'lowercase letters and digits, starting with a letter')

const createBody = z.object({
  slug,
  name: cameraName,
  source: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('rtsp'), main: rtspUrl, sub: rtspUrl }),
    z.object({ kind: z.literal('publisher') }),
  ]),
  recordDeleteAfter: retention.optional(),
})

// Every field optional, and an omitted URL keeps what is stored: the browser is
// never sent a URL, so it cannot send one back unchanged.
const patchBody = z
  .object({
    name: cameraName.optional(),
    enabled: z.boolean().optional(),
    source: z
      .discriminatedUnion('kind', [
        z.object({ kind: z.literal('rtsp'), main: rtspUrl.optional(), sub: rtspUrl.optional() }),
        z.object({ kind: z.literal('publisher') }),
      ])
      .optional(),
    recordDeleteAfter: retention.optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), 'nothing to change')

const slugParam = z.object({ slug })

// Postgres unique_violation. Drizzle wraps driver errors, so the code may be on
// the error or on its cause.
const isUniqueViolation = (error: unknown): boolean =>
  error instanceof Error &&
  ((error as { code?: unknown }).code === '23505' ||
    (error.cause as { code?: unknown } | undefined)?.code === '23505')

/**
 * Runs a MediaMTX push inside a write's transaction.
 *
 * MediaMTX REFUSING the configuration rethrows, which rolls the write back: a
 * camera the recorder will not accept must not exist in the database either.
 * MediaMTX being UNREACHABLE keeps the write and answers synced:false - the
 * poller's reconcile pushes it once MediaMTX is back, and the operator is told.
 */
async function push(step: () => Promise<void>): Promise<boolean> {
  try {
    await step()
    return true
  } catch (error) {
    if (error instanceof MediaMtxError && error.status === undefined) {
      console.error('cameras: MediaMTX unreachable, saved without syncing -', error.message)
      return false
    }
    throw error
  }
}

const rejected = (error: unknown) =>
  error instanceof MediaMtxError && error.status !== undefined
    ? { error: 'mediamtx_rejected' as const, detail: error.detail ?? null }
    : null

export const camerasRoute = new Hono<SessionEnv>()
  .get('/', requireSession, async (c) => {
    // Columns named one by one, not select(): rtsp_main and rtsp_sub carry the
    // camera's credentials (docs/ARCHITECTURE.md#the-trust-boundary) - as
    // ciphertext now, but still not the browser's business.
    const rows = await db
      .select({ slug: cameras.slug, name: cameras.name, enabled: cameras.enabled })
      .from(cameras)
      .orderBy(cameras.name)

    // A MediaMTX that cannot be reached must not take the page down with it:
    // the camera reads offline and the operator is told why. One catch, and it
    // is the whole degradation story.
    const paths = await listPaths().catch((error: unknown) => {
      console.error('cameras: control API unreachable -', error)
      return null
    })

    // `recording` and `liveSource` ride on the one endpoint every screen already
    // polls, so the "Recording is off" banner and the Live page's description
    // of its stream cost no extra request.
    return c.json({
      ...joinStatus(rows, paths, noVideoSlugs()),
      recording: recordingEnabled(),
      liveSource: liveSource(),
    })
  })

  // The Settings list. URLs are decrypted only to be masked; the browser never
  // sees one whole.
  .get('/config', requireSession, async (c) =>
    c.json({
      recording: recordingEnabled(),
      recordDeleteAfter: defaultDeleteAfter(),
      cameras: await listCameraSettings(),
    }),
  )

  .post('/', requireSession, zValidator('json', createBody), async (c) => {
    const body = c.req.valid('json')
    const deleteAfter = body.recordDeleteAfter ?? null
    const stored = await toStored(body.slug, body.source)
    const config = cameraConfigOf(body.slug, body.name, body.source, deleteAfter)

    let synced = false
    try {
      await db.transaction(async (tx) => {
        await tx
          .insert(cameras)
          .values({ slug: body.slug, name: body.name, ...stored, recordDeleteAfter: deleteAfter })
        synced = await push(() => applyCamera(config, currentOptions()))
      })
    } catch (error) {
      if (isUniqueViolation(error)) return c.json({ error: 'slug_taken' as const }, 409)
      const refusal = rejected(error)
      if (refusal) return c.json(refusal, 422)
      throw error
    }

    invalidateCameras()
    return c.json({ slug: body.slug, synced }, 201)
  })

  .patch(
    '/:slug',
    requireSession,
    zValidator('param', slugParam),
    zValidator('json', patchBody),
    async (c) => {
      const { slug } = c.req.valid('param')
      const body = c.req.valid('json')

      const current = await loadCamera(slug)
      if (!current) return c.json({ error: 'unknown camera' as const }, 404)

      const set: Partial<typeof cameras.$inferInsert> = {}
      let { main, sub } = current.config

      if (body.source?.kind === 'publisher') {
        Object.assign(set, await toStored(slug, body.source))
        ;({ main, sub } = cameraConfigOf(slug, '', body.source, null))
      } else if (body.source?.kind === 'rtsp') {
        // An omitted URL keeps the stored one - unless the camera was a
        // publisher, whose stored URLs are not a camera's at all, or its URLs
        // no longer decrypt.
        const keep = current.kind === 'rtsp'
        const nextMain = body.source.main ?? (keep ? main : undefined)
        const nextSub = body.source.sub ?? (keep ? sub : undefined)
        if (nextMain === undefined || nextSub === undefined) {
          return c.json({ error: 'urls_required' as const }, 422)
        }
        main = nextMain
        sub = nextSub
        Object.assign(set, await toStored(slug, { kind: 'rtsp', main, sub }))
      }

      if (body.name !== undefined) set.name = body.name
      if (body.enabled !== undefined) set.enabled = body.enabled
      if (body.recordDeleteAfter !== undefined) set.recordDeleteAfter = body.recordDeleteAfter

      const config = {
        slug,
        name: body.name ?? current.config.name,
        main,
        sub,
        deleteAfter:
          body.recordDeleteAfter === undefined
            ? current.config.deleteAfter
            : body.recordDeleteAfter,
      }
      const enabled = body.enabled ?? current.enabled

      // What, if anything, MediaMTX has to be told. Replacing a path RESTARTS
      // it - a cut in the recording - so a change that is not part of the path
      // (the name is only a label) touches nothing. A disabled camera keeps its
      // row and its history, but MediaMTX stops pulling it. A camera whose URLs
      // no longer decrypt is never pushed until new ones arrive.
      const touchesPath =
        body.source !== undefined ||
        body.enabled !== undefined ||
        body.recordDeleteAfter !== undefined
      const pushable = current.kind !== 'unreadable' || body.source !== undefined
      const step = !touchesPath
        ? null
        : !enabled
          ? () => removeCamera(slug)
          : pushable
            ? () => applyCamera(config, currentOptions())
            : null

      let synced = true
      try {
        await db.transaction(async (tx) => {
          await tx.update(cameras).set(set).where(eq(cameras.slug, slug))
          if (step) synced = await push(step)
        })
      } catch (error) {
        const refusal = rejected(error)
        if (refusal) return c.json(refusal, 422)
        throw error
      }

      invalidateCameras()
      return c.json({ slug, synced }, 200)
    },
  )

  // Deletes the row, and with it - ON DELETE CASCADE - the camera's
  // stream_events and daily_coverage. The web app confirms that first and
  // offers Disable instead; this route trusts that it did.
  .delete('/:slug', requireSession, zValidator('param', slugParam), async (c) => {
    const { slug } = c.req.valid('param')
    if (!(await loadCamera(slug))) return c.json({ error: 'unknown camera' as const }, 404)

    let synced = false
    await db.transaction(async (tx) => {
      await tx.delete(cameras).where(eq(cameras.slug, slug))
      synced = await push(() => removeCamera(slug))
    })

    invalidateCameras()
    return c.json({ slug, synced }, 200)
  })
