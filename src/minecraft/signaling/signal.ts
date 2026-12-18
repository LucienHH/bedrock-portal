import type { Authflow } from 'prismarine-auth'
import { type IceServer, SignalStructure, SignalType } from 'nethernet'

import debugFn from 'debug'
import { JSONRPCClient, JSONRPCServer, JSONRPCServerAndClient, TypedJSONRPCClient, TypedJSONRPCServer, TypedJSONRPCServerAndClient } from 'json-rpc-2.0'
import { stringify } from 'json-bigint'
import { randomUUID } from 'crypto'
import { EventEmitter, once } from 'events'
import { Data, WebSocket } from 'ws'

const TURN_AUTH_METHOD = 'Signaling_TurnAuth_v1_0'
const RECEIVE_MESSAGE_METHOD = 'Signaling_ReceiveMessage_v1_0'
const DELIVERY_NOTIFICATION_METHOD = 'Signaling_DeliveryNotification_V1_0'
const PING_METHOD = 'System_Ping_v1_0'
const PONG_METHOD = 'System_Pong_v1_0'
const SEND_CLIENT_MESSAGE_METHOD = 'Signaling_SendClientMessage_v1_0'
const WEB_RTC_METHOD = 'Signaling_WebRtc_v1_0'

type JsonRpcSignalPayload = {
  jsonrpc: string,
  method: string
  params: {
    netherNetId: string
    message: string

  }
}

type TurnAuthResponse = {
  TurnAuthServers?: Array<{
    Urls: string[]
    Username: string
    Password: string
  }>
}

const debug = debugFn('bedrock-portal:signaling')

type Methods = {
  [TURN_AUTH_METHOD]: () => Promise<TurnAuthResponse>
  [RECEIVE_MESSAGE_METHOD]: (params: { From: string, Message: string, Id: string }[]) => void
  [DELIVERY_NOTIFICATION_METHOD]: () => void
  [PING_METHOD]: () => void
  [PONG_METHOD]: () => void
  [SEND_CLIENT_MESSAGE_METHOD]: (params: { toPlayerId: string, messageId: string, message: string }) => void
  [WEB_RTC_METHOD]: (params: { netherNetId: string, message: string }) => void
}

export class Signal extends EventEmitter {

  ws: WebSocket | null = null
  pmsgId: string | null = null
  credentials: IceServer[] | null = null
  private pingInterval?: NodeJS.Timeout
  private lastMessageAt = 0

  private retryCount = 0
  private stopped = false
  private connectedOnce = false
  private retryTimer?: NodeJS.Timeout

  private rpc: TypedJSONRPCServerAndClient<Methods, Methods>

  constructor(private authflow: Authflow, readonly networkId: bigint, private version: string) {
    super()

    const server: TypedJSONRPCServer<Methods> = new JSONRPCServer({
      errorListener: message => debug('JSON-RPC server error', message),
    })

    server.addMethod(RECEIVE_MESSAGE_METHOD, (params) => {
      for (const item of Array.isArray(params) ? params : [params]) {
        const parsed = JSON.parse(item.Message) as JsonRpcSignalPayload
        if (parsed.method !== WEB_RTC_METHOD) continue

        const { message, netherNetId } = parsed.params
        if (typeof netherNetId !== 'string' || !netherNetId || typeof item.From !== 'string' || !item.From) throw new Error('Missing signal sender')
        const signal = SignalStructure.fromString(message)
        if (!Object.values(SignalType).includes(signal.type)) throw new Error('Unknown signal type')
        this.emit('signal', signal, netherNetId, item.From)
      }
    })

    server.addMethod(PING_METHOD, () => { })
    server.addMethod(PONG_METHOD, () => { })
    server.addMethod(DELIVERY_NOTIFICATION_METHOD, () => { })

    const client: TypedJSONRPCClient<Methods> = new JSONRPCClient(async (payload) => {
      if (this.ws?.readyState !== WebSocket.OPEN) {
        throw new Error('WebSocket not connected')
      }

      this.ws.send(stringify(payload))
    }, () => randomUUID())

    this.rpc = new JSONRPCServerAndClient(server, client, {
      errorListener: message => debug('JSON-RPC transport error', message),
    })

  }

  async connect() {
    if (this.ws?.readyState === WebSocket.OPEN) throw new Error('Already connected signaling server')
    await this.init()

    await once(this, 'credentials')
  }

  async destroy() {
    clearTimeout(this.retryTimer)
    this.stopped = true
    if (!this.connectedOnce && this.listenerCount('error')) this.emit('error', new Error('Signalling stopped'))
    debug('Disconnecting from Signal')
    const ws = this.ws
    this.reset()
    if (!ws) return
    ws.onmessage = ws.onclose = ws.onopen = null
    if (ws.readyState !== WebSocket.CLOSED) {
      const closed = new Promise<void>(resolve => ws.once('close', () => resolve()))
      ws.close(1000, 'Normal Closure')
      await closed
    }
    ws.onerror = null
  }

  private reset() {
    clearInterval(this.pingInterval)
    this.ws = null
    this.credentials = null
    this.rpc.rejectAllPendingRequests('Signalling disconnected')
  }

  async init() {

    const xbl = await this.authflow.getMinecraftBedrockServicesToken({ version: this.version })
    if (this.stopped) throw new Error('Signalling stopped')

    this.pmsgId = parseTokenPmsgId(xbl.mcToken)

    const address = 'wss://signal.franchise.minecraft-services.net/ws/v1.0/messaging/connect'

    debug('Connecting to Signal', address)

    const ws = new WebSocket(address, {
      handshakeTimeout: 15000,
      headers: {
        'Authorization': xbl.mcToken,
        'session-id': randomUUID(),
        'request-id': randomUUID(),
      },
    })

    ws.onopen = () => this.onOpen()
    ws.onclose = event => this.onClose(event.code, event.reason)
    ws.onerror = event => debug('Signal error', event.message)

    ws.onmessage = (event) => {
      this.lastMessageAt = Date.now()
      this.onMessage(event.data)
    }

    this.ws = ws
  }

  onOpen() {
    const ws = this.ws
    if (!ws || this.stopped) return
    this.lastMessageAt = Date.now()
    debug('Signal Connected to Signal')

    void Promise.resolve(this.rpc.timeout(15000).request(TURN_AUTH_METHOD, {}, undefined))
      .then(res => {
        if (this.ws !== ws) return
        this.credentials = parseTurnServers(res)
        this.connectedOnce = true
        this.retryCount = 0

        this.emit('credentials', this.credentials)
      })
      .catch((error: unknown) => {
        if (this.ws !== ws) return
        debug('Failed to obtain TURN credentials', error)
        ws.terminate()
      })


    this.pingInterval = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return
      // A standalone System_Pong is also a heartbeat, even without an RPC result.
      if (Date.now() - this.lastMessageAt > 30_000) return ws.terminate()
      ws.send(JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: PING_METHOD, params: [] }))
    }, 5000)
  }

  onClose(code: number, reason: string) {
    debug(`Signal Disconnected with code ${code} and reason ${reason}`)

    if (this.stopped) return
    this.reset()
    this.retry(new Error(`Signalling closed with code ${code}: ${reason}`))
  }

  private retry(error: unknown) {
    if (this.stopped) return
    if (this.retryCount >= 5 && !this.connectedOnce) {
      this.emit('error', error)
      return
    }
    const delay = Math.min(30_000, 1000 * 2 ** this.retryCount++)
    debug(`Reconnecting signalling in ${delay}ms`, error)
    this.retryTimer = setTimeout(() => {
      void this.init().catch(err => this.retry(err))
    }, delay)
  }

  onMessage(res: Data) {

    if (typeof res !== 'string') return debug('Received non-string message', res)

    let message: unknown

    try {
      message = JSON.parse(res)
    }
    catch (err) {
      return debug('Received invalid JSON-RPC message', err)
    }

    void this.rpc.receiveAndSend(message, undefined, undefined).catch((err) => {
      debug('Failed to handle JSON-RPC message', err)
    })

  }

  write(pmsgId: string, signal: SignalStructure) {
    if (this.ws?.readyState !== WebSocket.OPEN) throw new Error('WebSocket not connected')

    const innerMessage = JSON.stringify({
      jsonrpc: '2.0',
      method: WEB_RTC_METHOD,
      params: {
        netherNetId: this.networkId.toString(),
        message: signal.toString(),
      },
    })

    const params = {
      toPlayerId: pmsgId,
      messageId: randomUUID(),
      message: innerMessage,
    }

    debug('Sending signal', signal.type)

    void Promise.resolve(this.rpc.timeout(15000).request(SEND_CLIENT_MESSAGE_METHOD, params, undefined)).catch((err: unknown) => {
      debug('Failed to send signal', err)
    })
  }

}

function parseTurnServers(data: TurnAuthResponse) {
  const servers: IceServer[] = []

  if (!data.TurnAuthServers) return servers

  for (const server of data.TurnAuthServers) {
    if (!server.Urls) continue

    for (const url of server.Urls) {
      const match = url.match(/^(stun|turn|turns):(?:\/\/)?(\[[^\]]+\]|[^:?]+)(?::(\d+))?(?:\?([^#]*))?$/i)
      if (!match) continue

      servers.push({
        urls: url.replace('://', ':'),
        username: server.Username,
        credential: server.Password,
      })
    }
  }

  return servers
}

function parseTokenPmsgId(token: string) {
  const jwt = token.split(' ')[1]

  if (!jwt) {
    return null
  }

  const [, payload] = jwt.split('.')

  if (!payload) {
    return null
  }

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { pmid?: unknown }

    return typeof parsed.pmid === 'string' ? parsed.pmid : null
  }
  catch {
    return null
  }
}
