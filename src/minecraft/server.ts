import { TypedEmitter } from 'tiny-typed-emitter'
import type { Authflow } from 'prismarine-auth'

import { Player } from './serverPlayer'
import { setTimeout as sleep } from 'node:timers/promises'
import { Options, defaultOptions } from './options'
import { createCodec } from './transforms/serializer'

import { Signal } from './signaling/signal'

import type { Connection } from 'nethernet'
import { Transport } from './signaling/transport'
import { Relay, type RelayOptions } from './signaling/relay'
import { createServerIdentity, ServerIdentity } from './signaling/identity'
import { CompressionAlgorithm } from './transforms/framer'

interface ServerEvents {
  connect: (player: Player) => void
}

export class Server extends TypedEmitter<ServerEvents> {

  options: Options

  readonly serializer: ReturnType<typeof createCodec> = createCodec()
  readonly deserializer: ReturnType<typeof createCodec> = this.serializer
  readonly clients = new Map<Connection, Player>()
  readonly identity: ServerIdentity
  readonly batchHeader: number[] = []

  get clientCount() { return this.clients.size }

  compressionAlgorithm!: CompressionAlgorithm

  compressionLevel!: number

  compressionThreshold!: number

  compressionHeader!: number

  signaling?: Signal

  nethernet?: Transport | Relay

  constructor(options: Partial<Options> = {}, privateKey?: ServerIdentity['privateKey']) {
    super()
    this.identity = createServerIdentity(privateKey)

    this.options = { ...defaultOptions, ...options }

    this.setCompressor(this.options.compressionAlgorithm, this.options.compressionLevel, this.options.compressionThreshold)
  }

  setCompressor(algorithm: CompressionAlgorithm, level = 1, threshold = 256) {
    switch (algorithm) {
      case CompressionAlgorithm.None:
        this.compressionAlgorithm = CompressionAlgorithm.None
        this.compressionLevel = 0
        this.compressionHeader = 255
        break
      case CompressionAlgorithm.Deflate:
        this.compressionAlgorithm = CompressionAlgorithm.Deflate
        this.compressionLevel = level
        this.compressionThreshold = threshold
        this.compressionHeader = 0
        break
      case CompressionAlgorithm.Snappy:
        this.compressionAlgorithm = CompressionAlgorithm.Snappy
        this.compressionLevel = level
        this.compressionThreshold = threshold
        this.compressionHeader = 1
        break
      default:
        throw new Error(`Unknown compression algorithm: ${algorithm}`)
    }
  }

  onOpenConnection = (conn: Connection, connectionId: bigint, networkId: string, peerPublicKey: Buffer) => {
    const player = new Player(this, conn, connectionId, networkId, peerPublicKey)
    this.clients.set(conn, player)
    this.emit('connect', player)
  }

  onCloseConnection = (conn: Connection, reason: string) => {
    const player = this.clients.get(conn)
    this.clients.delete(conn)
    player?.close(reason)
  }

  onEncapsulated = (buffer: Buffer, connection: Connection) => {
    const client = this.clients.get(connection)
    if (client) process.nextTick(() => client.onDecryptedPacket(buffer))
  }

  /**
   * Accepts players from Xbox signalling, or forwards them to another server when relay options are given.
   */
  async listen(auth: Authflow, networkId: bigint, relay?: Omit<RelayOptions, 'protocolVersion'>) {

    this.signaling = new Signal(auth, networkId, this.options.version)

    this.nethernet = relay
      ? new Relay(this.signaling, { ...relay, protocolVersion: this.options.protocolVersion })
      : new Transport(this.signaling, this)
    await this.signaling.connect()

  }

  async close(disconnectReason = 'Server closed') {

    for (const player of this.clients.values()) {
      player.disconnect(disconnectReason)
    }

    if (this.clients.size) await sleep(60)
    this.nethernet?.close()
    this.clients.clear()
    this.nethernet = undefined
    const signaling = this.signaling
    this.signaling = undefined
    await signaling?.destroy()

  }
}
