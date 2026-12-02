import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CameraConfig } from '../camera'
import { MediaMtxError } from './client'
import type * as Client from './client'
import { applyCamera, desiredPaths, reconcile, removeCamera, startSync } from './sync'

// The control API and the database are both mocked: reconcile's job is the
// diff, and that is what these tests pin. MediaMtxError stays real because
// applyCamera branches on its status.
const client = vi.hoisted(() => ({
  listConfigPaths: vi.fn(),
  addPath: vi.fn(),
  replacePath: vi.fn(),
  deletePath: vi.fn(),
}))
vi.mock('./client', async (importOriginal) => ({
  ...(await importOriginal<typeof Client>()),
  ...client,
}))

const { loadEnabledCameras, encryptLegacyRows } = vi.hoisted(() => ({
  loadEnabledCameras: vi.fn(),
  encryptLegacyRows: vi.fn(),
}))
vi.mock('../camera-store', () => ({ loadEnabledCameras, encryptLegacyRows }))

beforeEach(() => {
  for (const fn of Object.values(client)) fn.mockReset().mockResolvedValue(undefined)
  loadEnabledCameras.mockReset()
  encryptLegacyRows.mockReset().mockResolvedValue(0)
  delete process.env.RECORDING_ENABLED
  delete process.env.RECORD_DELETE_AFTER
})

const yard: CameraConfig = {
  slug: 'yard',
  name: 'Yard',
  main: 'rtsp://192.168.1.10:554/main',
  sub: 'rtsp://192.168.1.10:554/sub',
  deleteAfter: null,
}

const OFF = { recording: false, deleteAfter: '168h' }
const ON = { recording: true, deleteAfter: '168h' }

describe('desiredPaths', () => {
  it('two paths per camera', () => {
    expect([...desiredPaths([yard], OFF).keys()]).toEqual(['yard', 'yard_sub'])
  })

  it('main path records only when recording is on', () => {
    expect(desiredPaths([yard], ON).get('yard')?.record).toBe(true)
    expect(desiredPaths([yard], OFF).get('yard')?.record).toBe(false)
    expect(desiredPaths([yard], ON).get('yard_sub')?.record).toBe(false)
    expect(desiredPaths([yard], OFF).get('yard_sub')?.record).toBe(false)
  })

  // The main path's `ready` is the camera's online status, so it is pulled
  // whether or not anything records it.
  it('main is pulled always, sub on demand', () => {
    const paths = desiredPaths([yard], OFF)
    expect(paths.get('yard')?.sourceOnDemand).toBe(false)
    expect(paths.get('yard_sub')?.sourceOnDemand).toBe(true)
  })

  it('retention: camera override wins, else the default', () => {
    expect(
      desiredPaths([{ ...yard, deleteAfter: '336h' }], ON).get('yard')?.recordDeleteAfter,
    ).toBe('336h')
    expect(desiredPaths([yard], { ...ON, deleteAfter: '12h' }).get('yard')?.recordDeleteAfter).toBe(
      '12h',
    )
    expect(desiredPaths([yard], ON).get('yard_sub')).not.toHaveProperty('recordDeleteAfter')
  })

  // JSON to the control API, not YAML in a file: nothing to escape, and a `#` in
  // a password is just a character.
  it('sources pass through untouched', () => {
    const main = "rtsp://admin:pa#ss'w@10.0.0.5:554/x"
    const paths = desiredPaths([{ ...yard, main }], OFF)
    expect(paths.get('yard')?.source).toBe(main)
    expect(paths.get('yard_sub')?.source).toBe(yard.sub)
  })
})

const configured = (name: string, conf: Record<string, unknown>) =>
  [name, { name, recordFormat: 'fmp4', ...conf }] as const

describe('reconcile', () => {
  const cam2: CameraConfig = { ...yard, slug: 'cam2', name: 'Cam 2', main: 'rtsp://cam2/main' }

  it('adds, replaces and deletes', async () => {
    loadEnabledCameras.mockResolvedValue([yard, cam2])
    client.listConfigPaths.mockResolvedValue(
      new Map([
        // MediaMTX answers durations in its own spelling: 168h comes back as 7d.
        configured('yard', {
          source: yard.main,
          sourceOnDemand: false,
          record: false,
          recordDeleteAfter: '7d',
        }),
        configured('cam2', {
          source: 'rtsp://old/main',
          sourceOnDemand: false,
          record: false,
          recordDeleteAfter: '7d',
        }),
        configured('old', { source: 'publisher' }),
      ]),
    )

    await reconcile()

    expect(client.addPath.mock.calls.map(([name]) => name).sort()).toEqual(['cam2_sub', 'yard_sub'])
    expect(client.replacePath.mock.calls.map(([name]) => name)).toEqual(['cam2'])
    expect(client.deletePath.mock.calls.map(([name]) => name)).toEqual(['old'])
  })

  // Replacing a path restarts it, which cuts the recording. A path that only
  // LOOKS different because MediaMTX respelled a duration must be left alone.
  it('treats a respelled duration as unchanged', async () => {
    process.env.RECORD_DELETE_AFTER = '12h'
    loadEnabledCameras.mockResolvedValue([yard])
    client.listConfigPaths.mockResolvedValue(
      new Map([
        configured('yard', {
          source: yard.main,
          sourceOnDemand: false,
          record: false,
          recordDeleteAfter: '12h0m0s',
        }),
        configured('yard_sub', {
          source: yard.sub,
          sourceOnDemand: true,
          record: false,
          recordDeleteAfter: '7d',
        }),
      ]),
    )

    await reconcile()

    expect(client.addPath).not.toHaveBeenCalled()
    expect(client.replacePath).not.toHaveBeenCalled()
    expect(client.deletePath).not.toHaveBeenCalled()
  })

  it('replaces a path whose recording flag is stale', async () => {
    process.env.RECORDING_ENABLED = 'true'
    loadEnabledCameras.mockResolvedValue([yard])
    client.listConfigPaths.mockResolvedValue(
      new Map([
        configured('yard', {
          source: yard.main,
          sourceOnDemand: false,
          record: false,
          recordDeleteAfter: '7d',
        }),
        configured('yard_sub', { source: yard.sub, sourceOnDemand: true, record: false }),
      ]),
    )

    await reconcile()

    expect(client.replacePath).toHaveBeenCalledWith(
      'yard',
      expect.objectContaining({ record: true }),
    )
    expect(client.replacePath).toHaveBeenCalledTimes(1)
  })
})

describe('applyCamera', () => {
  it('replaces both paths', async () => {
    await applyCamera(yard, OFF)

    expect(client.replacePath.mock.calls.map(([name]) => name)).toEqual(['yard', 'yard_sub'])
    expect(client.addPath).not.toHaveBeenCalled()
  })

  it('falls back to add on 404', async () => {
    client.replacePath.mockRejectedValue(new MediaMtxError('not found', { status: 404 }))

    await applyCamera(yard, OFF)

    expect(client.addPath.mock.calls.map(([name]) => name)).toEqual(['yard', 'yard_sub'])
  })

  it('lets a rejection through', async () => {
    client.replacePath.mockRejectedValue(new MediaMtxError('bad', { status: 400 }))

    await expect(applyCamera(yard, OFF)).rejects.toMatchObject({ status: 400 })
  })
})

describe('removeCamera', () => {
  it('deletes both paths', async () => {
    await removeCamera('yard')

    expect(client.deletePath.mock.calls.map(([name]) => name)).toEqual(['yard', 'yard_sub'])
  })
})

describe('startSync', () => {
  // `docker compose up -d` returns before MediaMTX listens, and `bun dev` runs
  // right after it: the first attempt failing is the normal case.
  it('retries every 30s until reconcile succeeds', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    loadEnabledCameras.mockResolvedValue([])
    client.listConfigPaths
      .mockRejectedValueOnce(new MediaMtxError('unreachable'))
      .mockResolvedValue(new Map())

    startSync()
    await vi.advanceTimersByTimeAsync(0)
    expect(client.listConfigPaths).toHaveBeenCalledTimes(1)
    // Rows from the .env era are encrypted before the first sync reads them.
    expect(encryptLegacyRows.mock.invocationCallOrder[0]).toBeLessThan(
      loadEnabledCameras.mock.invocationCallOrder[0]!,
    )

    await vi.advanceTimersByTimeAsync(30_000)
    expect(client.listConfigPaths).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(60_000)
    expect(client.listConfigPaths).toHaveBeenCalledTimes(2)

    warn.mockRestore()
    vi.useRealTimers()
  })
})

describe('concurrent config writes', () => {
  // Found against a real MediaMTX: the boot sync and the poller's first tick
  // both saw the paths missing and both added them, and the loser got
  // `400 path already exists`. A camera saved from the web during that window
  // would have been rolled back as "rejected".
  it('two reconciles at once add each path once', async () => {
    const state = new Map<string, Record<string, unknown>>()
    loadEnabledCameras.mockResolvedValue([yard])
    client.listConfigPaths.mockImplementation(async () => new Map(state))
    client.addPath.mockImplementation(async (name: string, conf: Record<string, unknown>) => {
      await new Promise((resolve) => setTimeout(resolve, 1))
      if (state.has(name)) throw new MediaMtxError('exists', { status: 400 })
      state.set(name, { name, ...conf })
    })

    await Promise.all([reconcile(), reconcile()])

    expect(client.addPath.mock.calls.map(([name]) => name).sort()).toEqual(['yard', 'yard_sub'])
  })
})

describe('reconcile against redacted sources', () => {
  // Found against a real MediaMTX: /v3/config/paths/list answers a source with
  // userinfo as rtsp://<redacted>:<redacted>@host/... (internal/conf/redact.go).
  // Compared raw, every camera with a password "changed" on every reconcile and
  // was replaced - restarted - at each API boot.
  it('leaves a path alone when only MediaMTX redaction differs', async () => {
    const camera = {
      ...yard,
      main: 'rtsp://admin:s3cret@10.0.0.5:554/V_ENC_000',
      sub: 'rtsp://t0ken@10.0.0.5:554/V_ENC_001',
    }
    loadEnabledCameras.mockResolvedValue([camera])
    client.listConfigPaths.mockResolvedValue(
      new Map([
        configured('yard', {
          source: 'rtsp://<redacted>:<redacted>@10.0.0.5:554/V_ENC_000',
          sourceOnDemand: false,
          record: false,
          recordDeleteAfter: '7d',
        }),
        configured('yard_sub', {
          source: 'rtsp://<redacted>@10.0.0.5:554/V_ENC_001',
          sourceOnDemand: true,
          record: false,
        }),
      ]),
    )

    await reconcile()

    expect(client.replacePath).not.toHaveBeenCalled()
    expect(client.addPath).not.toHaveBeenCalled()
  })

  it('still replaces a path whose host changed', async () => {
    loadEnabledCameras.mockResolvedValue([
      { ...yard, main: 'rtsp://admin:s3cret@10.0.0.9:554/V_ENC_000' },
    ])
    client.listConfigPaths.mockResolvedValue(
      new Map([
        configured('yard', {
          source: 'rtsp://<redacted>:<redacted>@10.0.0.5:554/V_ENC_000',
          sourceOnDemand: false,
          record: false,
          recordDeleteAfter: '7d',
        }),
        configured('yard_sub', { source: yard.sub, sourceOnDemand: true, record: false }),
      ]),
    )

    await reconcile()

    expect(client.replacePath.mock.calls.map(([name]) => name)).toEqual(['yard'])
  })
})
