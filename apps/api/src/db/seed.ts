// Creates the single operator account (docs/ARCHITECTURE.md#the-trust-boundary).
//
//   cd apps/api && bun run db:seed
//   cd apps/api && bun run db:seed -- --demo-camera
//
// Cameras are NOT seeded: they are added from the web app's Settings screen,
// which stores their URLs encrypted. --demo-camera is the one exception, for CI
// and for trying the app with no camera: it adds `yard` as a Publisher camera,
// which the opt-in fakecam service feeds (`docker compose --profile fake up -d`).
//
// Idempotent: re-running against a seeded database changes nothing.

import { auth } from '../auth'
import { toStored } from '../camera-store'
import { assertKey } from '../secrets'
import { db, sql } from './index'
import { cameras } from './schema'

const email = Bun.env.SEED_OPERATOR_EMAIL ?? 'operator@ronda.local'
const password = Bun.env.SEED_OPERATOR_PASSWORD ?? 'ronda-operator'
const demoCamera = process.argv.includes('--demo-camera')

// Checked before anything is written, so a missing key is not discovered after
// the operator account already exists.
if (demoCamera) {
  try {
    await assertKey()
  } catch (error) {
    console.error(`seed: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}

// Sign-up is disabled, so auth.api.signUpEmail would refuse. This is the exact
// path Better Auth's own sign-up route takes once it is past that check.
//
// The credential account is checked separately from the user: the password
// lives on the account row, so a run that created the user and then failed
// would otherwise look "already seeded" forever and never be repairable.
const ctx = await auth.$context
const found = await ctx.internalAdapter.findUserByEmail(email)

const linkCredential = async (userId: string) =>
  ctx.internalAdapter.linkAccount({
    userId,
    providerId: 'credential',
    accountId: userId,
    password: await ctx.password.hash(password),
  })

if (!found) {
  const user = await ctx.internalAdapter.createUser(
    { email, name: 'Operator', emailVerified: true },
    { method: 'email-password' },
  )
  await linkCredential(user.id)
  console.log('seed: operator account created')
} else if (!(await ctx.internalAdapter.findCredentialAccount(found.user.id))) {
  await linkCredential(found.user.id)
  console.log('seed: operator password set — the account row was missing')
} else {
  console.log(`seed: operator account already exists — ${email}`)
}

// Insert-or-skip, never update: once `yard` exists it is the operator's, edited
// from Settings, and re-seeding must not point it back at the fixture.
if (demoCamera) {
  const [created] = await db
    .insert(cameras)
    .values({ slug: 'yard', name: 'Yard', ...(await toStored('yard', { kind: 'publisher' })) })
    .onConflictDoNothing({ target: cameras.slug })
    .returning({ slug: cameras.slug })

  console.log(
    created
      ? "seed: demo camera 'yard' created (source: Publisher) — feed it with `docker compose --profile fake up -d`"
      : "seed: demo camera 'yard' already exists — left as it is",
  )
}

await sql.end()

console.log('')
console.log('  operator  ' + email)
console.log('  password  ' + password)
