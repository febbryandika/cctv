import { describe, expect, it } from 'vitest'
import type { CameraConfig } from '../camera'
import { desiredPaths } from './sync'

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
