import debugFn from 'debug'
import { TypedEmitter } from 'tiny-typed-emitter'
import type { Authflow } from 'prismarine-auth'

import { Player } from './serverPlayer'
import { setTimeout as sleep } from 'node:timers/promises'
import { Options, defaultOptions } from './options'
import { createDeserializer, createSerializer } from './transforms/serializer'

import { Signal } from './signaling/signal'

import { Connection, Transport } from './signaling/transport'
import { CompressionAlgorithm } from './transforms/framer'

const debug = debugFn('bedrock-portal-nethernet')

interface ServerEvents {
  connect: (player: Player) => void
}

export class Server extends TypedEmitter<ServerEvents> {

  options: Options

  serializer: any

  deserializer: any

  clients: Map<Connection, Player>

  clientCount: number

  conLog: (message: any, ...optionalParams: any[]) => void

  batchHeader: number[]
  disableEncryption: boolean

  compressionAlgorithm!: CompressionAlgorithm

  compressionLevel!: number

  compressionThreshold!: number

  compressionHeader!: number

  signaling?: Signal

  nethernet?: Transport

  constructor(options: Partial<Options> = {}) {
    super()

    this.options = { ...defaultOptions, ...options }

    this.serializer = createSerializer(this.options.version)
    this.deserializer = createDeserializer(this.options.version)

    this.clients = new Map()
    this.clientCount = 0
    this.conLog = debug

    this.batchHeader = []
    this.disableEncryption = true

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

  onOpenConnection = (conn: Connection) => {
    this.conLog('New connection: ', conn?.connectionId)
    const player = new Player(this, conn)
    this.clients.set(conn, player)
    this.clientCount++
    this.emit('connect', player)
  }

  onCloseConnection = (conn: Connection, reason: string) => {
    this.conLog('Connection closed:', conn.connectionId, reason)

    const player = this.clients.get(conn)

    if (!player) {
      return
    }

    player.close(reason)

    this.clients.delete(conn)

    this.clientCount--
  }

  onEncapsulated = (buffer: Buffer, connection: Connection) => {
    const client = this.clients.get(connection)
    if (!client) {
      // Ignore packets from clients that are not connected.
      debug(`Ignoring packet from unknown connection: ${connection.networkId}:${connection.connectionId}`)
      return
    }

    process.nextTick(() => client.onDecryptedPacket(buffer))
  }

  async listen(auth: Authflow, networkId: bigint) {

    this.signaling = new Signal(auth, networkId, this.options.version)

    this.nethernet = new Transport(this.signaling, this)
    try {
      await this.signaling.connect()
    }
    catch (error) {
      await this.close()
      throw error
    }

  }

  async close(disconnectReason = 'Server closed') {

    for (const player of this.clients.values()) {
      player.disconnect(disconnectReason)
    }

    this.clients.clear()
    this.clientCount = 0

    await sleep(60)
    this.nethernet?.close()

    if (this.signaling) {
      await this.signaling.destroy()
    }

  }
}
