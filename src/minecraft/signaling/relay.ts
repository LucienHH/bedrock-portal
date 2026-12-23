import debugFn from 'debug'
import { isIPv6 } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { ErrorCode, pingHttp, SignalType, SignalStructure as Message } from 'nethernet'
import type { Signal } from './signal'
import { verifyIdentity } from './identity'

const debug = debugFn('bedrock-portal:relay')

// HTTP signalling is a single request, so trickled candidates must be collected first.
const gatherQuietMs = 500
const gatherMaxMs = 3000
const maxCandidates = 128
const probeTimeoutMs = 5000
const joinTimeoutMs = 10_000

// Failures which mean that the server closed or ignored the TLS handshake.
// Certificate errors are deliberately excluded, they must not downgrade to HTTP.
const plaintextCodes = new Set(['ECONNRESET', 'EPIPE', 'EPROTO', 'UND_ERR_SOCKET'])

export interface RelayOptions {
  ip: string
  port: number
  protocolVersion: number
  /** Whether a verified player may be relayed to the server. */
  authorize: (xuid: string) => Promise<boolean>
}

interface Offer {
  key: string
  connectionId: bigint
  pmsgId: string
  sdp: string
  candidates: string[]
  started: number
  lastCandidateAt: number
  abort: AbortController
}

class RelayError extends Error {
  constructor(readonly code: ErrorCode, message: string) {
    super(message)
  }
}

/**
 * Forwards WebRTC offers from Xbox signalling to the HTTP signalling of the target server,
 * so players connect straight to it without being transferred.
 */
export class Relay {
  private readonly offers = new Map<string, Offer>()

  constructor(private signaling: Signal, private options: RelayOptions) {
    signaling.on('signal', this.receive)
    debug('relaying players to %s:%d', options.ip, options.port)
  }

  private receive = ({ type, connectionId, data }: Message, networkId: string, pmsgId: string) => {
    // Xbox scopes IDs to a sender.
    const key = JSON.stringify([networkId, connectionId.toString(), pmsgId])
    const offer = this.offers.get(key)
    if (type === SignalType.ConnectRequest) {
      if (offer) return
      const now = Date.now()
      const pending: Offer = {
        key, connectionId, pmsgId, sdp: data, candidates: [], started: now, lastCandidateAt: now, abort: new AbortController(),
      }
      this.offers.set(key, pending)
      debug('id=%s received offer', connectionId)
      void this.relay(pending)
        .catch(error => this.fail(pending, error))
        .finally(() => this.offers.delete(key))
    }
    else if (offer && type === SignalType.ConnectError) {
      debug('id=%s remote connection error %s', connectionId, data)
      offer.abort.abort()
    }
    else if (offer && type === SignalType.CandidateAdd && offer.candidates.length < maxCandidates) {
      offer.candidates.push(data)
      offer.lastCandidateAt = Date.now()
    }
  }

  private async relay(offer: Offer) {
    const { connectionId, pmsgId, started, abort: { signal } } = offer

    const [xuid] = await Promise.all([this.verify(offer), this.gather(offer)])
    signal.throwIfAborted()
    debug('id=%s verified offer from %s with %d candidates (%s) after %dms', connectionId, xuid, offer.candidates.length, describeCandidates(offer.candidates), Date.now() - started)

    const origin = await this.probe(signal)
    debug('id=%s sending offer to %s', connectionId, origin)
    const answer = await this.exchange(origin, offer)
    signal.throwIfAborted()

    // The answer is signed by the server, so it must reach the player unchanged.
    this.signaling.write(pmsgId, new Message(SignalType.ConnectResponse, connectionId, answer))
    debug('id=%s relayed %s to %s after %dms', connectionId, xuid, origin, Date.now() - started)
  }

  private async verify(offer: Offer) {
    const { xuid } = await verifyIdentity(offer.sdp, this.options.protocolVersion)
    if (!xuid) throw new Error('Identity token missing XUID')
    if (!await this.options.authorize(xuid)) throw new Error(`Player ${xuid} is not a member of the session`)
    return xuid
  }

  private async gather(offer: Offer) {
    const deadline = offer.started + gatherMaxMs
    for (;;) {
      const wait = Math.min(offer.lastCandidateAt + gatherQuietMs, deadline) - Date.now()
      if (wait <= 0) return
      await sleep(wait, undefined, { signal: offer.abort.signal })
    }
  }

  /** Finds the scheme served by the target. Prefers HTTPS, as the Minecraft client does. */
  private async probe(signal: AbortSignal) {
    const { ip, port } = this.options
    const authority = `${isIPv6(ip) ? `[${ip}]` : ip}:${port}`
    const ping = async (origin: string) => {
      await pingHttp(origin, { timeout: probeTimeoutMs, signal })
      return origin
    }

    try {
      return await ping(`https://${authority}`)
        .catch(error => {
          if (signal.aborted || !isPlaintext(error)) throw error
          debug('%s does not serve HTTPS, trying HTTP', authority)
          return ping(`http://${authority}`)
        })
    }
    catch (error) {
      signal.throwIfAborted()
      throw new RelayError(ErrorCode.DestinationNotLoggedIn, `${authority} is not serving NetherNet: ${describe(error)}`)
    }
  }

  private async exchange(origin: string, offer: Offer) {
    const response = await fetch(`${origin}/v1/join/${offer.connectionId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/sdp', 'accept': 'application/sdp' },
      body: completeSdp(offer),
      redirect: 'error',
      signal: AbortSignal.any([offer.abort.signal, AbortSignal.timeout(joinTimeoutMs)]),
    })
    const answer = await response.text()
    // Rejections can be sent as a 2xx with a reason instead of an SDP.
    if (!response.ok || !answer.startsWith('v=')) {
      throw new Error(`${origin} rejected the offer with HTTP ${response.status}: ${answer.slice(0, 200)}`)
    }
    return answer
  }

  private fail({ connectionId, pmsgId, abort }: Offer, error: unknown) {
    if (abort.signal.aborted) return debug('id=%s cancelled', connectionId)
    const code = error instanceof RelayError ? error.code : ErrorCode.ConnectRequest
    debug('id=%s failed to relay, sending error %s (%d): %s', connectionId, ErrorCode[code], code, describe(error))
    try {
      this.signaling.write(pmsgId, new Message(SignalType.ConnectError, connectionId, String(code)))
    }
    catch (err) {
      debug('id=%s failed to report error: %s', connectionId, describe(err))
    }
  }

  close() {
    this.signaling.off('signal', this.receive)
    for (const offer of this.offers.values()) offer.abort.abort()
    this.offers.clear()
  }
}

/** Adds the trickled candidates. The identity only signs fingerprints, so it stays valid. */
function completeSdp({ sdp, candidates }: Offer) {
  const lines = candidates
    .map(candidate => candidate.trim())
    .filter(Boolean)
    .map(candidate => candidate.startsWith('a=') ? candidate : `a=${candidate}`)
  return [sdp.trimEnd(), ...lines, ''].join('\r\n')
}

/** Counts candidates by type, such as host or srflx. Addresses are left out, as logs end up in public issues. */
function describeCandidates(candidates: string[]) {
  const counts = new Map<string, number>()
  for (const candidate of candidates) {
    const type = / typ (\S+)/.exec(candidate)?.[1] ?? 'unknown'
    counts.set(type, (counts.get(type) ?? 0) + 1)
  }
  return [...counts].map(([type, count]) => `${count} ${type}`).join(', ') || 'none'
}

function isPlaintext(error: unknown) {
  if (!(error instanceof Error)) return false
  // Some servers wait for the rest of the request instead of closing the connection.
  if (error.name === 'TimeoutError') return true
  const code = errorCode(error)
  return plaintextCodes.has(code) || code.startsWith('ERR_SSL_')
}

function errorCode(error: Error) {
  const { code } = (error.cause ?? {}) as { code?: unknown }
  return typeof code === 'string' ? code : ''
}

function describe(error: unknown) {
  if (!(error instanceof Error)) return String(error)
  // fetch reports every network failure as "fetch failed".
  return error.cause instanceof Error ? `${error.message} (${error.cause.message || errorCode(error)})` : error.message
}
