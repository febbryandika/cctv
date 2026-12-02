import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { csrf } from 'hono/csrf'
import { auth, WEB_ORIGINS } from './auth'
import { camerasRoute } from './routes/cameras'
import { healthRoute } from './routes/health'
import { liveRoute } from './routes/live'
import { recordingsRoute } from './routes/recordings'

// Chained so the type carries every route
// (docs/ARCHITECTURE.md#the-api-surface). .route() must stay INSIDE the chain:
// assigning to a local and calling .route() on the next line drops the route
// from AppType silently, with no compile error here and an inscrutable one in
// apps/web.
//
// CORS covers every path, not just /api/auth/*: the web app is a separate
// origin, so it will call the media routes cross-origin too. credentials:true
// is what lets the httpOnly session cookie ride along
// (docs/ARCHITECTURE.md#the-trust-boundary).
//
// exposeHeaders is load-bearing for WHEP and fails the same way the Location
// bug (docs/ARCHITECTURE.md#the-whep-proxy) does. A cross-origin response only
// surfaces the six CORS-safelisted headers to script; Location and ETag are not
// among them, so without this the player reads null for the very header the
// proxy exists to rewrite and the handshake dies with nothing obviously wrong
// on either side.
//
// csrf() refuses a state-changing request whose content type a plain HTML form
// could send (form-encoded, multipart, text/plain - or none) unless its Origin
// is one of the web app's. JSON writes are already preflighted by CORS; this
// covers the shapes CORS does not, now that /cameras can change what the
// recorder pulls.
const app = new Hono()
  .use('*', cors({ origin: WEB_ORIGINS, credentials: true, exposeHeaders: ['Location', 'ETag'] }))
  .use('*', csrf({ origin: WEB_ORIGINS }))
  .get('/', (c) => c.json({ ok: true }))
  .all('/api/auth/*', (c) => auth.handler(c.req.raw))
  .route('/cameras', camerasRoute)
  .route('/live', liveRoute)
  .route('/recordings', recordingsRoute)
  .route('/health', healthRoute)

// The web app imports this type-only to build a typed client via hc<AppType>.
// Nothing crosses this boundary at runtime.
export type AppType = typeof app

// The app and nothing else. Every long-lived job - the poller, the nightly
// snapshot - starts in src/server.ts, which is the entrypoint `bun dev` runs.
// The split is what lets this module be imported by the test suite without
// dialling MediaMTX, opening a postgres socket and holding an interval past
// teardown; it replaced a `process.env.VITEST` check in production code.
export { app }
