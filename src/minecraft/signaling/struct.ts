import { SignalType } from 'nethernet'

export class SignalStructure {

  type: SignalType

  connectionId: bigint

  data: string

  networkId: bigint

  pmsgId: string

  constructor(type: SignalType, connectionId: bigint, data: string, networkId: bigint, pmsgId: string) {
    this.type = type
    this.connectionId = connectionId
    this.data = data
    this.networkId = networkId
    this.pmsgId = pmsgId
  }

  toString() {
    return `${this.type} ${this.connectionId} ${this.data}`
  }

  static fromString(message: string, networkId: bigint, pmsgId: string) {
    const [type, connectionId, ...data] = message.split(' ')

    const kind = Object.values(SignalType).find(value => value === type)
    if (!kind) throw new Error('Unknown signal type')
    return new this(kind, BigInt(connectionId), data.join(' '), networkId, pmsgId)
  }
}
