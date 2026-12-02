import { describe, expect, it } from 'vitest'
import { assertKey, decryptSecret, encryptSecret, isEncrypted } from './secrets'

const keyOf = (byte: number, length = 32) =>
  btoa(String.fromCharCode(...new Uint8Array(length).fill(byte)))

const ENV = { CAMERA_ENCRYPTION_KEY: keyOf(1) }
const OTHER = { CAMERA_ENCRYPTION_KEY: keyOf(2) }
const URL = 'rtsp://admin:pa#ss@10.0.0.5:554/V_ENC_000'

describe('encryptSecret / decryptSecret', () => {
  it('round-trips a URL', async () => {
    const stored = await encryptSecret(URL, 'yard:main', ENV)

    expect(stored).toMatch(/^v1:[\w-]+:[\w-]+$/)
    expect(stored).not.toContain('pa#ss')
    expect(await decryptSecret(stored, 'yard:main', ENV)).toBe(URL)
  })

  it('uses a fresh IV each time', async () => {
    const a = await encryptSecret(URL, 'yard:main', ENV)
    const b = await encryptSecret(URL, 'yard:main', ENV)

    expect(a).not.toBe(b)
  })

  // The AAD binds a ciphertext to its row and column: a main URL copied into
  // another camera's row, or into the sub column, must not decrypt.
  it('fails to decrypt under a different AAD', async () => {
    const stored = await encryptSecret(URL, 'yard:main', ENV)

    await expect(decryptSecret(stored, 'yard:sub', ENV)).rejects.toThrow()
    await expect(decryptSecret(stored, 'cam2:main', ENV)).rejects.toThrow()
  })

  it('fails to decrypt under a different key', async () => {
    const stored = await encryptSecret(URL, 'yard:main', ENV)

    await expect(decryptSecret(stored, 'yard:main', OTHER)).rejects.toThrow()
  })

  it('refuses a value that is not v1 ciphertext', async () => {
    await expect(decryptSecret(URL, 'yard:main', ENV)).rejects.toThrow(/v1/)
  })
})

describe('assertKey', () => {
  it('accepts 32 bytes', async () => {
    await expect(assertKey(ENV)).resolves.toBeUndefined()
  })

  it('rejects a key that is not 32 bytes', async () => {
    await expect(assertKey({ CAMERA_ENCRYPTION_KEY: keyOf(1, 16) })).rejects.toThrow(
      /CAMERA_ENCRYPTION_KEY/,
    )
    await expect(assertKey({ CAMERA_ENCRYPTION_KEY: 'not base64!' })).rejects.toThrow(
      /CAMERA_ENCRYPTION_KEY/,
    )
  })

  it('rejects a missing key', async () => {
    await expect(assertKey({})).rejects.toThrow(/CAMERA_ENCRYPTION_KEY/)
  })
})

describe('isEncrypted', () => {
  it('recognises the v1 prefix only', () => {
    expect(isEncrypted('v1:a:b')).toBe(true)
    expect(isEncrypted('rtsp://x')).toBe(false)
    expect(isEncrypted('publisher')).toBe(false)
  })
})
