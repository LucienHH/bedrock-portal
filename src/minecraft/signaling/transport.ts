import debugFn from 'debug'
import { Server, SignalType, SignalStructure as Message, type Connection } from 'nethernet'
import type { Server as MinecraftServer } from '../server'
import type { Signal } from './signal'
import { signServerIdentity, verifyIdentity } from './identity'

const debug = debugFn('bedrock-portal:transport')
const maxEarlyPackets = 64
const maxEarlyBytes = 256 * 1024

type Sink = Pick<MinecraftServer, 'identity' | 'onOpenConnection' | 'onCloseConnection' | 'onEncapsulated'> & {
  options: { protocolVersion: number }
}

interface Route {
  id: bigint
  key: string
  connectionId: bigint
  networkId: string
  started: number
  peerPublicKey?: Buffer
  peer?: Connection
  candidates?: Message[]
  early: Buffer[]
  earlyBytes: number
}

export class Transport {
  private readonly server = new Server()
  // Xbox scopes IDs to a sender. NetherNet requires a unique local address.
  private nextId = 0n
  private readonly routes = new Map<string, Route>()
  private readonly addresses = new Map<bigint, Route>()

  constructor(private signaling: Signal, private sink: Sink) {
    signaling.on('signal', this.receive)
    this.server.on('openConnection', peer => {
      const route = this.addresses.get(peer.address)
      if (!route?.peerPublicKey) return peer.close('Missing verified identity')
      debug('id=%s open after %dms rtc=%s ice=%s reliable=%s unreliable=%s buffered=%d (%d bytes)',
        route.connectionId, Date.now() - route.started, peer.rtcConnection.connectionState, peer.rtcConnection.iceConnectionState,
        peer.reliable?.readyState, peer.unreliable?.readyState, route.early.length, route.earlyBytes)

      route.peer = peer
      sink.onOpenConnection(peer, route.connectionId, route.networkId, route.peerPublicKey)
      for (const data of route.early) {
        if (peer.closed) break
        sink.onEncapsulated(data, peer)
      }
      route.early.length = 0
      route.earlyBytes = 0
    })
    this.server.on('encapsulated', (data, id) => {
      const route = this.addresses.get(id)
      if (!route?.peerPublicKey) return
      debug('id=%s inbound=%d bytes after %dms %s', route.connectionId, data.length, Date.now() - route.started, route.peer ? 'live' : 'early')
      if (route.peer) return sink.onEncapsulated(data, route.peer)

      // Consoles can send network settings before the second channel opens.
      if (route.early.length >= maxEarlyPackets || route.earlyBytes + data.length > maxEarlyBytes) {
        return this.drop(route, 'Early packet limit exceeded')
      }
      route.early.push(Buffer.from(data))
      route.earlyBytes += data.length
    })
    this.server.on('closeConnection', (id, reason) => {
      const route = this.addresses.get(id)
      if (route) this.drop(route, reason)
    })
  }

  private drop(route: Route, reason: string) {
    if (!this.addresses.delete(route.id)) return
    this.routes.delete(route.key)
    debug('id=%s closed after %dms pending=%d reason=%s', route.connectionId, Date.now() - route.started, route.early.length, reason)
    this.server.connections.get(route.id)?.close(reason)
    if (route.peer) this.sink.onCloseConnection(route.peer, reason)
  }

  private receive = (signal: Message, networkId: string, pmsgId: string) => {
    const { connectionId, type, data } = signal
    const key = JSON.stringify([networkId, connectionId.toString(), pmsgId])
    const route = this.routes.get(key)
    if (type === SignalType.ConnectRequest) {
      if (route || !this.signaling.credentials) return
      const pending: Route = {
        id: ++this.nextId, key, connectionId, networkId, started: Date.now(), candidates: [], early: [], earlyBytes: 0,
      }
      this.routes.set(key, pending)
      this.addresses.set(pending.id, pending)
      debug('id=%s received offer', connectionId)
      void this.accept(pending, data, pmsgId).catch(error => this.fail(pending, error))
    }
    else if (route && type === SignalType.ConnectError) {
      this.drop(route, 'Remote connection error')
    }
    else if (route && type === SignalType.CandidateAdd) {
      const candidate = new Message(type, route.id, data)
      if (!route.candidates) this.addCandidate(route, candidate)
      else if (route.candidates.length < 128) route.candidates.push(candidate)
    }
  }

  private async accept(route: Route, offer: string, pmsgId: string) {
    const { id, connectionId, started } = route
    const { peerPublicKey, sdp } = await verifyIdentity(offer, this.sink.options.protocolVersion)
    if (!this.addresses.has(id) || !this.signaling.credentials) return this.drop(route, 'Signalling unavailable')
    route.peerPublicKey = peerPublicKey
    debug('id=%s verified offer after %dms', connectionId, Date.now() - started)

    // Never send trickled candidates ahead of the signed answer.
    let outgoing: string[] | undefined = []
    const send = (type: SignalType, data: string) => this.signaling.write(pmsgId, new Message(type, connectionId, data))
    const respond = async ({ type, data }: Message) => {
      if (type === SignalType.CandidateAdd && outgoing) {
        outgoing.push(data)
        return
      }
      if (type === SignalType.ConnectResponse) data = await signServerIdentity(data, this.sink.identity)
      if (!this.addresses.has(id)) return
      send(type, data)
      if (type === SignalType.ConnectResponse && outgoing) {
        debug('id=%s answered after %dms queued candidates=%d', connectionId, Date.now() - started, outgoing.length)
        for (const candidate of outgoing) send(SignalType.CandidateAdd, candidate)
        outgoing = undefined
      }
    }
    await this.server.handleOffer(new Message(SignalType.ConnectRequest, id, sdp), reply => {
      void respond(reply).catch(error => this.fail(route, error))
    }, this.signaling.credentials)
    if (!this.server.connections.has(id)) return this.drop(route, 'Offer rejected')
    for (const candidate of route.candidates ?? []) this.addCandidate(route, candidate)
    route.candidates = undefined
  }

  private addCandidate(route: Route, candidate: Message) {
    void this.server.handleCandidate(candidate).catch(error => this.fail(route, error))
  }

  private fail(route: Route, error: unknown) {
    debug('Negotiation failed', error)
    this.drop(route, 'Negotiation failed')
  }

  close() {
    this.signaling.off('signal', this.receive)
    this.server.close()
    this.addresses.clear()
    this.routes.clear()
  }
}
