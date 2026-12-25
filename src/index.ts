import type { RESTSessionResponse, SessionRequest } from './types/sessiondirectory'
import type { Message } from 'xbox-message'

import { randomBytes, type KeyObject } from 'crypto'
import debugFn from 'debug'
import { v4 as uuidV4 } from 'uuid'
import { EventResponse } from 'xbox-rta'
import { TypedEmitter } from 'tiny-typed-emitter'
import { Server } from './minecraft/server'
import type { Player as MinecraftPlayer } from './minecraft/serverPlayer'
import { Authflow, CacheFactory, MicrosoftAuthFlowOptions, Titles, ServerDeviceCodeResponse } from 'prismarine-auth'

import Host from './classes/Host'
import Player from './classes/Player'
import Module from './classes/Module'

import { SessionConfig, Joinability, JoinabilityConfig } from './common/constants'

import eventHandler from './handlers/Event'

import AutoFriendAdd from './modules/autoFriendAdd'
import InviteOnMessage from './modules/inviteOnMessage'
import RedirectFromRealm from './modules/redirectFromRealm'
import AutoFriendAccept from './modules/autoFriendAccept'
import UpdateMemberCount from './modules/updateMemberCount'
import ServerFromList from './modules/serverFormList'

import { sendStartGame } from './common/start_game'
import { loadThumbnail, setShowcaseImage, type ThumbnailSource } from './common/thumbnail'
import type { GalleryImage } from './types/gallery'
import { getRandomUint64, isXuid } from './common/util'

const debug = debugFn('bedrock-portal')

type AuthflowOptions = {
  username?: string;
  cache?: string | CacheFactory;
  options?: MicrosoftAuthFlowOptions;
  onMsaCode?: (res: ServerDeviceCodeResponse) => void;
};

type BedrockPortalOptions = {

  /**
   * The ip of the server to redirect users to.
   */
  ip: string,

  /**
   * The port the server is running on.
   * @default 19132
   */
  port: number,

  /**
   * How players reach the server.
   *
   * - `transfer` - Players join the portal, which transfers them to the server.
   * - `relay` - Players connect straight to the server, the portal only exchanges the connection details.
   *   The server must support NetherNet. Players never join the portal, so `onServerConnection` and
   *   modules which depend on it (`ServerFromList`) can't be used.
   * @default 'transfer'
   */
  mode: 'transfer' | 'relay',

  /**
   * The joinability of the session.
   * @default Joinability.FriendsOfFriends
   * @see {@link Joinability}
   * @example
   * const { BedrockPortal, Joinability } = require('bedrock-portal')
   *
   * portal = new BedrockPortal(auth, {
   *   joinability: Joinability.InviteOnly
   * })
   *
   * portal = new BedrockPortal(auth, {
   *   joinability: Joinability.FriendsOnly
   * })
   *
   * portal = new BedrockPortal(auth, {
   *   joinability: Joinability.FriendsOfFriends
   * })
   */
  joinability: Joinability,

  /**
   * The WebRTC network ID to use for the session.
   */
  webRTCNetworkId: bigint,

  /** Optional P-384 private key for signing SDP answers across process restarts. */
  serverIdentityKey?: KeyObject,

  /**
   * Whether or not to update the presence of the host. If true the account will be displayed as playing Minecraft in the Xbox app.
   * @default true
   */
  updatePresence: boolean,

  /**
   * The authflow options or authflow instance to use for the host account.
   */
  host: AuthflowOptions | Authflow,

  /**
    * Additional accounts which are connected to the session and can be used to join the portal..
    * @default []
    */
  peers: (AuthflowOptions | Authflow)[],

  /**
 * The world config to use for the session. Changes the session card which is displayed in the Minecraft client
 */
  world: {


    /**
     * The host name of the world.
     */
    hostName: string,

    /**
     * The name of the world.
     */
    name: string,

    /**
     * The version of the world. Doesn't have to be a real version.
     */
    version: string,

    /**
     * The current player count of the world.
     * @default 0
     */
    memberCount: number,

    /**
     * The max player count of the world. Doesn't affect the session.
     * @default 10
     */
    maxMemberCount: number,

    /**
     * Whether or not the world is hardcore.
     * @default false
     */
    isHardcore: boolean,

    /**
     * Whether or not the world is an editor world.
     * @default false
     */
    isEditor: boolean,

    /**
     * The image shown on the session card.
     */
    thumbnail?: ThumbnailSource,

  },
};

interface ExtendedModule extends Module {
  options: any;
}

type ExtendedModuleConstructor<T extends ExtendedModule> = new (...args: any[]) => T;

interface PortalEvents {
  sessionCreated: (session: RESTSessionResponse) => void
  sessionUpdated: (session: RESTSessionResponse) => void
  rtaEvent: (event: EventResponse) => void
  playerJoin: (player: Player) => void
  playerLeave: (player: Player) => void
  messageRecieved: (message: Message) => void
  messageReceived: (message: Message) => void
  friendRemoved: (player: Player) => void
  friendAdded: (player: Player) => void
  memberCountUpdate: (data: { online: number, max: number, cycle: number }) => void
  thumbnailUpdated: (image: GalleryImage) => void
  thumbnailError: (error: Error) => void
}

const getDefaultAuthflowOptions = (options: AuthflowOptions = {}): AuthflowOptions => ({
  username: 'BedrockPortal',
  cache: './',
  options: {
    authTitle: Titles.MinecraftIOS,
    flow: 'sisu',
    deviceType: 'iOS',
  },
  onMsaCode: (res: ServerDeviceCodeResponse) => {
    console.log(`${options.username} - ${res.message}`)
  },
  ...options,
})

export class BedrockPortal extends TypedEmitter<PortalEvents> {

  public host: Host

  public options: BedrockPortalOptions

  public session: { name: string, pmsgId: string, nonces: Record<string, string> }

  public players = new Map<string, Player>()
  public peers = new Map<string, Host>()
  public modules = new Map<string, Module>()

  public server: Server

  private nonceSync: Promise<void> = Promise.resolve()
  private lifecycle: Promise<void> = Promise.resolve()
  private signalingSync?: Promise<void>

  private transition(action: () => Promise<void>) {
    const result = this.lifecycle.then(action)
    this.lifecycle = result.catch(() => {})
    return result
  }

  constructor(options: Partial<Omit<BedrockPortalOptions, 'world'> & { world?: Partial<BedrockPortalOptions['world']> }> = {}) {
    super()

    this.options = {
      ip: '',
      port: 19132,
      mode: 'transfer',
      joinability: Joinability.FriendsOfFriends,
      webRTCNetworkId: getRandomUint64(),
      updatePresence: true,
      ...options,
      host: options.host instanceof Authflow ? options.host : getDefaultAuthflowOptions(options.host),
      peers: options.peers ? options.peers.map(peer => peer instanceof Authflow ? peer : getDefaultAuthflowOptions(peer)) : [],
      world: {
        hostName: 'Bedrock Portal v1.0.0',
        name: 'By LucienHH',
        version: '1.0.0',
        memberCount: 1,
        maxMemberCount: 10,
        isHardcore: false,
        isEditor: false,
        ...options.world,
      },
    }

    this.validateOptions(this.options)
    this.server = new Server({}, options.serverIdentityKey)

    this.host = new Host(
      this,
      this.options.host instanceof Authflow ? this.options.host : new Authflow(this.options.host.username, this.options.host.cache, this.options.host.options, this.options.host.onMsaCode),
    )

    this.session = { name: '', pmsgId: '', nonces: {} }

  }

  validateOptions(options: BedrockPortalOptions) {
    if (!Object.values(Joinability).includes(options.joinability)) throw new Error('Invalid joinability - Expected one of ' + Object.keys(Joinability).join(', '))
    if (options.world.memberCount <= 0) throw new Error('Invalid member count - Expected a number greater than 0')
    if (!['transfer', 'relay'].includes(options.mode)) throw new Error('Invalid mode - Expected one of transfer, relay')
    if (options.mode === 'relay' && !options.ip) throw new Error('Invalid ip - Relay mode requires the address of the server')
  }

  /**
   * Starts the BedrockPortal instance.
   */
  start() {
    return this.transition(() => this.startSession())
  }

  private async startSession() {
    if (this.session.name) return
    await this.host.connect()
    this.session = { name: uuidV4(), pmsgId: '', nonces: {} }
    this.server.on('connect', this.authenticateClient)
    let session
    try {
      const { ip, port, mode } = this.options
      await this.server.listen(this.host.authflow, this.options.webRTCNetworkId, mode === 'relay' ? { ip, port, authorize: this.isSessionMember } : undefined)
      const signaling = this.server.signaling
      if (!signaling?.pmsgId) throw new Error('Failed to determine signaling pmsgId')
      this.session.pmsgId = signaling.pmsgId
      if (this.options.world.thumbnail !== undefined) {
        await this.applyThumbnail(this.options.world.thumbnail)
          .catch((error: Error) => {
            debug('Failed to set thumbnail', error)
            this.emit('thumbnailError', error)
          })
      }
      session = await this.createAndPublishSession()
      this.host.rta!.on('event', this.onSessionEvent)
      signaling.on('credentials', this.syncSignalingAddress)
      if (signaling.pmsgId !== this.session.pmsgId) this.syncSignalingAddress()
      await this.connectPeers()
    }
    catch (error) {
      await this.disconnect().catch(err => debug('Startup cleanup failed', err))
      throw error
    }

    for (const mod of this.modules.values()) {
      mod.stopped = false
      mod.run(this)
        .then(() => debug(`Module ${mod.name} has run`))
        .catch(e => debug(`Module ${mod.name} failed to run`, e))
    }

    this.emit('sessionCreated', session)
  }

  private onSessionEvent = (event: EventResponse) => {
    void eventHandler(this, event).catch(e => debug('Failed to handle event', e))
  }

  private syncSignalingAddress = () => {
    this.signalingSync ??= this.updateSignalingAddress(this.session)
      .catch(error => debug('Failed to update signaling address', error))
      .finally(() => { this.signalingSync = undefined })
  }

  private async updateSignalingAddress(session: BedrockPortal['session']) {
    const signaling = this.server.signaling
    while (session === this.session && session.name && signaling?.credentials && signaling.pmsgId) {
      const pmsgId = signaling.pmsgId
      if (session.pmsgId === pmsgId) return
      await this.host.rest.updateSession(session.name, {
        properties: { custom: { SupportedConnections: this.supportedConnections(pmsgId) } },
      })
      if (session !== this.session) return
      session.pmsgId = pmsgId
    }
  }

  /**
   * Ends the BedrockPortal instance.
   */
  end(resume = false) {
    const current = this.session
    return this.transition(async () => {
      if (!this.session.name || (resume && current !== this.session)) return
      try {
        await this.stopSession()
      }
      catch (error) {
        if (!resume) throw error
        debug('Failed to leave previous session during recovery', error)
      }
      if (resume) await this.startSession()
    })
  }

  private async stopSession() {
    for (const mod of this.modules.values()) {
      debug(`Stopping module: ${mod.name}`)
      await mod.stop().catch(error => debug(`Failed to stop module ${mod.name}`, error))
    }

    await this.disconnect()
  }

  private async disconnect() {
    this.server.signaling?.off('credentials', this.syncSignalingAddress)
    this.host.rta?.off('event', this.onSessionEvent)
    this.server.off('connect', this.authenticateClient)
    const name = this.session.name
    this.session = { name: '', pmsgId: '', nonces: {} }
    this.nonceSync = Promise.resolve()
    this.players.clear()
    try {
      await this.signalingSync
      await this.server.close()
    }
    finally {
      await this.disconnectPeers(name)
      await this.host.disconnect(name)
    }
  }

  /**
   * Returns the current members in the session.
   */
  getSessionMembers() {
    return this.players
  }

  getHostAndPeers() {
    return [this.host, ...this.peers.values()]
  }

  /**
   * Invites a player to the BedrockPortal instance.
   * @param identifyer The player's gamertag or XUID.
   */
  async invitePlayer(identifier: string) {
    debug(`Inviting player, identifier: ${identifier}`)

    if (!isXuid(identifier)) {
      const profile = await this.host.rest.getProfile(identifier)
        .catch(() => { throw new Error(`Failed to get profile for identifier: ${identifier}`) })
      identifier = profile.xuid
    }

    await this.host.rest.sendInvite(this.session.name, identifier)

    debug(`Invited player, xuid: ${identifier}`)
  }

  /**
   * Updates the current member count which is displayed in the Minecraft client.
   * @param count The new member count.
   * @param maxCount The new max member count.
   */
  async updateMemberCount(count: number, maxCount?: number) {
    if (count <= 0) count = 1
    await this.host.rest.updateMemberCount(this.session.name, count, maxCount)
  }

  /**
   * Gets the current session of the BedrockPortal instance.
   */
  async getSession() {
    return await this.host.rest.getSession(this.session.name)
  }

  /**
   * Updates the current session of the BedrockPortal instance with the specified payload.
   * @param payload The payload to update the session with.
   */
  async updateSession(payload: SessionRequest) {
    return await this.host.rest.updateSession(this.session.name, payload)
  }

  /**
   * Sets the image shown on the session card, as the host account's featured gallery image.
   * @param image A path to a JPEG file, or the raw JPEG bytes.
   * @returns The gallery image that is now featured.
   */
  async setThumbnail(image: ThumbnailSource) {
    if (!this.host.profile) throw new Error('Cannot set the thumbnail before the portal has started. Use the world.thumbnail option, or call #.setThumbnail(...) after #.start()')
    const result = await this.applyThumbnail(image)
    this.options.world.thumbnail = image
    return result
  }

  private async applyThumbnail(image: ThumbnailSource) {
    const thumbnail = await loadThumbnail(image)
    const result = await setShowcaseImage(this.host.rest, thumbnail)
    this.emit('thumbnailUpdated', result)
    return result
  }

  async syncSessionNonces() {
    const current = this.session
    const sync = this.nonceSync.then(() => this.syncSessionNoncesInternal(current))
    this.nonceSync = sync.then(() => undefined, () => undefined)
    return await sync
  }

  private async syncSessionNoncesInternal(current: BedrockPortal['session']) {
    const hostProfile = this.host.profile

    if (!hostProfile || current !== this.session || !current.name) {
      throw new Error('No session owner')
    }

    const session = await this.getSession()
    if (current !== this.session) throw new Error('Session changed during nonce sync')

    const members = Object.values(session.members).filter(member => member.constants.system.xuid !== hostProfile.xuid)
    const memberXuids = [...new Set(members.map(member => member.constants.system.xuid))].sort()

    const nextNonces = Object.fromEntries(
      memberXuids.map(xuid => [xuid, this.session.nonces[xuid] ?? randomBytes(8).toString('hex')]),
    )

    const departed = Object.keys(current.nonces).some(xuid => !(xuid in nextNonces))
    const published = session.properties.custom.nonces ?? {}
    const hasChanges = departed || Object.keys(published).length !== memberXuids.length
      || memberXuids.some(xuid => published[xuid] !== nextNonces[xuid])

    if (!hasChanges) {
      return session
    }

    const updatedSession = await this.updateSession({
      properties: {
        custom: {
          nonces: nextNonces,
        },
      },
    })

    if (current !== this.session) throw new Error('Session changed during nonce sync')
    current.nonces = nextNonces
    return updatedSession
  }

  /**
   * Enables a module for the BedrockPortal instance.
   * @see [Modules](https://github.com/LucienHH/bedrock-portal#modules) for a list of available modules or to create your own.
   * @example
   * portal.use(Modules.autoFriendAdd)
   * @example
   * portal.use(Modules.autoFriendAdd, {
   *   inviteOnAdd: true
   * })
   */

  use<T extends ExtendedModule>(mod: ExtendedModuleConstructor<T>, options?: Partial<T['options']>) {

    if (this.host.connectionId) throw new Error('Cannot add modules after the portal has started. Call #.use(...) before calling #.start()')

    const constructed = new mod(this)

    debug(`Enabled module: ${constructed.name}`)

    if (!(constructed instanceof Module)) throw new Error('Module must extend the base module')
    if (this.modules.has(constructed.name)) throw new Error(`Module with name ${constructed.name} has already been loaded`)

    constructed.applyOptions(options)

    this.modules.set(constructed.name, constructed)
  }

  private isSessionMember = async (xuid: string) => {
    // The offer can arrive before the event for the player joining the session.
    if (!(xuid in this.session.nonces)) await this.syncSessionNonces()
    return xuid in this.session.nonces
  }

  private authenticateClient = (client: MinecraftPlayer) => {
    client.once('login', () => {
      const xuid = client.profile?.xuid
      const nonce = client.skinData?.Nonce
      const expectedNonce = xuid ? this.session.nonces[xuid] : undefined

      if (typeof nonce !== 'string' || !nonce || nonce !== expectedNonce) {
        debug(`Rejected client with invalid session nonce, xuid: ${xuid ?? 'unknown'}`)
        return client.disconnect('Server authentication error')
      }
      this.onServerConnection(client)
    })
  }

  onServerConnection = (client: MinecraftPlayer) => {
    client.once('join', () => {
      client.write('resource_packs_info', {
        must_accept: false,
        has_addons: false,
        has_scripts: false,
        disable_vibrant_visuals: false,
        world_template: {
          uuid: '',
          version: '',
        },
        texture_packs: [],
      })

      const onResourcePackResponse = (response: { response_status: string }) => {
        if (response.response_status === 'refused') {
          client.off('resource_pack_client_response', onResourcePackResponse)
          client.disconnect('Resource packs refused')
          return
        }

        if (response.response_status === 'send_packs' || response.response_status === 'have_all_packs') {
          client.write('resource_pack_stack', {
            must_accept: false,
            resource_packs: [],
            game_version: '*',
            experiments: [],
            experiments_previously_used: false,
            editor_pack_types: 0,
          })
          return
        }

        if (response.response_status !== 'completed') return

        client.off('resource_pack_client_response', onResourcePackResponse)
        client.once('request_chunk_radius', () => {
          client.write('transfer', {
            server_address: this.options.ip,
            port: this.options.port,
            reload_world: false,
            gatherings_configuration: undefined,
          })
        })
        sendStartGame(client)
      }

      client.on('resource_pack_client_response', onResourcePackResponse)

    })

  }

  private async createAndPublishSession() {

    await this.updateSession(this.createSessionBody())

    debug(`Created session, name: ${this.session.name}, ID: ${this.options.webRTCNetworkId}`)

    await this.host.rest.setActivity(this.session.name)

    const session = await this.getSession()

    await this.updateSession({ properties: session.properties })

    debug(`Published session, name: ${this.session.name}, ID: ${this.options.webRTCNetworkId}`)

    return session
  }

  private async connectPeers() {

    for (const account of this.options.peers) {

      let peer: Host | null = null

      try {

        peer = new Host(this, account instanceof Authflow ? account : new Authflow(account.username, account.cache, account.options, account.onMsaCode))

        await peer.connect()

        if (!peer.profile || !peer.connectionId) {
          throw Error(`Failed to connect to ${account.username}`)
        }

        debug(`Connected ${peer.profile.gamertag}`)

        const hostAddPeer = await this.host.rest.addXboxFriend(peer.profile.xuid)
          .then(() => null)
          .catch(error => error)

        const peerAddHost = await peer.rest.addXboxFriend(this.host.profile!.xuid)
          .then(() => null)
          .catch(error => error)

        if (hostAddPeer || peerAddHost) {
          if (hostAddPeer) debug(`Failed to add ${peer.profile.gamertag} as a friend - ${hostAddPeer.message}`)
          if (peerAddHost) debug(`Failed to add ${this.host.profile!.gamertag} as a friend - ${peerAddHost.message}`)
          throw Error(`Failed to create friendship between ${this.host.profile!.gamertag} and ${peer.profile.gamertag}`)
        }

        await peer.rest.addConnection(this.session.name, peer.profile.xuid, peer.connectionId, peer.subscriptionId)

        await peer.rest.setActivity(this.session.name)

        this.peers.set(peer.profile.xuid, peer)

      }
      catch (error: any) {
        debug(`Failed to initialise ${account.username} - ${error.message}`)

        if (peer) {
          await peer.disconnect()
            .catch((err) => debug(`Failed to disconnect ${peer?.authflow.username ?? account.username}`, err))
        }
      }

    }
  }

  private async disconnectPeers(name: string) {
    for (const peer of this.peers.values()) {

      await peer.disconnect(name)
        .catch((err) => debug(`Failed to disconnect ${peer.authflow.username}`, err))
    }

    this.peers.clear()
  }

  private supportedConnections(pmsgId: string) {
    return [{
      ConnectionType: 7,
      HostIpAddress: '',
      HostPort: 0,
      NetherNetId: this.options.webRTCNetworkId,
      PmsgId: pmsgId,
    }]
  }

  private createSessionBody(): SessionRequest {

    if (!this.host.profile || !this.host.connectionId) throw new Error('No session owner')
    if (!this.session.pmsgId) throw new Error('No session connection payload id')

    const joinability = JoinabilityConfig[this.options.joinability]

    return {
      properties: {
        system: {
          joinRestriction: joinability.joinRestriction,
          readRestriction: 'followed',
          closed: false,
        },
        custom: {
          hostName: String(this.options.world.hostName),
          worldName: String(this.options.world.name),
          version: String(this.options.world.version),
          MemberCount: Number(this.options.world.memberCount),
          MaxMemberCount: Number(this.options.world.maxMemberCount),
          Joinability: joinability.joinability,
          ownerId: this.host.profile.xuid,
          rakNetGUID: '',
          worldType: 'Survival',
          protocol: SessionConfig.MinecraftProtocolVersion,
          BroadcastSetting: joinability.broadcastSetting,
          OnlineCrossPlatformGame: true,
          CrossPlayDisabled: false,
          TitleId: 0,
          TransportLayer: 2,
          LanGame: true,
          WebRTCNetworkId: this.options.webRTCNetworkId,
          isHardcore: this.options.world.isHardcore,
          isEditorWorld: this.options.world.isEditor,
          nonces: this.session.nonces,
          SupportedConnections: this.supportedConnections(this.session.pmsgId),
        },
      },
      members: {
        me: {
          constants: {
            system: {
              xuid: this.host.profile.xuid,
              initialize: true,
            },
          },
          properties: {
            system: {
              active: true,
              connection: this.host.connectionId,
              subscription: {
                id: this.host.subscriptionId,
                changeTypes: ['everything'],
              },
            },
          },
        },
      },
    }
  }
}

// Export joinability
export { Joinability } from './common/constants'
export type { ThumbnailSource } from './common/thumbnail'
export type { GalleryImage } from './types/gallery'
export { Module }

const Modules = {
  AutoFriendAdd,
  InviteOnMessage,
  RedirectFromRealm,
  AutoFriendAccept,
  UpdateMemberCount,
  ServerFromList,
}

export { Modules }
