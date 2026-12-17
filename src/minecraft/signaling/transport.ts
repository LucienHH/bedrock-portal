import debugFn from 'debug'
import { Server, SignalType, SignalStructure as Message, type Connection as Peer } from 'nethernet'
import type { Server as MinecraftServer } from '../server'
import type { Signal } from './signal'
import { SignalStructure } from './struct'
import { createServerIdentity, signServerIdentity, verifyIdentity } from './identity'

const debug = debugFn('bedrock-portal:transport')

export type Connection = Peer & { networkId: bigint, connectionId: bigint, peerPublicKey: Buffer }

interface Route {
  id: bigint
  key: string
  offer: SignalStructure
  peerPublicKey?: Buffer
  connection?: Connection
  candidates: Message[]
}

export class Transport {
  private readonly server = new Server()
  private readonly identity = createServerIdentity()
  // Xbox connection IDs are scoped to the sender. NetherNet expects a unique address.
  private nextId = 0n
  private readonly routes = new Map<string, Route>()
  private readonly addresses = new Map<bigint, Route>()

  constructor(private signaling: Signal, sink: Pick<MinecraftServer, 'onOpenConnection' | 'onCloseConnection' | 'onEncapsulated'>) {
    signaling.on('signal', this.receive)
    this.server.on('openConnection', peer => {
      const route = this.addresses.get(peer.address)
      if (!route?.peerPublicKey) return peer.close('Missing verified identity')
      const { networkId, connectionId } = route.offer
      route.connection = Object.assign(peer, { networkId, connectionId, peerPublicKey: route.peerPublicKey })
      sink.onOpenConnection(route.connection)
    })
    this.server.on('encapsulated', (data, id) => {
      const connection = this.addresses.get(id)?.connection
      if (connection) sink.onEncapsulated(data, connection)
    })
    this.server.on('closeConnection', (id, reason) => {
      const route = this.addresses.get(id)
      if (!route) return
      this.remove(route)
      if (route.connection) sink.onCloseConnection(route.connection, reason)
    })
  }

  private remove(route: Route) {
    this.addresses.delete(route.id)
    if (this.routes.get(route.key) === route) this.routes.delete(route.key)
  }

  private receive = (signal: SignalStructure) => {
    const key = `${signal.networkId}:${signal.connectionId}:${signal.pmsgId}`
    const route = this.routes.get(key)
    if (signal.type === SignalType.ConnectRequest) {
      if (route || !this.signaling.credentials) return
      const pending: Route = { id: ++this.nextId, key, offer: signal, candidates: [] }
      this.routes.set(key, pending)
      this.addresses.set(pending.id, pending)
      void this.accept(pending).catch(error => this.fail(pending, error))
    }
    else if (route && signal.type === SignalType.ConnectError) {
      this.server.connections.get(route.id)?.close('Remote connection error')
      this.remove(route)
    }
    else if (route && signal.type === SignalType.CandidateAdd) {
      const candidate = new Message(signal.type, route.id, signal.data, signal.networkId)
      if (route.peerPublicKey) this.addCandidate(route, candidate)
      else if (route.candidates.length < 128) route.candidates.push(candidate)
    }
  }

  private async accept(route: Route) {
    const { offer, id } = route
    route.peerPublicKey = await verifyIdentity(offer.data)
    if (!this.addresses.has(id) || !this.signaling.credentials) return this.remove(route)
    const message = new Message(offer.type, id, offer.data, offer.networkId)
    const negotiation = this.server.handleOffer(message, reply => {
      void this.respond(route, reply).catch(error => this.fail(route, error))
    }, this.signaling.credentials)
    for (const candidate of route.candidates) this.addCandidate(route, candidate)
    route.candidates.length = 0
    await negotiation
    if (!this.server.connections.has(id)) this.remove(route)
  }

  private addCandidate(route: Route, candidate: Message) {
    void this.server.handleCandidate(candidate).catch(error => this.fail(route, error))
  }

  private async respond(route: Route, reply: Message) {
    const { connectionId, networkId, pmsgId } = route.offer
    const data = reply.type === SignalType.ConnectResponse
      ? await signServerIdentity(reply.data, this.identity)
      : reply.data
    if (this.addresses.has(route.id)) {
      this.signaling.write(new SignalStructure(reply.type, connectionId, data, networkId, pmsgId))
    }
  }

  private fail(route: Route, error: unknown) {
    debug('Negotiation failed', error)
    this.server.connections.get(route.id)?.close('Negotiation failed')
    this.remove(route)
  }

  close() {
    this.signaling.off('signal', this.receive)
    this.server.close()
    this.addresses.clear()
    this.routes.clear()
  }
}
