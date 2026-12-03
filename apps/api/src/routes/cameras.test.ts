import { Hono } from 'hono'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as CameraStore from '../camera-store'
import type * as MediaMtxClient from '../mediamtx/client'
import { MediaMtxError } from '../mediamtx/client'
import { isEncrypted } from '../secrets'
import { camerasRoute, joinStatus } from './cameras'

// Mocks, one reason each:
//   ../auth             requireSession imports it, and importing it for real
//                       pulls in ../db, which opens a postgres pool at module
//                       load. Same module id as middleware/session.ts's import,
//                       so this one mock covers both importers.
//   ../db               the same pool, reached directly by the handler. Writes
//                       go through db.transaction, whose callback gets `tx`;
//                       a callback that throws rejects, which is the rollback.
//   ../mediamtx/client  no test may depend on a running MediaMTX. The real
//                       MediaMtxError is kept: the routes branch on it.
//   ../mediamtx/sync    pushing to MediaMTX is sync.test.ts's subject; here it
//                       is only whether and when the route asks.
//   ../mediamtx/poller  importing it for real would import the real db.
//   ../camera-store     only its reads are stubbed. toStored and
//                       cameraConfigOf stay real, so "the row holds ciphertext"
//                       is asserted against the real cipher.
// vi.hoisted because vi.mock is hoisted above the consts it closes over.
const { getSession } = vi.hoisted(() => ({ getSession: vi.fn() }))
vi.mock('../auth', () => ({ auth: { api: { getSession } } }))

const { select, from, orderBy, transaction, tx, writes } = vi.hoisted(() => {
  const orderBy = vi.fn()
  const from = vi.fn(() => ({ orderBy }))
  const select = vi.fn(() => ({ from }))

  const writes: { insert: unknown[]; update: unknown[]; delete: number } = {
    insert: [],
    update: [],
    delete: 0,
  }
  const insertError: { next: unknown } = { next: null }
  const tx = {
    insertError,
    insert: vi.fn(() => ({
      values: vi.fn(async (values: unknown) => {
        if (insertError.next) {
          const error = insertError.next
          insertError.next = null
          throw error
        }
        writes.insert.push(values)
      }),
    })),
    update: vi.fn(() => ({
      set: (set: unknown) => ({
        where: async () => {
          writes.update.push(set)
        },
      }),
    })),
    delete: vi.fn(() => ({
      where: async () => {
        writes.delete++
      },
    })),
  }
  const transaction = vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx))
  return { select, from, orderBy, transaction, tx, writes }
})
vi.mock('../db', () => ({ db: { select, transaction } }))

const { listPaths } = vi.hoisted(() => ({ listPaths: vi.fn() }))
vi.mock('../mediamtx/client', async (importOriginal) => ({
  ...(await importOriginal<typeof MediaMtxClient>()),
  listPaths,
}))

const sync = vi.hoisted(() => ({
  applyCamera: vi.fn(),
  removeCamera: vi.fn(),
  currentOptions: vi.fn(() => ({ recording: false, deleteAfter: '168h' })),
}))
vi.mock('../mediamtx/sync', () => sync)

const { invalidateCameras, noVideoSlugs } = vi.hoisted(() => ({
  invalidateCameras: vi.fn(),
  noVideoSlugs: vi.fn(),
}))
vi.mock('../mediamtx/poller', () => ({ invalidateCameras, noVideoSlugs }))

const store = vi.hoisted(() => ({ listCameraSettings: vi.fn(), loadCamera: vi.fn() }))
vi.mock('../camera-store', async (importOriginal) => ({
  ...(await importOriginal<typeof CameraStore>()),
  ...store,
}))

beforeAll(() => {
  process.env.CAMERA_ENCRYPTION_KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)))
})

const ROWS = [{ slug: 'yard', name: 'Yard', enabled: true }]
const READY = {
  name: 'yard',
  ready: true,
  readyTime: 1787663581029,
  tracks: ['H264'],
  source: null,
}
const IDLE = { name: 'yard_sub', ready: false, readyTime: null, tracks: [], source: null }

const SESSION = {
  user: { id: 'u1', email: 'operator@ronda.local', name: 'Operator' },
  session: { id: 's1', userId: 'u1', token: 'tok' },
}
const signedIn = { headers: { cookie: 'better-auth.session_token=abc' } }

const app = new Hono().route('/cameras', camerasRoute)

beforeEach(() => {
  getSession.mockReset()
  select.mockClear()
  from.mockClear()
  orderBy.mockReset().mockResolvedValue(ROWS)
  listPaths.mockReset().mockResolvedValue([READY, IDLE])
  noVideoSlugs.mockReset().mockReturnValue(new Set())
  transaction.mockClear()
  tx.insert.mockClear()
  tx.update.mockClear()
  tx.delete.mockClear()
  writes.insert.length = 0
  writes.update.length = 0
  writes.delete = 0
  sync.applyCamera.mockReset().mockResolvedValue(undefined)
  sync.removeCamera.mockReset().mockResolvedValue(undefined)
  invalidateCameras.mockClear()
  store.listCameraSettings.mockReset()
  store.loadCamera.mockReset()
  delete process.env.RECORDING_ENABLED
})

describe('GET /cameras', () => {
  it('rejects an unauthenticated request', async () => {
    getSession.mockResolvedValue(null)

    const res = await app.request('/cameras')

    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'unauthorized' })
  })

  it('touches neither the database nor MediaMTX when unauthenticated', async () => {
    getSession.mockResolvedValue(null)

    await app.request('/cameras')

    expect(select).not.toHaveBeenCalled()
    expect(listPaths).not.toHaveBeenCalled()
  })

  it('answers a signed-in request with the camera and its status', async () => {
    getSession.mockResolvedValue(SESSION)

    const res = await app.request('/cameras', signedIn)

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      mediamtx: 'up',
      recording: false,
      liveSource: 'sub',
      cameras: [
        { slug: 'yard', name: 'Yard', enabled: true, online: true, readyAt: 1787663581029 },
      ],
    })
  })

  // docs/ARCHITECTURE.md#the-trust-boundary: the RTSP path IS
  // md5(ONVIF_PASSWORD), so a leaked stream URL leaks a password hash. Asserted
  // on the serialized body, which is what would actually cross the wire.
  it('never sends an RTSP URL to the browser', async () => {
    getSession.mockResolvedValue(SESSION)

    const body = await (await app.request('/cameras', signedIn)).text()

    expect(body).not.toMatch(/rtsp/i)
  })

  it('still answers when MediaMTX is unreachable', async () => {
    getSession.mockResolvedValue(SESSION)
    listPaths.mockRejectedValue(new Error('mediamtx: unreachable'))

    const res = await app.request('/cameras', signedIn)

    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ mediamtx: 'down' })
  })
})

describe('joinStatus', () => {
  it('reports a path as online only when ready', () => {
    // yard_sub is online:true with a zero-value onlineTime while idle. The
    // control API's `online` is not the signal; `ready` is.
    const result = joinStatus([{ slug: 'yard_sub', name: 'Yard sub', enabled: true }], [IDLE])

    expect(result.cameras[0]?.online).toBe(false)
    expect(result.cameras[0]?.readyAt).toBeNull()
  })

  it('reports every camera offline when the control API could not be asked', () => {
    // The MediaMTX-down case, with no network and no mocking: null in, offline
    // out, and the caller is told which kind of offline this is.
    expect(joinStatus(ROWS, null)).toEqual({
      mediamtx: 'down',
      cameras: [{ slug: 'yard', name: 'Yard', enabled: true, online: false, readyAt: null }],
    })
  })

  it('reports a camera with no MediaMTX path at all as offline', () => {
    expect(joinStatus(ROWS, []).cameras[0]?.online).toBe(false)
  })

  it('keeps a disabled camera in the list rather than hiding it', () => {
    const result = joinStatus([{ slug: 'yard', name: 'Yard', enabled: false }], [READY])

    expect(result.cameras).toHaveLength(1)
    expect(result.cameras[0]?.enabled).toBe(false)
  })

  // Audio keeps the path ready while the firmware has stopped the video
  // (mediamtx/poller.ts). That is not a camera that works.
  it('reports a ready camera with no video as offline', () => {
    expect(joinStatus(ROWS, [READY], new Set(['yard'])).cameras[0]?.online).toBe(false)
  })
})

describe('GET /cameras and the no-video verdict', () => {
  it('reports the camera offline while the poller says it has no video', async () => {
    getSession.mockResolvedValue(SESSION)
    noVideoSlugs.mockReturnValue(new Set(['yard']))

    const body = (await (await app.request('/cameras', signedIn)).json()) as {
      cameras: { slug: string; online: boolean }[]
    }

    expect(body.cameras[0]).toMatchObject({ slug: 'yard', online: false })
  })
})

const REAL = 'rtsp://admin:s3cret@10.0.0.5:554/V_ENC_000'
const json = (method: string, body: unknown) => ({
  method,
  headers: { ...signedIn.headers, 'content-type': 'application/json' },
  body: JSON.stringify(body),
})
const create = (body: unknown) => app.request('/cameras', json('POST', body))
const GUDANG = {
  slug: 'gudang',
  name: 'Gudang',
  source: { kind: 'rtsp', main: REAL, sub: REAL },
}
const STORED = {
  config: { slug: 'gudang', name: 'Gudang', main: REAL, sub: REAL, deleteAfter: null },
  enabled: true,
  kind: 'rtsp' as const,
}

describe('recording flag', () => {
  it('GET /cameras includes recording', async () => {
    getSession.mockResolvedValue(SESSION)
    process.env.RECORDING_ENABLED = 'true'

    expect(await (await app.request('/cameras', signedIn)).json()).toMatchObject({
      recording: true,
    })
  })

  it('GET /cameras includes which stream live view watches', async () => {
    getSession.mockResolvedValue(SESSION)
    const original = process.env.LIVE_SOURCE
    try {
      process.env.LIVE_SOURCE = 'main'
      expect(await (await app.request('/cameras', signedIn)).json()).toMatchObject({
        liveSource: 'main',
      })
      delete process.env.LIVE_SOURCE
      expect(await (await app.request('/cameras', signedIn)).json()).toMatchObject({
        liveSource: 'sub',
      })
    } finally {
      if (original === undefined) delete process.env.LIVE_SOURCE
      else process.env.LIVE_SOURCE = original
    }
  })
})

describe('GET /cameras/config', () => {
  it('never returns a raw URL', async () => {
    getSession.mockResolvedValue(SESSION)
    store.listCameraSettings.mockResolvedValue([
      {
        slug: 'gudang',
        name: 'Gudang',
        enabled: true,
        kind: 'rtsp',
        main: 'rtsp://admin:••••••@10.0.0.5:554/V_ENC_000',
        sub: 'rtsp://admin:••••••@10.0.0.5:554/V_ENC_000',
        recordDeleteAfter: null,
      },
    ])

    const res = await app.request('/cameras/config', signedIn)
    const body = await res.text()

    expect(res.status).toBe(200)
    expect(body).not.toContain('s3cret')
    expect(JSON.parse(body)).toMatchObject({ recording: false, recordDeleteAfter: '168h' })
  })
})

describe('POST /cameras', () => {
  beforeEach(() => getSession.mockResolvedValue(SESSION))

  it('rejects a bad slug', async () => {
    expect((await create({ ...GUDANG, slug: 'Front-Gate' })).status).toBe(400)
    expect((await create({ ...GUDANG, slug: 'front_gate' })).status).toBe(400)
  })

  it('rejects a URL that is not rtsp', async () => {
    const res = await create({ ...GUDANG, source: { kind: 'rtsp', main: 'http://x', sub: REAL } })

    expect(res.status).toBe(400)
  })

  it('stores ciphertext and pushes the camera', async () => {
    const res = await create(GUDANG)

    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ slug: 'gudang', synced: true })
    const row = writes.insert[0] as { rtspMain: string; rtspSub: string }
    expect(isEncrypted(row.rtspMain)).toBe(true)
    expect(isEncrypted(row.rtspSub)).toBe(true)
    expect(JSON.stringify(row)).not.toContain('s3cret')
    expect(sync.applyCamera).toHaveBeenCalledWith(STORED.config, {
      recording: false,
      deleteAfter: '168h',
    })
    expect(invalidateCameras).toHaveBeenCalledOnce()
  })

  it('accepts a publisher with no URLs', async () => {
    const res = await create({ slug: 'yard', name: 'Yard', source: { kind: 'publisher' } })

    expect(res.status).toBe(201)
    expect(sync.applyCamera.mock.calls[0]?.[0]).toMatchObject({
      main: 'publisher',
      sub: 'rtsp://localhost:8554/yard',
    })
  })

  it('answers 409 for a taken slug', async () => {
    tx.insertError.next = Object.assign(new Error('duplicate key'), { code: '23505' })

    const res = await create(GUDANG)

    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'slug_taken' })
    expect(sync.applyCamera).not.toHaveBeenCalled()
  })

  it('rolls back and answers 422 when MediaMTX rejects the path', async () => {
    sync.applyCamera.mockRejectedValue(
      new MediaMtxError('rejected', { status: 400, detail: 'invalid source' }),
    )

    const res = await create(GUDANG)

    expect(res.status).toBe(422)
    expect(await res.json()).toEqual({ error: 'mediamtx_rejected', detail: 'invalid source' })
    await expect(transaction.mock.results[0]?.value).rejects.toBeInstanceOf(MediaMtxError)
    expect(invalidateCameras).not.toHaveBeenCalled()
  })

  it('saves and reports synced:false when MediaMTX is unreachable', async () => {
    sync.applyCamera.mockRejectedValue(new MediaMtxError('unreachable'))

    const res = await create(GUDANG)

    expect(res.status).toBe(201)
    expect(await res.json()).toEqual({ slug: 'gudang', synced: false })
    expect(writes.insert).toHaveLength(1)
  })
})

describe('PATCH /cameras/:slug', () => {
  const patch = (body: unknown, slug = 'gudang') =>
    app.request(`/cameras/${slug}`, json('PATCH', body))

  beforeEach(() => {
    getSession.mockResolvedValue(SESSION)
    store.loadCamera.mockResolvedValue(STORED)
  })

  it('answers 404 for an unknown camera', async () => {
    store.loadCamera.mockResolvedValue(null)

    expect((await patch({ name: 'X' }, 'nope')).status).toBe(404)
  })

  it('rejects an empty body', async () => {
    expect((await patch({})).status).toBe(400)
  })

  it('PATCH without source keeps the stored URLs', async () => {
    const res = await patch({ name: 'Gudang Belakang' })

    expect(res.status).toBe(200)
    expect(writes.update[0]).toEqual({ name: 'Gudang Belakang' })
  })

  it('a partial rtsp source keeps the URL it omits', async () => {
    const res = await patch({ source: { kind: 'rtsp', sub: 'rtsp://10.0.0.5:554/sub' } })

    expect(res.status).toBe(200)
    expect(sync.applyCamera.mock.calls[0]?.[0]).toMatchObject({
      main: REAL,
      sub: 'rtsp://10.0.0.5:554/sub',
    })
    const set = writes.update[0] as { rtspMain: string; rtspSub: string }
    expect(isEncrypted(set.rtspMain) && isEncrypted(set.rtspSub)).toBe(true)
  })

  it('switching from publisher to rtsp needs both URLs', async () => {
    store.loadCamera.mockResolvedValue({
      ...STORED,
      kind: 'publisher',
      config: { ...STORED.config, main: 'publisher', sub: 'rtsp://localhost:8554/gudang' },
    })

    const res = await patch({ source: { kind: 'rtsp', main: REAL } })

    expect(res.status).toBe(422)
    expect(await res.json()).toEqual({ error: 'urls_required' })
    expect(transaction).not.toHaveBeenCalled()
  })

  it('PATCH enabled:false removes the paths', async () => {
    const res = await patch({ enabled: false })

    expect(res.status).toBe(200)
    expect(sync.removeCamera).toHaveBeenCalledWith('gudang')
    expect(sync.applyCamera).not.toHaveBeenCalled()
    expect(invalidateCameras).toHaveBeenCalledOnce()
  })
})

describe('DELETE /cameras/:slug', () => {
  beforeEach(() => getSession.mockResolvedValue(SESSION))

  it('removes the row and the paths', async () => {
    store.loadCamera.mockResolvedValue(STORED)

    const res = await app.request('/cameras/gudang', { method: 'DELETE', ...signedIn })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ slug: 'gudang', synced: true })
    expect(writes.delete).toBe(1)
    expect(sync.removeCamera).toHaveBeenCalledWith('gudang')
    expect(invalidateCameras).toHaveBeenCalledOnce()
  })

  it('answers 404 for an unknown camera', async () => {
    store.loadCamera.mockResolvedValue(null)

    expect((await app.request('/cameras/nope', { method: 'DELETE', ...signedIn })).status).toBe(404)
  })
})

describe('signed out', () => {
  it('every write route answers 401', async () => {
    getSession.mockResolvedValue(null)

    expect((await create(GUDANG)).status).toBe(401)
    expect((await app.request('/cameras/gudang', json('PATCH', { name: 'x' }))).status).toBe(401)
    expect((await app.request('/cameras/gudang', { method: 'DELETE' })).status).toBe(401)
    expect((await app.request('/cameras/config')).status).toBe(401)
    expect(transaction).not.toHaveBeenCalled()
  })
})

describe('review fixes', () => {
  beforeEach(() => {
    getSession.mockResolvedValue(SESSION)
    store.loadCamera.mockResolvedValue(STORED)
  })

  // Replacing a path restarts it - a cut in the recording - and a label is not
  // part of the path at all.
  it('PATCH name only does not touch MediaMTX', async () => {
    const res = await app.request('/cameras/gudang', json('PATCH', { name: 'Gudang Belakang' }))

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ slug: 'gudang', synced: true })
    expect(sync.applyCamera).not.toHaveBeenCalled()
    expect(sync.removeCamera).not.toHaveBeenCalled()
  })

  it('PATCH retention still pushes', async () => {
    await app.request('/cameras/gudang', json('PATCH', { recordDeleteAfter: '336h' }))

    expect(sync.applyCamera).toHaveBeenCalledWith(
      { ...STORED.config, deleteAfter: '336h' },
      expect.anything(),
    )
  })

  // A row whose URLs no longer decrypt (the key was lost or changed) must stay
  // editable, so the operator can type the URLs in again.
  it('an unreadable camera takes new URLs', async () => {
    store.loadCamera.mockResolvedValue({
      ...STORED,
      kind: 'unreadable',
      config: { ...STORED.config, main: '', sub: '' },
    })

    const partial = await app.request(
      '/cameras/gudang',
      json('PATCH', { source: { kind: 'rtsp', main: REAL } }),
    )
    expect(partial.status).toBe(422)

    const full = await app.request(
      '/cameras/gudang',
      json('PATCH', { source: { kind: 'rtsp', main: REAL, sub: REAL } }),
    )
    expect(full.status).toBe(200)
    expect(sync.applyCamera.mock.calls.at(-1)?.[0]).toMatchObject({ main: REAL, sub: REAL })
  })

  it('an unreadable camera is never pushed without new URLs', async () => {
    store.loadCamera.mockResolvedValue({
      ...STORED,
      kind: 'unreadable',
      config: { ...STORED.config, main: '', sub: '' },
    })

    const res = await app.request('/cameras/gudang', json('PATCH', { name: 'Gudang 2' }))

    expect(res.status).toBe(200)
    expect(sync.applyCamera).not.toHaveBeenCalled()
  })
})
