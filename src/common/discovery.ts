const MINECRAFT_SERVICES_DISCOVERY_URL = 'https://client.discovery.minecraft-services.net/api/v1.0/discovery/MinecraftPE/builds/'
const FETCH_TIMEOUT_MS = 10_000

type ServiceEnvironment = {
  prod?: {
    issuer?: string
    serviceUri?: string
  }
}

export type ServiceEnvironments = {
  auth?: ServiceEnvironment
  persona?: ServiceEnvironment
  [service: string]: ServiceEnvironment | undefined
}

type DiscoveryResponse = {
  result?: {
    serviceEnvironments?: ServiceEnvironments
  }
}

const discoveries = new Map<number, Promise<ServiceEnvironments>>()

export async function fetchJson<T>(url: URL): Promise<T> {
  let response: Response

  try {
    response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  }
  catch (error) {
    throw new Error(`Failed accessing ${url}: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (!response.ok) {
    throw new Error(`Unexpected HTTP response code accessing ${url}: ${response.status}`)
  }

  return response.json() as Promise<T>
}

async function fetchServiceEnvironments(protocolVersion: number) {
  const discovery = await fetchJson<DiscoveryResponse>(new URL(String(protocolVersion), MINECRAFT_SERVICES_DISCOVERY_URL))
  const environments = discovery.result?.serviceEnvironments
  if (!environments) throw new Error('Discovery response missing service environments')
  return environments
}

/**
 * Returns the Minecraft services environments for a protocol version. Cached per protocol
 * version; a failed lookup is not cached, so the next call tries again.
 */
export function getServiceEnvironments(protocolVersion: number) {
  let environments = discoveries.get(protocolVersion)
  if (!environments) {
    environments = fetchServiceEnvironments(protocolVersion)
    discoveries.set(protocolVersion, environments)
    void environments.catch(() => discoveries.delete(protocolVersion))
  }
  return environments
}
