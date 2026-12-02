import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { encryptSecret, isEncrypted } from './secrets'

// ./db is mocked because importing it for real opens a postgres pool. secrets.ts
// is NOT mocked: what these tests guard is that ciphertext and plaintext land
// where they should, and a stubbed cipher would prove nothing about that.
const { select, update, rows, updates } = vi.hoisted(() => {
  const rows: { value: Record<string, unknown>[] } = { value: [] }
  const updates: { set: Record<string, unknown> }[] = []

  // Every stage is thenable, so one stub answers .from(), .from().where() and
  // .from().where().orderBy() alike.
  const thenable = () =>
    Object.assign(Promise.resolve(rows.value), {
      where: () => thenable(),
      orderBy: () => thenable(),
    })
  const select = vi.fn(() => ({ from: () => thenable() }))
  const update = vi.fn(() => ({
    set: (set: Record<string, unknown>) => ({
      where: () => {
        updates.push({ set })
        return Promise.resolve([])
      },
    }),
  }))
  return { select, update, rows, updates }
})
vi.mock('./db', () => ({ db: { select, update } }))

const { encryptLegacyRows, listCameraSettings, loadEnabledCameras, toStored } =
  await import('./camera-store')

const REAL = 'rtsp://admin:s3cret@10.0.0.5:554/V_ENC_000'

beforeAll(() => {
  process.env.CAMERA_ENCRYPTION_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(7)))
})

beforeEach(() => {
  rows.value = []
  updates.length = 0
  update.mockClear()
})

describe('toStored', () => {
  it('encrypts both URLs of an RTSP camera', async () => {
    const stored = await toStored('gudang', { kind: 'rtsp', main: REAL, sub: REAL })

    expect(isEncrypted(stored.rtspMain)).toBe(true)
    expect(isEncrypted(stored.rtspSub)).toBe(true)
    expect(JSON.stringify(stored)).not.toContain('s3cret')
  })
})

describe('loadEnabledCameras', () => {
  it('decrypts a publisher camera to its relay sub-stream', async () => {
    rows.value = [
      {
        slug: 'yard',
        name: 'Yard',
        ...(await toStored('yard', { kind: 'publisher' })),
        recordDeleteAfter: null,
      },
    ]

    expect(await loadEnabledCameras()).toEqual([
      {
        slug: 'yard',
        name: 'Yard',
        main: 'publisher',
        sub: 'rtsp://localhost:8554/yard',
        deleteAfter: null,
      },
    ])
  })
})

describe('listCameraSettings', () => {
  it('masks credentials', async () => {
    rows.value = [
      {
        slug: 'gudang',
        name: 'Gudang',
        enabled: true,
        ...(await toStored('gudang', { kind: 'rtsp', main: REAL, sub: REAL })),
        recordDeleteAfter: '336h',
      },
    ]

    const [camera] = await listCameraSettings()

    expect(camera).toEqual({
      slug: 'gudang',
      name: 'Gudang',
      enabled: true,
      kind: 'rtsp',
      main: 'rtsp://admin:••••••@10.0.0.5:554/V_ENC_000',
      sub: 'rtsp://admin:••••••@10.0.0.5:554/V_ENC_000',
      recordDeleteAfter: '336h',
    })
  })

  it('publisher rows report kind publisher and null URLs', async () => {
    rows.value = [
      {
        slug: 'yard',
        name: 'Yard',
        enabled: false,
        ...(await toStored('yard', { kind: 'publisher' })),
        recordDeleteAfter: null,
      },
    ]

    expect((await listCameraSettings())[0]).toMatchObject({
      kind: 'publisher',
      main: null,
      sub: null,
    })
  })
})

describe('encryptLegacyRows', () => {
  // The seven fakes an older seed wrote, plus one row already migrated.
  it('encrypts only rows without the v1: prefix', async () => {
    rows.value = [
      { slug: 'cam2', rtspMain: 'publisher', rtspSub: 'rtsp://localhost:8554/cam2' },
      {
        slug: 'yard',
        rtspMain: await encryptSecret('publisher', 'yard:main'),
        rtspSub: await encryptSecret('rtsp://localhost:8554/yard', 'yard:sub'),
      },
    ]

    expect(await encryptLegacyRows()).toBe(1)
    expect(updates).toHaveLength(1)
    expect(isEncrypted(updates[0]!.set.rtspMain as string)).toBe(true)
    expect(isEncrypted(updates[0]!.set.rtspSub as string)).toBe(true)
  })
})
