import debugFn from 'debug'
import { Server, SignalType, SignalStructure as Message, type Connection as Peer } from 'nethernet'
import type { Server as MinecraftServer } from '../server'
import type { Signal } from './signal'
import { SignalStructure } from './struct'
import { createServerIdentity, signServerIdentity, verifyIdentity } from './identity'

const debug = debugFn('bedrock-portal:transport')

export class Connection {
  constructor(
    private readonly peer: Peer,
    readonly networkId: bigint,
    readonly connectionId: bigint,
    readonly peerPublicKey: Buffer,
  ) {}

  get closed() { return this.peer.closed }
  send(data: Buffer) { return this.peer.send(data) }
  close(reason?: string) { this.peer.close(reason) }
}

interface Route {
  id: bigint
  key: string
  offer: SignalStructure
  peerPublicKey?: Buffer
  connection?: Connection
  incoming?: Message[]
  outgoing?: Message[]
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
      route.connection = new Connection(peer, networkId, connectionId, route.peerPublicKey)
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
      const pending: Route = { id: ++this.nextId, key, offer: signal, incoming: [], outgoing: [] }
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
      if (!route.incoming) this.addCandidate(route, candidate)
      else if (route.incoming.length < 128) route.incoming.push(candidate)
    }
  }

  private async accept(route: Route) {
    const { offer, id } = route
    route.peerPublicKey = await verifyIdentity(offer.data)
    if (!this.addresses.has(id) || !this.signaling.credentials) return this.remove(route)
    const message = new Message(offer.type, id, offer.data, offer.networkId)
    await this.server.handleOffer(message, reply => {
      void this.respond(route, reply).catch(error => this.fail(route, error))
    }, this.signaling.credentials)
    if (!this.server.connections.has(id)) return this.remove(route)
    for (const candidate of route.incoming ?? []) this.addCandidate(route, candidate)
    route.incoming = undefined
  }

  private addCandidate(route: Route, candidate: Message) {
    void this.server.handleCandidate(candidate).catch(error => this.fail(route, error))
  }

  private async respond(route: Route, reply: Message) {
    if (reply.type === SignalType.CandidateAdd && route.outgoing) {
      route.outgoing.push(reply)
      return
    }
    const { connectionId, networkId, pmsgId } = route.offer
    const data = reply.type === SignalType.ConnectResponse
      ? await signServerIdentity(reply.data, this.identity)
      : reply.data
    if (this.addresses.has(route.id)) {
      this.signaling.write(new SignalStructure(reply.type, connectionId, data, networkId, pmsgId))
      if (reply.type === SignalType.ConnectResponse) {
        for (const candidate of route.outgoing ?? []) {
          this.signaling.write(new SignalStructure(candidate.type, connectionId, candidate.data, networkId, pmsgId))
        }
        route.outgoing = undefined
      }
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
