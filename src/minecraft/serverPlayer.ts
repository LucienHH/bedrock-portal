import { TypedEmitter } from 'tiny-typed-emitter'

import { Server } from './server'
import LoginVerify from './handshake/loginVerify'
import type { Connection } from './signaling/transport'
import { createHandshakeToken } from './handshake/keyExchange'
import { Options } from './options'
import { CompressionAlgorithm, Framer } from './transforms/framer'

const debug = require('debug')('bedrock-portal-nethernet')

export const ClientStatus = {
  Disconnected: 0,
  Connecting: 1,
  Authenticating: 2, // Handshaking
  Initializing: 3, // Authed, need to spawn
  Initialized: 4, // play_status spawn sent by server, client responded with SetPlayerInit packet
  AwaitingHandshake: 5,
  Closing: 6,
}

const FULL_AUTHENTICATION = 0

type LoginExtraData = {
  displayName?: string
  identity?: string
  xuid?: string
  XUID?: string
  PlayFabID?: string
  PlayFabTitleID?: string
  [key: string]: unknown
}

type LoginUserData = {
  extraData?: LoginExtraData
  [key: string]: unknown
}

type LoginSkinData = Record<string, unknown>

interface PlayerEvents {
  resource_pack_client_response: (body: { response_status: string }) => void
  request_chunk_radius: () => void
  status: (status: number) => void
  loggingIn: (body: any) => void
  login: (body: any) => void
  join: () => void
  spawn: () => void
  close: () => void
  packet: (packet: any) => void
}

export class Player extends TypedEmitter<PlayerEvents> {

  server: Server

  // defined in LoginVerify
  decodeLoginJWT!: (authTokens: string[], skinTokens: string, authToken?: string) => Promise<{ key: string, userData: LoginUserData, skinData: LoginSkinData }>
  encodeLoginJWT!: (localChain: string, mojangChain: string[]) => void

  inLog?: (...args: any[]) => void
  outLog?: (...args: any[]) => void

  _sentNetworkSettings: boolean

  serializer: any

  deserializer: any

  batchHeader: number[]
  disableEncryption: boolean

  compressionAlgorithm!: CompressionAlgorithm
  compressionLevel!: number
  compressionThreshold!: number
  compressionHeader: number

  connection: Connection

  options: Options

  compressionReady: boolean

  userData: any

  skinData: any

  profile?: {
    name: string
    uuid: string
    xuid: string
  }

  version?: number

  #status: number

  constructor(server: Server, connection: Connection) {
    super()
    this.server = server
    this.serializer = server.serializer
    this.deserializer = server.deserializer
    this.connection = connection
    this.options = server.options

    LoginVerify(this)

    this.#status = ClientStatus.Connecting

    this.inLog = (...args) => debug('C -> S', ...args)
    this.outLog = (...args) => debug('S -> C', ...args)

    this.batchHeader = this.server.batchHeader
    this.disableEncryption = this.server.disableEncryption

    // Compression is server-wide
    this.compressionAlgorithm = this.server.compressionAlgorithm
    this.compressionLevel = this.server.compressionLevel
    this.compressionThreshold = this.server.compressionThreshold
    this.compressionHeader = this.server.compressionHeader

    this._sentNetworkSettings = false // 1.19.30+

    this.compressionReady = false

  }

  getUserData() {
    return this.userData
  }

  get status() {
    return this.#status
  }

  set status(val) {
    debug('* new status', val)
    this.#status = val
    this.emit('status', val)
  }

  sendNetworkSettings() {
    this.write('network_settings', {
      compression_threshold: this.server.compressionThreshold,
      compression_algorithm: this.server.compressionAlgorithm,
      client_throttle: false,
      client_throttle_threshold: 0,
      client_throttle_scalar: 0,
    })
    this._sentNetworkSettings = true
    this.compressionReady = true
  }

  handleClientProtocolVersion(clientVersion: number) {
    if (clientVersion !== this.options.protocolVersion) {
      this.sendDisconnectStatus(clientVersion < this.options.protocolVersion ? 'failed_client' : 'failed_spawn')
      return false
    }
    return true
  }

  async onLogin(packet: any) {
    if (this.status !== ClientStatus.Connecting || !this._sentNetworkSettings) {
      return this.disconnect('Unexpected login')
    }
    this.status = ClientStatus.Authenticating
    const body = packet.data
    this.emit('loggingIn', body)

    const clientVer = body.params.protocol_version
    if (!this.handleClientProtocolVersion(clientVer)) {
      return
    }

    // Parse login data
    const tokens = body.params.tokens

    try {
      const skinChain = tokens.client
      const authChain = JSON.parse(tokens.identity) as {
        AuthenticationType?: number
        Certificate?: string
        Token?: string
        chain?: string[]
      }
      const useOpenIdAuth = authChain.AuthenticationType === FULL_AUTHENTICATION || (authChain.AuthenticationType == null && Boolean(authChain.Token))
      const authToken = useOpenIdAuth ? authChain.Token || '' : ''
      let chain: string[] = []
      if (useOpenIdAuth) {
        if (!authToken) {
          throw new Error('Invalid login packet: missing authentication token')
        }
      }
      else if (authChain.Certificate) {
        chain = JSON.parse(authChain.Certificate).chain
      }
      else if (authChain.chain) {
        chain = authChain.chain
      }

      if (!authToken && chain.length === 0) {
        throw new Error('Invalid login packet: missing chain or Certificate')
      }
      const { userData, skinData } = await this.decodeLoginJWT(chain, skinChain, authToken)
      if (this.status !== ClientStatus.Authenticating) return
      this.userData = userData.extraData
      this.skinData = skinData
      this.profile = {
        name: userData.extraData?.displayName || 'Player',
        uuid: userData.extraData?.identity || '',
        xuid: userData.extraData?.xuid || userData.extraData?.XUID || '0',
      }
      this.version = clientVer
      this.emit('login', { user: userData.extraData })
      if (this.status !== ClientStatus.Authenticating) return
      const token = await createHandshakeToken()
      if (this.status !== ClientStatus.Authenticating) return
      this.write('server_to_client_handshake', { token })
      this.status = ClientStatus.AwaitingHandshake
    }
    catch (e) {
      debug(this.connection.connectionId, e)
      this.disconnect('Server authentication error')
      return
    }

  }

  /**
   * Disconnects a client before it has joined
   * @param {string} playStatus
   */
  sendDisconnectStatus(playStatus: string) {
    if (this.status === ClientStatus.Disconnected) return
    this.write('play_status', { status: playStatus })
    this.close('kick')
  }

  /**
   * Disconnects a client
   */
  disconnect(reason = 'Server closed', hide = false) {
    if (this.status === ClientStatus.Disconnected || this.status === ClientStatus.Closing) return
    this.status = ClientStatus.Closing
    this.write('disconnect', {
      hide_disconnect_screen: hide,
      message: reason,
      filtered_message: '',
    })
    this.server.conLog('Kicked ', this.connection.connectionId, reason)
    setTimeout(() => this.close('kick'), 100) // Allow time for message to be recieved.
  }

  onHandshake() {
    if (this.status !== ClientStatus.AwaitingHandshake) return this.disconnect('Unexpected handshake')
    // https://wiki.vg/Bedrock_Protocol#Play_Status
    this.write('play_status', { status: 'login_success' })
    this.status = ClientStatus.Initializing
    this.emit('join')
  }

  close(reason: string) {
    if (this.status !== ClientStatus.Disconnected) {
      this.status = ClientStatus.Disconnected
      this.emit('close') // Emit close once
      if (!reason) this.inLog?.('Client closed connection', this.connection.connectionId)
    }

    this.connection?.close()
    this.removeAllListeners()
  }

  readPacket(packet: Buffer) {
    if (this.status === ClientStatus.Disconnected || this.status === ClientStatus.Closing) return
    try {
      var des = this.server.deserializer.parsePacketBuffer(packet) // eslint-disable-line
    }
    catch (e) {
      this.disconnect('Server error')
      debug('Dropping packet from', this.connection.connectionId, e)
      return
    }

    this.inLog?.(des.data.name)

    switch (des.data.name) {
      // This is the first packet on 1.19.30 & above
      case 'request_network_settings':
        if (this.status !== ClientStatus.Connecting || this._sentNetworkSettings) return this.disconnect('Unexpected network settings')
        if (this.handleClientProtocolVersion(des.data.params.client_protocol)) {
          this.sendNetworkSettings()
          this.compressionLevel = this.server.compressionLevel
        }
        return
      case 'login':
        void this.onLogin(des)
        return
      case 'client_to_server_handshake':
        // Emit the 'join' event
        this.onHandshake()
        break
      case 'set_local_player_as_initialized':
        if (this.status !== ClientStatus.Initializing) return this.disconnect('Unexpected initialization')
        this.status = ClientStatus.Initialized
        this.inLog?.('Server client spawned')
        // Emit the 'spawn' event
        this.emit('spawn')
        break
      default:
        if (this.status !== ClientStatus.Initializing && this.status !== ClientStatus.Initialized) {
          this.inLog?.('ignoring', des.data.name)
          return
        }
    }
    this.emit(des.data.name, des.data.params)
    this.emit('packet', des)
  }

  updateItemPalette(palette: any) {
    // In the future, we can send down the whole item palette if we need
    // but since it's only one item, we can just make a single variable.
    let shieldItemID
    for (const state of palette) {
      if (state.name === 'minecraft:shield') {
        shieldItemID = state.runtime_id
        break
      }
    }

    if (shieldItemID) {
      this.serializer.proto.setVariable('ShieldItemID', shieldItemID)
      this.deserializer.proto.setVariable('ShieldItemID', shieldItemID)
    }
  }

  write(name: string, params: any) {
    this.outLog?.(name, params)
    if (name === 'item_registry') this.updateItemPalette(params.itemstates)

    const batch = new Framer(this)

    const packet = this.serializer.createPacketBuffer({ name, params })

    batch.addEncodedPacket(packet)

    this.sendPacket(batch.encode())
  }

  sendPacket(buffer: Buffer) {
    if (this.connection.closed || this.status === ClientStatus.Disconnected) return
    try {
      this.connection.send(buffer)
    }
    catch (e) {
      debug('while sending to', this.connection.connectionId, e)
    }
  }

  onDecryptedPacket = (buffer: Buffer) => {
    let packets: Buffer[]
    try {
      packets = Framer.decode(this, buffer)
    }
    catch (error) {
      debug('Dropping malformed batch from', this.connection.connectionId, error)
      this.connection.close('invalid packet batch')
      return
    }

    for (const packet of packets) {
      this.readPacket(packet)
    }
  }

}
