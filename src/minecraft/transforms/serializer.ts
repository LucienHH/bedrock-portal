import { Compiler, type ProtoDef } from 'protodef'
import protocol from '../protocol'

export function createCodec() {
  const compiler = new Compiler.ProtoDefCompiler()
  // ProtoDef exposes this method at runtime but declares it protected.
  compiler['addTypesToCompile'](protocol.types)
  compiler.addTypes(require('../datatypes/compiler-minecraft'))
  const proto = compiler.compileProtoDefSync()

  return {
    createPacketBuffer: (packet: { name: string, params: Record<string, unknown> }) => proto.createPacketBuffer('mcpe_packet', packet),
    parsePacketBuffer: (buffer: Buffer): ReturnType<ProtoDef['parsePacketBuffer']> => proto.parsePacketBuffer('mcpe_packet', buffer),
    setVariable: (key: string, value: number) => proto.setVariable(key, value),
  }
}
