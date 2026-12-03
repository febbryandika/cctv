import { describe, expect, it } from 'vitest'
import { defaultDeleteAfter, durationSeconds, liveSource, recordingEnabled } from './settings'

describe('liveSource', () => {
  it('is the sub-stream unless LIVE_SOURCE is exactly main', () => {
    expect(liveSource({})).toBe('sub')
    expect(liveSource({ LIVE_SOURCE: 'sub' })).toBe('sub')
    expect(liveSource({ LIVE_SOURCE: 'Main' })).toBe('sub')
    expect(liveSource({ LIVE_SOURCE: 'main' })).toBe('main')
  })
})

describe('recordingEnabled', () => {
  it('is off when RECORDING_ENABLED is unset', () => {
    expect(recordingEnabled({})).toBe(false)
  })

  it('is off for false and on for true', () => {
    expect(recordingEnabled({ RECORDING_ENABLED: 'false' })).toBe(false)
    expect(recordingEnabled({ RECORDING_ENABLED: 'true' })).toBe(true)
  })

  // `yes`, `1` and an empty value all read as "on" to somebody. Refusing them
  // is cheaper than a laptop that fills its disk or a recorder that never
  // records because of a spelling.
  it('refuses anything else, naming the variable', () => {
    expect(() => recordingEnabled({ RECORDING_ENABLED: 'yes' })).toThrow(/RECORDING_ENABLED/)
    expect(() => recordingEnabled({ RECORDING_ENABLED: '' })).toThrow(/RECORDING_ENABLED/)
  })
})

describe('defaultDeleteAfter', () => {
  it('defaults to 168h', () => {
    expect(defaultDeleteAfter({})).toBe('168h')
  })

  it('reads RECORD_DELETE_AFTER', () => {
    expect(defaultDeleteAfter({ RECORD_DELETE_AFTER: '12h' })).toBe('12h')
  })

  it('refuses a duration MediaMTX would not parse', () => {
    expect(() => defaultDeleteAfter({ RECORD_DELETE_AFTER: '2d' })).toThrow(/RECORD_DELETE_AFTER/)
  })
})

describe('durationSeconds', () => {
  it('reads s, m and h', () => {
    expect(durationSeconds('90s')).toBe(90)
    expect(durationSeconds('10m')).toBe(600)
    expect(durationSeconds('168h')).toBe(604_800)
  })
})
