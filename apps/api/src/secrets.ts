// Camera stream URLs at rest.
//
// A stream URL is a credential - a password in userinfo or md5(password) in the
// path (docs/ARCHITECTURE.md#the-trust-boundary) - and the database may be a
// hosted Neon branch, so rtsp_main and rtsp_sub hold AES-256-GCM ciphertext:
//
//     v1:<base64url iv>:<base64url ciphertext and tag>
//
// The key is CAMERA_ENCRYPTION_KEY, deliberately NOT derived from
// BETTER_AUTH_SECRET: rotating the auth secret to sign everybody out must not
// silently turn every camera URL into noise. Losing this key means re-entering
// the URLs from the web; the cameras' history survives, because the slug does.
//
// The additional data is `<slug>:<main|sub>`, which binds each ciphertext to its
// row and column. A value copied into another camera's row, or from main into
// sub, fails to decrypt instead of quietly pointing one camera at another.
//
// WebCrypto, atob and btoa only - never Bun.* or node:crypto. routes/cameras.ts
// reaches this module, and apps/web typechecks that through AppType.

type Env = Record<string, string | undefined>

const PREFIX = 'v1:'
const IV_BYTES = 12
const KEY_BYTES = 32

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')

const fromBase64Url = (text: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (char) =>
    char.charCodeAt(0),
  )

// One import per distinct key string. A test passes its own env, and a process
// only ever sees one key, so this never grows past a handful.
const keys = new Map<string, Promise<CryptoKey>>()

function importKey(env: Env): Promise<CryptoKey> {
  const encoded = env.CAMERA_ENCRYPTION_KEY
  if (!encoded) {
    return Promise.reject(
      new Error('CAMERA_ENCRYPTION_KEY is not set - generate one with `openssl rand -base64 32`'),
    )
  }

  let key = keys.get(encoded)
  if (!key) {
    key = (async () => {
      let raw: Uint8Array<ArrayBuffer>
      try {
        raw = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0))
      } catch {
        throw new Error('CAMERA_ENCRYPTION_KEY is not valid base64')
      }
      if (raw.length !== KEY_BYTES) {
        throw new Error(
          `CAMERA_ENCRYPTION_KEY must decode to ${KEY_BYTES} bytes, got ${raw.length} - ` +
            'generate one with `openssl rand -base64 32`',
        )
      }
      return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
    })()
    // A rejected import is not cached, so a corrected env is not stuck behind
    // the first failure.
    key.catch(() => keys.delete(encoded))
    keys.set(encoded, key)
  }
  return key
}

/** Throws, naming the variable, if CAMERA_ENCRYPTION_KEY is missing or the wrong size. */
export async function assertKey(env: Env = process.env): Promise<void> {
  await importKey(env)
}

export const isEncrypted = (value: string): boolean => value.startsWith(PREFIX)

export async function encryptSecret(
  plain: string,
  aad: string,
  env: Env = process.env,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(aad) },
    await importKey(env),
    encoder.encode(plain),
  )
  return `${PREFIX}${toBase64Url(iv)}:${toBase64Url(new Uint8Array(sealed))}`
}

export async function decryptSecret(
  stored: string,
  aad: string,
  env: Env = process.env,
): Promise<string> {
  const [, iv, sealed] = stored.split(':')
  if (!isEncrypted(stored) || iv === undefined || sealed === undefined) {
    throw new Error('not v1 ciphertext')
  }

  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64Url(iv), additionalData: encoder.encode(aad) },
    await importKey(env),
    fromBase64Url(sealed),
  )
  return decoder.decode(plain)
}
