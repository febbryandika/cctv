import { eq } from 'drizzle-orm'
import { maskRtsp, type CameraConfig } from './camera'
import { db } from './db'
import { cameras } from './db/schema'
import { decryptSecret, encryptSecret, isEncrypted } from './secrets'

// The one place that turns camera rows into plaintext URLs and back. Postgres
// holds ciphertext (src/secrets.ts); plaintext exists only in memory, on its way
// to MediaMTX or to maskRtsp. Nothing here is ever returned to a browser
// unmasked.
//
// process.env and WebCrypto only: routes/cameras.ts imports this, and apps/web
// typechecks that through AppType.

/** How a camera is fed: pulled from an RTSP URL, or pushed into by a publisher. */
export type CameraSource = { kind: 'rtsp'; main: string; sub: string } | { kind: 'publisher' }

/**
 * How a stored camera reads back. `unreadable` is a row whose URLs no longer
 * decrypt - CAMERA_ENCRYPTION_KEY was lost or changed. It stays listed and
 * editable so the operator can type the URLs in again; it is never pushed.
 */
export type CameraKind = 'rtsp' | 'publisher' | 'unreadable'

/** One row of the Settings list. URLs are masked, and null unless `rtsp`. */
export type CameraSetting = {
  slug: string
  name: string
  enabled: boolean
  kind: CameraKind
  main: string | null
  sub: string | null
  recordDeleteAfter: string | null
}

const PUBLISHER = 'publisher'

const aad = (slug: string, column: 'main' | 'sub') => `${slug}:${column}`

/** Both URLs of a row, or null when they do not decrypt under the current key. */
async function readUrls(row: {
  slug: string
  rtspMain: string
  rtspSub: string
}): Promise<{ main: string; sub: string } | null> {
  try {
    return {
      main: await decryptSecret(row.rtspMain, aad(row.slug, 'main')),
      sub: await decryptSecret(row.rtspSub, aad(row.slug, 'sub')),
    }
  } catch {
    return null
  }
}

const kindOf = (urls: { main: string } | null): CameraKind =>
  urls === null ? 'unreadable' : urls.main === PUBLISHER ? 'publisher' : 'rtsp'

/**
 * The two URLs a source stands for.
 *
 * A publisher camera accepts a stream pushed into `<slug>` (the fakecam service
 * does this), and its sub-stream relays MediaMTX's own copy of that path - so
 * live view has a picture with no second publisher and no transcode.
 * `localhost` is MediaMTX itself, inside its container.
 */
function urlsOf(slug: string, source: CameraSource): { main: string; sub: string } {
  return source.kind === 'publisher'
    ? { main: PUBLISHER, sub: `rtsp://localhost:8554/${slug}` }
    : { main: source.main, sub: source.sub }
}

/** The plaintext config a source stands for - what MediaMTX is told. */
export function cameraConfigOf(
  slug: string,
  name: string,
  source: CameraSource,
  deleteAfter: string | null,
): CameraConfig {
  return { slug, name, ...urlsOf(slug, source), deleteAfter }
}

/** The two columns to write for a source. */
export async function toStored(
  slug: string,
  source: CameraSource,
): Promise<{ rtspMain: string; rtspSub: string }> {
  const { main, sub } = urlsOf(slug, source)
  return {
    rtspMain: await encryptSecret(main, aad(slug, 'main')),
    rtspSub: await encryptSecret(sub, aad(slug, 'sub')),
  }
}

/**
 * Every enabled camera, decrypted, ordered by name - what MediaMTX should be
 * pulling. A row that does not decrypt is left out, loudly: one lost key must
 * not stop every other camera from being pushed.
 */
export async function loadEnabledCameras(): Promise<CameraConfig[]> {
  const rows = await db
    .select({
      slug: cameras.slug,
      name: cameras.name,
      rtspMain: cameras.rtspMain,
      rtspSub: cameras.rtspSub,
      recordDeleteAfter: cameras.recordDeleteAfter,
    })
    .from(cameras)
    .where(eq(cameras.enabled, true))
    .orderBy(cameras.name)

  const configs: CameraConfig[] = []
  for (const row of rows) {
    const urls = await readUrls(row)
    if (urls === null) {
      console.error(
        `camera-store: ${row.slug}'s stream URLs do not decrypt with CAMERA_ENCRYPTION_KEY - ` +
          'it is not pushed to MediaMTX until they are entered again in Settings',
      )
      continue
    }
    configs.push({ slug: row.slug, name: row.name, ...urls, deleteAfter: row.recordDeleteAfter })
  }
  return configs
}

/**
 * One camera, decrypted, or null when there is no such slug. An unreadable row
 * comes back with empty URLs and kind `unreadable`, so it can still be edited
 * or deleted.
 */
export async function loadCamera(
  slug: string,
): Promise<{ config: CameraConfig; enabled: boolean; kind: CameraKind } | null> {
  const [row] = await db
    .select({
      slug: cameras.slug,
      name: cameras.name,
      enabled: cameras.enabled,
      rtspMain: cameras.rtspMain,
      rtspSub: cameras.rtspSub,
      recordDeleteAfter: cameras.recordDeleteAfter,
    })
    .from(cameras)
    .where(eq(cameras.slug, slug))
    .limit(1)
  if (!row) return null

  const urls = await readUrls(row)
  return {
    config: {
      slug: row.slug,
      name: row.name,
      main: urls?.main ?? '',
      sub: urls?.sub ?? '',
      deleteAfter: row.recordDeleteAfter,
    },
    enabled: row.enabled,
    kind: kindOf(urls),
  }
}

/** Every camera, enabled or not, for the Settings screen - masked. */
export async function listCameraSettings(): Promise<CameraSetting[]> {
  const rows = await db
    .select({
      slug: cameras.slug,
      name: cameras.name,
      enabled: cameras.enabled,
      rtspMain: cameras.rtspMain,
      rtspSub: cameras.rtspSub,
      recordDeleteAfter: cameras.recordDeleteAfter,
    })
    .from(cameras)
    .orderBy(cameras.name)

  return Promise.all(
    rows.map(async (row) => {
      const urls = await readUrls(row)
      const kind = kindOf(urls)
      return {
        slug: row.slug,
        name: row.name,
        enabled: row.enabled,
        kind,
        main: kind === 'rtsp' && urls ? maskRtsp(urls.main) : null,
        sub: kind === 'rtsp' && urls ? maskRtsp(urls.sub) : null,
        recordDeleteAfter: row.recordDeleteAfter,
      }
    }),
  )
}

/**
 * Encrypts rows written before URLs were encrypted - the plaintext an older
 * `db:seed` copied out of .env. Idempotent, and run at every boot before the
 * first sync, so a database carried over from the .env era needs no separate
 * step. Returns how many rows it changed.
 */
export async function encryptLegacyRows(): Promise<number> {
  const rows = await db
    .select({ slug: cameras.slug, rtspMain: cameras.rtspMain, rtspSub: cameras.rtspSub })
    .from(cameras)

  let changed = 0
  for (const row of rows) {
    if (isEncrypted(row.rtspMain) && isEncrypted(row.rtspSub)) continue

    await db
      .update(cameras)
      .set({
        rtspMain: isEncrypted(row.rtspMain)
          ? row.rtspMain
          : await encryptSecret(row.rtspMain, aad(row.slug, 'main')),
        rtspSub: isEncrypted(row.rtspSub)
          ? row.rtspSub
          : await encryptSecret(row.rtspSub, aad(row.slug, 'sub')),
      })
      .where(eq(cameras.slug, row.slug))
    changed++
  }
  return changed
}
