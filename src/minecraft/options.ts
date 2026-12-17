import { SessionConfig } from '../common/constants'
import { CompressionAlgorithm } from './transforms/framer'

export const defaultOptions = {
  version: SessionConfig.MinecraftVersion,
  protocolVersion: SessionConfig.MinecraftProtocolVersion,
  compressionAlgorithm: CompressionAlgorithm.Deflate,
  compressionLevel: 7,
  compressionThreshold: 512,
}

export type Options = typeof defaultOptions
