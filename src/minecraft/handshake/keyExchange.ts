import { generateKeyPairSync } from 'node:crypto'
import { SignJWT } from 'jose'

export function createHandshakeToken() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
  const x5u = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  return new SignJWT({ salt: Buffer.from('🧂').toString('base64'), signedToken: x5u })
    .setProtectedHeader({ x5u, alg: 'ES384' })
    .setIssuedAt()
    .sign(privateKey)
}
