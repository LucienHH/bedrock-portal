import crypto from 'crypto'
import { CompactSign, flattenedVerify, jwtVerify, JWTPayload, SignJWT } from 'jose'
import { getAuthorizationVerifier } from '../handshake/authorizationKeys'

type IdentityData = {
  assertion?: string
  idp?: {
    domain?: string
    protocol?: string
  }
}

type IdentityAssertion = {
  fingerprints?: string
  token?: string
}

type IdentityToken = {
  cpk?: string
  clientPublicKey?: string
  xid?: string
}

export type ServerIdentity = {
  privateKey: crypto.KeyObject
  publicKey: string
}

export function createServerIdentity(privateKey = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey): ServerIdentity {
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails?.namedCurve !== 'secp384r1') {
    throw new Error('Server identity requires a P-384 private key')
  }
  const publicKey = crypto.createPublicKey(privateKey)
  return {
    privateKey,
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  }
}

export async function signServerIdentity(sdp: string, identity: ServerIdentity) {
  const now = Math.floor(Date.now() / 1000)
  const token = await new SignJWT({ cpk: identity.publicKey })
    .setProtectedHeader({ alg: 'ES384', x5u: identity.publicKey })
    .setIssuedAt(now)
    .setExpirationTime(now + 60)
    .sign(identity.privateKey)

  const signedFingerprints = await new CompactSign(fingerprintPayload(sdp))
    .setProtectedHeader({ alg: 'ES384' })
    .sign(identity.privateKey)
  const [protectedHeader, , signature] = signedFingerprints.split('.')
  const fingerprints = `${protectedHeader}..${signature}`
  const value = Buffer.from(JSON.stringify({
    assertion: JSON.stringify({ fingerprints, token }),
    idp: { domain: 'self', protocol: 'default' },
  })).toString('base64')

  return addSessionAttribute(sdp, `a=identity:${value}`)
}

export async function verifyMultiplayerToken<T extends JWTPayload>(token: string, protocolVersion: number) {
  const { issuer, keys } = await getAuthorizationVerifier(protocolVersion)
  const { payload } = await jwtVerify<T>(token.replace(/^MCToken\s+/i, '').trim(), keys, {
    algorithms: ['RS256'],
    issuer,
    audience: 'api://auth-minecraft-services/multiplayer',
    requiredClaims: ['exp'],
    clockTolerance: 60,
  })
  return payload
}

export async function verifyIdentity(sdp: string, protocolVersion: number) {
  const attributes = sdp.match(/^a=identity:.*$/gm) ?? []
  if (attributes.length > 1) throw new Error('Multiple SDP identity assertions')
  const identityValue = attributes[0]?.slice('a=identity:'.length).trim()
  if (!identityValue) throw new Error('Missing SDP identity assertion')

  const identity = parseJson<IdentityData>(Buffer.from(identityValue, 'base64').toString('utf8'), 'identity assertion')
  if (!identity.assertion || typeof identity.idp?.domain !== 'string' || identity.idp.protocol !== 'default') {
    throw new Error('Malformed SDP identity assertion')
  }

  const assertion = parseJson<IdentityAssertion>(identity.assertion, 'identity assertion payload')
  if (!assertion.fingerprints || !assertion.token) {
    throw new Error('Incomplete SDP identity assertion')
  }

  const token = await verifyMultiplayerToken<IdentityToken>(assertion.token, protocolVersion)
  const key = token.cpk ?? token.clientPublicKey
  if (typeof key !== 'string') throw new Error('Identity token missing client public key')
  const publicKey = parsePublicKey(key)
  await verifyDetachedSignature(assertion.fingerprints, fingerprintPayload(sdp), publicKey)
  return {
    peerPublicKey: publicKey.export({ format: 'der', type: 'spki' }),
    xuid: token.xid,
    sdp: sdp.replace(/^a=identity:.*(?:\r?\n|$)/m, ''),
  }
}

export function publicKeysEqual(encodedKey: string, expectedKey: Buffer) {
  return parsePublicKey(encodedKey).export({ format: 'der', type: 'spki' }).equals(expectedKey)
}

async function verifyDetachedSignature(compact: string, payload: Buffer, publicKey: crypto.KeyObject) {
  const parts = compact.split('.')
  if (parts.length !== 3 || parts[1] !== '') throw new Error('Malformed detached fingerprint signature')

  await flattenedVerify({
    protected: parts[0],
    payload: payload.toString('base64url'),
    signature: parts[2],
  }, publicKey, { algorithms: ['ES384'] })
}

function fingerprintPayload(sdp: string) {
  const fingerprint = sdp.split(/\r?\n/).filter(line => line.startsWith('a=fingerprint:')).map(line => {
    const match = /^a=fingerprint:(\S+)\s+(\S+)\s*$/.exec(line)
    if (!match) throw new Error('Malformed SDP fingerprint')
    return { algorithm: match[1], digest: match[2] }
  })
  if (!fingerprint.length) throw new Error('Missing SDP fingerprint')
  return Buffer.from(JSON.stringify({ fingerprint }))
}

function addSessionAttribute(sdp: string, attribute: string) {
  const lineEnding = sdp.includes('\r\n') ? '\r\n' : '\n'
  const lines = sdp.split(lineEnding)
  const mediaIndex = lines.findIndex(line => line.startsWith('m='))
  if (mediaIndex === -1) throw new Error('SDP has no media description')

  lines.splice(mediaIndex, 0, attribute)
  return lines.join(lineEnding)
}

function parsePublicKey(encodedKey: string) {
  const publicKey = crypto.createPublicKey({ key: Buffer.from(encodedKey, 'base64'), format: 'der', type: 'spki' })
  if (publicKey.asymmetricKeyType !== 'ec' || publicKey.asymmetricKeyDetails?.namedCurve !== 'secp384r1') {
    throw new Error('Client public key must use the P-384 curve')
  }
  return publicKey
}

function parseJson<T>(value: string, name: string) {
  try {
    return JSON.parse(value) as T
  }
  catch {
    throw new Error(`Malformed ${name}`)
  }
}
