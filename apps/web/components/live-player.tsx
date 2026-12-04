'use client'

import { ExpandIcon, FilmIcon, RotateCwIcon, TriangleAlertIcon, WifiOffIcon } from 'lucide-react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useCallback, useEffect, useRef, useState } from 'react'
import { API_URL } from '@/lib/api'
import { formatClockSeconds } from '@/lib/camera-time'
import { isTypingTarget } from '@/lib/keys'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'

type Status = 'connecting' | 'live' | 'offline' | 'error'

// A cap, not a deadline. There is no STUN or TURN here —
// docs/ARCHITECTURE.md#what-this-deliberately-does-not-do cuts remote access
// entirely, so the only candidates are host candidates and gathering finishes
// in milliseconds. Whatever has been gathered by then is what gets sent.
const ICE_GATHER_TIMEOUT_MS = 1_000

// Fast enough to look live, slow enough that getStats() is not itself a cost.
const STATS_INTERVAL_MS = 2_000

/**
 * Whether this browser can receive H.265 over WebRTC at all.
 *
 * Asked of the browser rather than assumed: HEVC over WebRTC is gated on a
 * hardware decoder, so the answer differs between two machines running the same
 * Chrome build. If it is false and the handshake failed, the codec is the
 * overwhelmingly likely reason — MediaMTX has nothing to offer a receiver that
 * advertises no H.265, so it rejects the offer and the API forwards a 502.
 */
function canReceiveHevc(): boolean {
  const codecs = RTCRtpReceiver.getCapabilities?.('video')?.codecs
  return codecs?.some((codec) => /h265|hevc/i.test(codec.mimeType)) ?? false
}

// How long a connected stream may show nothing before that counts as a failure
// rather than as buffering. Generous: a first keyframe on a 15fps camera can be
// a second or two out, and crying wolf here would be worse than the silence.
const FIRST_FRAME_GRACE_MS = 6_000

// A tile that HAS decoded frames and then decodes none for this long is frozen,
// not buffering. Measured on 2026-12-03: the reference cameras' H.265 main
// streams lose RTP packets on the way in, and Chrome's H.265 WebRTC decoder
// does not recover from a single damaged frame - the picture stays frozen under
// a LIVE badge until a new session is opened, however many keyframes follow.
// The cameras send a keyframe every ~3s, so 4s without a frame is past one.
const FREEZE_MS = 4_000
const FREEZE_CHECK_MS = 1_000

// A frozen tile reconnects itself, but not in a loop. A second freeze within
// this long of the last automatic reconnect stops and asks the operator, so a
// stream that cannot hold is shown as that rather than as endless flicker.
const AUTO_RECONNECT_MIN_INTERVAL_MS = 20_000

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs: number) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()

  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      pc.removeEventListener('icegatheringstatechange', onChange)
      resolve()
    }
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish()
    }

    const timer = setTimeout(finish, timeoutMs)
    pc.addEventListener('icegatheringstatechange', onChange)
  })
}

/**
 * How far behind live the picture is, in milliseconds, or null if the browser
 * will not say.
 *
 * jitterBufferDelay/jitterBufferEmittedCount is the mean time a frame spent
 * waiting in the receiver's buffer. It is NOT end-to-end latency — it cannot
 * see the camera's own encode delay or the LAN hop, and there is no RTCP sender
 * report here to derive one from. It is labelled "buffer" in the UI for exactly
 * that reason: an honest partial number, not a total dressed up as one.
 */
async function readBufferMs(pc: RTCPeerConnection): Promise<number | null> {
  const report = await pc.getStats()
  let result: number | null = null

  report.forEach((entry) => {
    const stat = entry as RTCInboundRtpStreamStats & {
      jitterBufferDelay?: number
      jitterBufferEmittedCount?: number
    }

    if (stat.type !== 'inbound-rtp' || stat.kind !== 'video') return
    if (!stat.jitterBufferDelay || !stat.jitterBufferEmittedCount) return

    result = Math.round((stat.jitterBufferDelay / stat.jitterBufferEmittedCount) * 1000)
  })

  return result
}

// WHEP against the proxy, never against MediaMTX
// (docs/ARCHITECTURE.md#the-whep-proxy, #the-trust-boundary): the media server
// is loopback-bound and unauthenticated, so the only URL this component may
// ever hold is one on the API.
//
// `slug` is the camera, not the MediaMTX path — the API resolves it to the
// sub-stream itself, so live view cannot be pointed at the recorded path
// (docs/ARCHITECTURE.md#the-media-pipeline).
//
// The offer is sent complete rather than trickled. The WHEP flow describes
// trickle, and the proxy implements PATCH for it, but with host candidates only
// there is nothing to trickle: gathering beats the round-trip, so waiting for
// it costs nothing and removes both the SDP-fragment builder and the ETag
// exchange.
export function LivePlayer({
  slug,
  name,
  focused = true,
  onToggleFocus,
  onTimeToFirstFrame,
}: {
  slug: string
  name: string
  /**
   * Whether this tile is the one the operator is looking at.
   *
   * It drives chrome density, the clock, and who owns the `f` key — never the
   * connection. The connection effect below depends on `[slug]` and nothing
   * else, so no focus change can tear down a WHEP session. That is a guarantee
   * by construction rather than by care, and it is the reason focusing a camera
   * is instant and returning to the grid does not re-handshake seven streams.
   *
   * Defaults to true so a lone player behaves exactly as it did before there
   * was a grid.
   */
  focused?: boolean
  onToggleFocus?: () => void
  onTimeToFirstFrame?: (ms: number) => void
}) {
  const router = useRouter()
  const videoRef = useRef<HTMLVideoElement>(null)
  const shellRef = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<Status>('connecting')
  const [bufferMs, setBufferMs] = useState<number | null>(null)
  // Read off the element rather than from config. Which MediaMTX path the API
  // resolved to is a server-side decision (LIVE_SOURCE), and duplicating it
  // here would be a label that can disagree with the picture. videoWidth is
  // the picture.
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  const [undecodable, setUndecodable] = useState(false)
  const [hevcLikely, setHevcLikely] = useState(false)
  // Bumped by Reconnect. It is the connection effect's second dependency, so a
  // click tears down THIS tile's WHEP session and opens a fresh one - nothing
  // else on the page reconnects, and nothing reaches the camera or MediaMTX's
  // configuration. Restarting a camera's path is what took three Bardi cameras
  // dark on 2026-12-03; a new browser session is all this button may do.
  const [attempt, setAttempt] = useState(0)
  // The picture froze again too soon after an automatic reconnect, so this tile
  // stopped retrying on its own and asks the operator instead.
  const [frozen, setFrozen] = useState(false)
  const lastAutoReconnectRef = useRef(-Infinity)

  // Stable (setters only), so the freeze effect below can call it without
  // re-subscribing on every render.
  const reconnect = useCallback(() => {
    setStatus('connecting')
    setUndecodable(false)
    setHevcLikely(false)
    setFrozen(false)
    setBufferMs(null)
    setSize(null)
    setAttempt((current) => current + 1)
  }, [])

  // Frozen: decoded frames, then stopped decoding while the connection still
  // reads live. Watched through the element's own frame counter, the only
  // honest signal - the connection state, the bitrate and the LIVE badge all
  // stay healthy while the picture is stuck. The fix is the same one the ↻
  // button applies, a new WHEP session for this tile only; never anything that
  // reaches the camera or MediaMTX.
  useEffect(() => {
    if (status !== 'live') return

    const video = videoRef.current
    if (!video) return

    // Per session: the counter is the element's, so it carries over from the
    // last session, and a session that never decoded anything belongs to the
    // undecodable check above, not to this one.
    const baseline = video.getVideoPlaybackQuality().totalVideoFrames
    let lastFrames = baseline
    let lastChange = performance.now()

    const timer = setInterval(() => {
      const frames = video.getVideoPlaybackQuality().totalVideoFrames
      const now = performance.now()

      // A hidden tab stops painting frames on purpose. That is not a freeze,
      // and reconnecting every tile of a background tab would be a storm.
      if (document.visibilityState !== 'visible' || frames !== lastFrames) {
        lastFrames = frames
        lastChange = now
        return
      }
      if (frames === baseline || now - lastChange < FREEZE_MS) return

      clearInterval(timer)
      if (now - lastAutoReconnectRef.current < AUTO_RECONNECT_MIN_INTERVAL_MS) {
        setFrozen(true)
        return
      }
      lastAutoReconnectRef.current = now
      console.info(`live: ${slug} picture froze for ${FREEZE_MS / 1000}s - reconnecting`)
      reconnect()
    }, FREEZE_CHECK_MS)

    return () => clearInterval(timer)
  }, [status, attempt, slug, reconnect])

  // The frame's own clock. Same zone and same formatter as the header's — a
  // burnt-in timestamp is what makes a screenshot of this frame evidence rather
  // than a picture (docs/ARCHITECTURE.md#timeline-gaps-and-coverage).
  // Only the focused tile draws a clock, so only the focused tile pays for one.
  const now = useNow(focused ? 1_000 : null)

  // Held in a ref so the connection effect can report through it without taking
  // it as a dependency — that effect must run exactly once per slug, and a
  // caller passing an inline arrow would otherwise tear down and re-establish
  // the WHEP session on every render. Assigned in an effect, not during render.
  const reportRef = useRef(onTimeToFirstFrame)
  useEffect(() => {
    reportRef.current = onTimeToFirstFrame
  }, [onTimeToFirstFrame])

  // Connected but decoding nothing. A browser with no hardware HEVC decoder
  // completes the WHEP handshake, reports the connection as live, and produces
  // either no track at all or a track whose videoWidth stays 0 — so neither the
  // connection state nor an `error` event will ever tell the operator. Only the
  // absence of pixels does, and only after giving the first frame time to
  // arrive.
  useEffect(() => {
    // No reset branch: setting state synchronously in an effect body is a
    // cascading render, and it is unnecessary here because the banner is
    // rendered behind `live &&`. A stale `true` is invisible until the stream
    // is live again, at which point this effect re-runs and re-decides.
    if (status !== 'live') return

    const timer = setTimeout(() => {
      setUndecodable((videoRef.current?.videoWidth ?? 0) === 0)
      // Which of the two causes it is. A browser that can receive H.265 and
      // still decodes nothing is being sent no video at all - some Bardi
      // firmware keeps sending audio after its video stops.
      setHevcLikely(!canReceiveHevc())
    }, FIRST_FRAME_GRACE_MS)

    return () => clearTimeout(timer)
  }, [status, size?.w])

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen()
      return
    }
    void shellRef.current?.requestFullscreen().catch(() => {})
  }, [])

  // The listener is on `document`, so every mounted player would otherwise
  // answer the same keypress: seven tiles meant seven competing
  // requestFullscreen() calls on one key. Only the focused tile registers it.
  //
  // In grid mode that means nothing owns `f`, which is the honest answer -
  // there is no unambiguous target - and each tile's own Fullscreen button
  // still works. Safe to depend on `focused` here because this is a separate
  // effect from the connection one.
  useEffect(() => {
    if (!focused) return

    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (isTypingTarget(event.target)) return
      if (event.key !== 'f' && event.key !== 'F') return

      event.preventDefault()
      toggleFullscreen()
    }

    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [focused, toggleFullscreen])

  useEffect(() => {
    let cancelled = false
    let sessionUrl: string | null = null
    const abort = new AbortController()
    const pc = new RTCPeerConnection()

    const teardown = () => {
      abort.abort()
      // Closing the peer connection drops ICE at once, which is what MediaMTX
      // actually notices; the DELETE is bookkeeping on top of that.
      pc.close()

      if (sessionUrl === null) return
      const url = sessionUrl
      sessionUrl = null
      // keepalive so it outlives the navigation that triggered it. Best effort
      // by nature: a cross-origin DELETE needs a preflight that may not finish
      // during unload, and the session is reaped either way.
      void fetch(url, { method: 'DELETE', credentials: 'include', keepalive: true }).catch(() => {})
    }

    pc.addEventListener('track', (event) => {
      const [stream] = event.streams
      if (videoRef.current && stream) videoRef.current.srcObject = stream
    })

    pc.addEventListener('connectionstatechange', () => {
      if (cancelled) return
      if (pc.connectionState === 'connected') setStatus('live')
      // Reported, not papered over: a FAILED connection is never retried on its
      // own, so a drop stays visible and reconnecting is the operator's call -
      // the tile's own Reconnect button, not a page reload. A picture that
      // froze on a connection still reading live is the one case that
      // reconnects itself (the freeze effect above), because there the LIVE
      // badge is the thing that would be lying.
      if (pc.connectionState === 'failed') setStatus('error')
    })

    // Stamped before the POST, so the measurement covers the whole handshake
    // the operator actually waited through — signalling, ICE and the first
    // decoded frame — not just the decode.
    const startedAt = performance.now()

    const connect = async () => {
      pc.addTransceiver('video', { direction: 'recvonly' })
      await pc.setLocalDescription(await pc.createOffer())
      await waitForIceGathering(pc, ICE_GATHER_TIMEOUT_MS)
      if (cancelled) return

      const offer = pc.localDescription?.sdp
      if (offer === undefined) throw new Error('WHEP: no local description')

      const res = await fetch(`${API_URL}/live/${slug}/whep`, {
        method: 'POST',
        headers: { 'content-type': 'application/sdp' },
        body: offer,
        credentials: 'include',
        signal: abort.signal,
      })

      // Claimed before the cancellation check: if the effect was torn down while
      // this request was in flight, the session still exists upstream and
      // teardown needs a URL to release it.
      const location = res.ok ? res.headers.get('location') : null
      if (location !== null) sessionUrl = new URL(location, API_URL).toString()

      if (cancelled) {
        teardown()
        return
      }

      if (res.status === 503) {
        setStatus('offline')
        return
      }
      if (!res.ok) throw new Error(`WHEP POST responded ${res.status}`)
      if (location === null) {
        // The API rewrites this header; if it is unreadable here the cause is
        // almost always CORS exposeHeaders rather than the proxy
        // (docs/ARCHITECTURE.md#the-whep-proxy).
        throw new Error('WHEP: no readable Location header')
      }

      await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() })

      // The first DECODED frame, not `loadeddata` where it is available:
      // readyState can reach HAVE_CURRENT_DATA before anything is on screen,
      // and this number is only worth printing if it means what it says.
      const video = videoRef.current
      if (!video) return

      const mark = () => {
        if (!cancelled) reportRef.current?.(Math.round(performance.now() - startedAt))
      }

      if (typeof video.requestVideoFrameCallback === 'function') {
        video.requestVideoFrameCallback(mark)
      } else {
        video.addEventListener('loadeddata', mark, { once: true })
      }
    }

    connect().catch((error: unknown) => {
      if (cancelled || abort.signal.aborted) return
      console.error('live: WHEP handshake failed -', error)
      // Recorded before the status flips so the error view can name a cause
      // instead of asking the operator to guess.
      setHevcLikely(!canReceiveHevc())
      setStatus('error')
    })

    const stats = setInterval(() => {
      if (pc.connectionState !== 'connected') return
      void readBufferMs(pc).then((ms) => {
        if (!cancelled) setBufferMs(ms)
      })
    }, STATS_INTERVAL_MS)

    window.addEventListener('pagehide', teardown)

    return () => {
      cancelled = true
      clearInterval(stats)
      // pagehide, not visibilitychange: switching tabs must not kill the stream
      // when nothing will reconnect it.
      window.removeEventListener('pagehide', teardown)
      teardown()
    }
    // `attempt` is read nowhere inside: it is here so Reconnect re-runs this
    // effect. `focused` must never join it (see the prop's comment).
  }, [slug, attempt])

  const live = status === 'live'

  return (
    <div
      ref={shellRef}
      data-testid={`camera-${slug}`}
      className={cn(
        'relative overflow-hidden rounded-xl border bg-[#0b0d12]',
        // A 300px floor is right for one tile filling the view and wrong for
        // seven of them, where it would push the grid past the viewport.
        focused ? 'min-h-[300px] flex-1' : 'size-full min-h-0',
      )}
    >
      <video
        ref={videoRef}
        autoPlay
        muted
        playsInline
        aria-label={`Live view of ${name}`}
        onLoadedMetadata={(event) =>
          setSize({ w: event.currentTarget.videoWidth, h: event.currentTarget.videoHeight })
        }
        onResize={(event) =>
          setSize({ w: event.currentTarget.videoWidth, h: event.currentTarget.videoHeight })
        }
        className={cn('size-full object-contain', live ? 'block' : 'hidden')}
      />

      {/* Placed before the overlay strips so those paint - and hit-test - on
          top of it: the Fullscreen and Last-5-minutes buttons keep their clicks
          with no z-index anywhere. */}
      {onToggleFocus ? (
        <button
          type="button"
          onClick={onToggleFocus}
          aria-label={focused ? 'Back to all cameras' : `Focus ${name}`}
          className={cn('absolute inset-0', focused ? 'cursor-zoom-out' : 'cursor-zoom-in')}
        />
      ) : null}

      {live && undecodable ? (
        <Overlay>
          <TriangleAlertIcon className="text-destructive size-7" aria-hidden />
          <p className="max-w-[52ch] text-sm leading-relaxed text-white/80">
            The stream is connected but no video has been decoded.
          </p>
          {hevcLikely ? (
            <p className="max-w-[54ch] text-xs leading-relaxed text-white/50">
              The camera is almost certainly sending H.265, which needs a hardware decoder this
              browser does not have. Set <span className="font-mono">LIVE_SOURCE=sub</span> to watch
              the H.264 sub-stream instead, which plays anywhere.
            </p>
          ) : (
            <p className="max-w-[54ch] text-xs leading-relaxed text-white/50">
              This browser can decode H.265, so the camera itself is sending no video — some
              firmware keeps sending audio after its video stops. Reconnect; if the picture stays
              dark, the camera needs a restart.
            </p>
          )}
          <ReconnectButton onClick={reconnect} />
        </Overlay>
      ) : null}

      {live && frozen ? (
        <Overlay>
          <TriangleAlertIcon className="text-destructive size-7" aria-hidden />
          <p className="max-w-[48ch] text-sm leading-relaxed text-white/80">
            The picture keeps freezing.
          </p>
          <p className="max-w-[54ch] text-xs leading-relaxed text-white/50">
            It froze again within {AUTO_RECONNECT_MIN_INTERVAL_MS / 1000} seconds of reconnecting on
            its own, so it stopped retrying. The stream is losing packets on the way from the camera
            — most often a weak Wi-Fi signal at the camera.
          </p>
          <ReconnectButton onClick={reconnect} />
        </Overlay>
      ) : null}

      {status === 'connecting' ? (
        <Overlay>
          <span
            aria-hidden
            className="size-[22px] animate-spin rounded-full border-2 border-white/20 border-t-white"
          />
          <p className="text-[13px] text-white/70">
            {attempt > 0 ? 'Reconnecting…' : 'Connecting…'}
          </p>
        </Overlay>
      ) : null}

      {status === 'offline' ? (
        <Overlay>
          <WifiOffIcon className="size-[30px] text-white/50" aria-hidden />
          <p className="max-w-[46ch] text-sm leading-relaxed text-white/80">
            Camera offline. Nothing is publishing this stream.
          </p>
          {/* The important half. Live view and recording are separate MediaMTX
              paths, and an operator who only reads the first line may assume
              the recording is fine. */}
          <p className="max-w-[52ch] text-xs leading-relaxed text-white/50">
            The recorded path is failing too, so the timeline will show this stretch as a gap with
            cause <span className="font-mono">camera_down</span> — not as quiet footage.
          </p>
          <div className="mt-0.5 flex items-center gap-2">
            <ReconnectButton onClick={reconnect} />
            <Link
              href={`/recordings?camera=${slug}`}
              className="pointer-events-auto inline-flex h-8 items-center rounded-md border border-white/20 px-3 text-[13px] font-medium text-white hover:bg-white/10"
            >
              Open recordings
            </Link>
          </div>
        </Overlay>
      ) : null}

      {status === 'error' ? (
        <Overlay>
          <TriangleAlertIcon className="text-destructive size-7" aria-hidden />
          <p className="max-w-[48ch] text-sm leading-relaxed text-white/80">
            Live view failed. The WHEP handshake did not complete.
          </p>
          {hevcLikely ? (
            <p className="max-w-[54ch] text-xs leading-relaxed text-white/50">
              This browser advertises no H.265 receiver, so if the camera&apos;s main stream is
              H.265 there was nothing for it to negotiate. Set{' '}
              <span className="font-mono">LIVE_SOURCE=sub</span> on the API to watch the H.264
              sub-stream, which plays anywhere.
            </p>
          ) : null}
          <ReconnectButton onClick={reconnect} />
        </Overlay>
      ) : null}

      {/* Top strip. Gradient rather than a solid bar so it reads as an overlay
          on the picture, which is what it is. */}
      <div className="absolute inset-x-0 top-0 flex items-center gap-2.5 bg-gradient-to-b from-[rgba(8,10,14,0.72)] to-transparent px-4 py-3.5">
        {live ? (
          <span className="bg-destructive inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[11px] font-bold tracking-[0.06em] text-white">
            <span aria-hidden className="animate-status size-1.5 rounded-full bg-white" />
            LIVE
          </span>
        ) : (
          <span className="inline-flex h-6 items-center rounded-full bg-white/15 px-2.5 text-[11px] font-bold tracking-[0.06em] text-white">
            NO SIGNAL
          </span>
        )}
        <span className="text-[13px] font-semibold text-white">{name}</span>
        {/* The measured picture, not the configured one. Dropped in the grid,
            where it is smaller than legible and the name is what identifies the
            tile. The burnt-in clock goes with it: a screenshot of a
            one-seventh-scale tile is not evidence, and the focused view - the
            one you would actually screenshot - still carries it. */}
        {focused ? (
          <>
            <span className="font-mono text-[11px] text-white/60">
              {size && size.w > 0 ? `${size.w}×${size.h} · ` : ''}WebRTC
            </span>
            <div className="ml-auto flex items-center gap-3.5 font-mono text-[11px] tabular-nums text-white/75">
              {live && bufferMs !== null ? <span>buffer {bufferMs} ms</span> : null}
              <span>
                {now === null ? '--:--:--' : formatClockSeconds(new Date(now).toISOString())}
              </span>
            </div>
          </>
        ) : null}
        {/* On every tile and in every state, for the picture that froze while
            the badge still says LIVE. After the overlays in the DOM, so it
            stays clickable on top of them. */}
        <button
          type="button"
          onClick={reconnect}
          disabled={status === 'connecting'}
          aria-label={`Reconnect ${name}`}
          title="Reconnect"
          className={cn(
            'inline-flex size-7 shrink-0 items-center justify-center rounded-md text-white/70 hover:bg-white/15 hover:text-white disabled:opacity-40',
            !focused && 'ml-auto',
          )}
        >
          <RotateCwIcon className="size-3.5" aria-hidden />
        </button>
      </div>

      {focused ? (
        <div className="absolute inset-x-0 bottom-0 flex items-center gap-2 bg-gradient-to-t from-[rgba(8,10,14,0.72)] to-transparent px-4 py-3.5">
          <button
            type="button"
            onClick={toggleFullscreen}
            className="inline-flex h-8 items-center gap-[7px] rounded-md border border-white/20 bg-[rgba(8,10,14,0.5)] px-3 text-xs font-medium text-white hover:bg-[rgba(8,10,14,0.8)]"
          >
            <ExpandIcon className="size-3.5" aria-hidden />
            Fullscreen <span className="opacity-60">F</span>
          </button>
          {/* "What just happened?" in one click. The instant is read at click
            time, not during render — a clock in a render body is impure, and
            this one would be stale by the time it was used anyway. */}
          <button
            type="button"
            onClick={() =>
              router.push(
                `/recordings?camera=${slug}&at=${new Date(Date.now() - 5 * 60_000).toISOString()}`,
              )
            }
            className="inline-flex h-8 items-center gap-[7px] rounded-md border border-white/20 bg-[rgba(8,10,14,0.5)] px-3 text-xs font-medium text-white hover:bg-[rgba(8,10,14,0.8)]"
          >
            <FilmIcon className="size-3.5" aria-hidden />
            Last 5 minutes
          </button>
          {/* Which path is being RECORDED, beside a picture that is not it. The
            sub-stream is what you are watching; `yard` is what is on disk. */}
          <div className="ml-auto flex h-8 items-center gap-2 rounded-md border border-white/15 bg-[rgba(8,10,14,0.5)] px-3">
            <span aria-hidden className="bg-rec size-[7px] rounded-[2px]" />
            <span className="text-xs whitespace-nowrap text-white">
              Recording <span className="font-mono text-white/65">{slug}</span> · 10-min segments
            </span>
          </div>
        </div>
      ) : null}
    </div>
  )
}

// Inside an Overlay, which is pointer-events-none, so it opts back in.
function ReconnectButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="pointer-events-auto inline-flex h-8 items-center gap-[7px] rounded-md border border-white/20 px-3 text-[13px] font-medium text-white hover:bg-white/10"
    >
      <RotateCwIcon className="size-3.5" aria-hidden />
      Reconnect
    </button>
  )
}

function Overlay({ children }: { children: React.ReactNode }) {
  return (
    // pointer-events-none so an offline or connecting tile is still the easiest
    // one to click on - it covers the whole shell, including the focus button
    // beneath it. Its own link opts back in.
    <div
      role="status"
      className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[#0b0d12] p-8 text-center"
    >
      {children}
    </div>
  )
}
