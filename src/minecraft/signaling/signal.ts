import type { Authflow } from 'prismarine-auth'
import type { IceServer } from 'nethernet'

import debugFn from 'debug'
import { JSONRPCClient, JSONRPCServer, JSONRPCServerAndClient, TypedJSONRPCClient, TypedJSONRPCServer, TypedJSONRPCServerAndClient } from 'json-rpc-2.0'
import { stringify } from 'json-bigint'
import { randomUUID } from 'crypto'
import { EventEmitter, once } from 'events'
import { Data, ErrorEvent, WebSocket } from 'ws'

import { SignalStructure } from './struct'

const TURN_AUTH_METHOD = 'Signaling_TurnAuth_v1_0'
const RECEIVE_MESSAGE_METHOD = 'Signaling_ReceiveMessage_v1_0'
const DELIVERY_NOTIFICATION_METHOD = 'Signaling_DeliveryNotification_V1_0'
const PING_METHOD = 'System_Ping_v1_0'
const PONG_METHOD = 'System_Pong_v1_0'
const SEND_CLIENT_MESSAGE_METHOD = 'Signaling_SendClientMessage_v1_0'
const WEB_RTC_METHOD = 'Signaling_WebRtc_v1_0'
const CONNECT_ERROR_EVENT = 'connectError'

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

  public ws: WebSocket | null

  public networkId: bigint

  public pmsgId: string | null

  public credentials: IceServer[] | null

  private authflow: Authflow

  private version: string

  private pingInterval: NodeJS.Timeout | null

  private retryCount: number
  private stopped = false

  private rpc: TypedJSONRPCServerAndClient<Methods, Methods>

  constructor(authflow: Authflow, networkId: bigint, version: string) {
    super()

    this.authflow = authflow

    this.networkId = networkId

    this.pmsgId = null

    this.version = version

    this.ws = null

    this.credentials = null

    this.pingInterval = null

    this.retryCount = 0

    const server: TypedJSONRPCServer<Methods> = new JSONRPCServer({
      errorListener: (message) => {
        debug('JSON-RPC server error', message)
      },
    })

    server.addMethod(RECEIVE_MESSAGE_METHOD, (params) => {
      const items = Array.isArray(params) ? params : [params]

      for (const item of items) {

        const parsed = JSON.parse(item.Message) as JsonRpcSignalPayload

        if (parsed.method !== WEB_RTC_METHOD) {
          continue
        }

        const signal = SignalStructure.fromString(parsed.params.message, BigInt(parsed.params.netherNetId), item.From)

        this.emit('signal', signal)
      }

      return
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
      errorListener: (message) => {
        debug('JSON-RPC transport error', message)
      },
    })

  }

  async connect() {
    if (this.ws?.readyState === WebSocket.OPEN) throw new Error('Already connected signaling server')
    await this.init()

    await once(this, 'credentials')
  }

  async destroy(resume = false) {
    if (!resume) {
      this.stopped = true
      if (this.listenerCount('credentials')) this.emitConnectError(new Error('Signalling stopped'))
    }
    this.credentials = null

    debug('Disconnecting from Signal')

    if (this.pingInterval) {
      clearInterval(this.pingInterval)
      this.pingInterval = null
    }

    this.rpc.rejectAllPendingRequests('Signal connection destroyed')

    if (this.ws) {

      this.ws.onmessage = null
      this.ws.onclose = null

      const ws = this.ws
      this.ws = null
      if (ws.readyState !== WebSocket.CLOSED) {
        const closed = new Promise<void>(resolve => ws.once('close', () => resolve()))
        ws.close(1000, 'Normal Closure')
        await closed
      }
      ws.onerror = null
    }

    if (resume && !this.stopped) {
      return this.init()
    }


  }

  async init() {

    const xbl = await this.authflow.getMinecraftBedrockServicesToken({ version: this.version })
    if (this.stopped) throw new Error('Signalling stopped')

    this.pmsgId = parseTokenPmsgId(xbl.mcToken)

    const address = 'wss://signal.franchise.minecraft-services.net/ws/v1.0/messaging/connect'

    debug('Connecting to Signal', address)

    const ws = new WebSocket(address, {
      headers: {
        'Authorization': xbl.mcToken,
        'session-id': randomUUID(),
        'request-id': randomUUID(),
      },
    })

    ws.onopen = () => {
      this.onOpen()
    }

    ws.onclose = (event) => {
      this.onClose(event.code, event.reason)
    }

    ws.onerror = (event) => {
      this.onError(event)
    }

    ws.onmessage = (event) => {
      this.onMessage(event.data)
    }

    this.ws = ws
  }

  onOpen() {
    debug('Signal Connected to Signal')

    void Promise.resolve(this.rpc.timeout(15000).request(TURN_AUTH_METHOD, {}, undefined))
      .then(res => {
        this.credentials = parseTurnServers(res)
        this.retryCount = 0

        this.emit('credentials', this.credentials)
      })
      .catch((error: unknown) => {
        debug('Failed to obtain TURN credentials', error)
        this.emitConnectError(error)
      })


    this.pingInterval = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        void Promise.resolve(this.rpc.timeout(15000).request(PING_METHOD, [], undefined)).catch((err: unknown) => {
          debug('Signal ping failed', err)
        })
      }
    }, 5000)
  }

  onError(err: ErrorEvent) {
    debug('Signal Error', err)
  }

  onClose(code: number, reason: string) {
    debug(`Signal Disconnected with code ${code} and reason ${reason}`)

    if (this.pingInterval) {
      clearInterval(this.pingInterval)
      this.pingInterval = null
    }

    if (code === 1006) {
      debug('Signal Connection Closed Unexpectedly')

      if (this.retryCount < 5) {
        this.retryCount++
        void this.destroy(true).catch((err) => {
          debug('Signal reconnect failed', err)
          this.emitConnectError(err)
        })
      }
      else {
        void this.destroy().catch((err) => {
          debug('Signal destroy failed', err)
        })
        this.emitConnectError(new Error('Signal Connection Closed Unexpectedly'))
      }

      return
    }

    if (!this.credentials) {
      this.emitConnectError(new Error(`Signal connection closed before credentials with code ${code} and reason ${reason}`))
    }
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

  write(signal: SignalStructure) {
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
      toPlayerId: signal.pmsgId,
      messageId: randomUUID(),
      message: innerMessage,
    }

    debug('Sending signal', signal.type)

    void Promise.resolve(this.rpc.timeout(15000).request(SEND_CLIENT_MESSAGE_METHOD, params, undefined)).catch((err: unknown) => {
      debug('Failed to send signal', err)
    })
  }

  private emitConnectError(err: unknown) {
    const error = err instanceof Error ? err : new Error(String(err))

    this.emit(CONNECT_ERROR_EVENT, error)

    if (this.listenerCount('error') > 0) {
      this.emit('error', error)
    }

    return error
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
