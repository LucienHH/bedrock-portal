import { Authflow } from 'prismarine-auth'
import { parse, stringify } from 'json-bigint'

import { SessionConfig, MinecraftServices } from './common/constants'

import { RESTPeoplehubGetFriendRequestResponse, RESTPeoplehubResponse } from './types/peoplehub'
import { RESTXblmessageInboxResponse } from './types/xblmessaging'
import { SessionRequest, RESTSessionResponse, SessionHandlePayload } from './types/sessiondirectory'
import { RESTSocialPostBulkFriendRequestResponse } from './types/social'
import { GalleryImage, RESTGalleryResponse, RESTGalleryUploadResponse } from './types/gallery'
import { isXuid } from './common/util'
import { getServiceEnvironments } from './common/discovery'


type RestOptions = {
  headers?: HeadersInit,
  /**
   * The Minecraft version used when requesting Minecraft services tokens.
   * @default SessionConfig.MinecraftVersion
   */
  minecraftVersion?: string,
}

type GalleryUploadOptions = {
  /**
   * Whether the image should be the featured image rather than a showcase image.
   * @default false
   */
  featured?: boolean,
  /**
   * The time the image was taken.
   * @default new Date()
   */
  takenTime?: Date,
}

type FetchJsonInit = RequestInit & {
  contractVersion?: string,
}

export default class Rest {

  public auth: Authflow

  public options: RestOptions

  constructor(authflow: Authflow, options: RestOptions = {}) {
    this.auth = authflow
    this.options = options
  }

  private async fetchJson<T = unknown>(url: string, init: FetchJsonInit = {}) {
    const { contractVersion, headers: requestHeaders, ...requestInit } = init
    const auth = await this.auth.getXboxToken('http://xboxlive.com')

    const headers = new Headers({
      'authorization': `XBL3.0 x=${auth.userHash};${auth.XSTSToken}`,
      'accept-language': 'en-US',
    })

    for (const [key, value] of new Headers(this.options.headers).entries()) {
      headers.set(key, value)
    }

    for (const [key, value] of new Headers(requestHeaders).entries()) {
      headers.set(key, value)
    }

    if (requestInit.body !== undefined && !headers.has('content-type')) {
      headers.set('content-type', 'application/json')
    }

    if (contractVersion) headers.set('x-xbl-contract-version', contractVersion)

    const response = await fetch(url, {
      ...requestInit,
      headers,
    })

    const body = await response.text()

    if (!response.ok) {
      const detail = body ? `: ${body}` : ''
      throw new Error(`Request failed with status ${response.status} ${response.statusText}${detail}`)
    }

    return (body ? parse(body) : undefined) as T
  }

  private async fetchMinecraftServices(url: URL, init: RequestInit = {}) {
    const { headers: requestHeaders, ...requestInit } = init
    const { mcToken } = await this.auth.getMinecraftBedrockServicesToken({ version: this.options.minecraftVersion ?? SessionConfig.MinecraftVersion })

    const headers = new Headers(requestHeaders)
    headers.set('authorization', mcToken)

    const response = await fetch(url, { ...requestInit, headers })

    if (!response.ok) {
      const body = await response.text().catch(() => '')
      const detail = body ? `: ${body}` : ''
      throw new Error(`Request failed with status ${response.status} ${response.statusText}${detail}`)
    }

    return response
  }

  private async galleryUrl(path = '') {
    let base = MinecraftServices.PersonaFallbackUri
    try {
      base = (await getServiceEnvironments(SessionConfig.MinecraftProtocolVersion)).persona?.prod?.serviceUri || base
    }
    catch {
      // Use the fallback persona host.
    }
    return new URL(`${MinecraftServices.GalleryPath}${path}`, base)
  }

  /**
   * Gets the account's gallery images.
   */
  async getGalleryImages(xuid: string): Promise<GalleryImage[]> {
    const response = await this.fetchMinecraftServices(await this.galleryUrl(`/xuid/${xuid}`))
    const body = await response.json() as RESTGalleryResponse
    if (!body.result) throw new Error('Gallery response did not contain a result')
    return body.result.showcasedImages ?? []
  }

  /**
   * Uploads a JPEG to the account's gallery. Uploading an image already in the gallery returns
   * the existing image.
   */
  async uploadGalleryImage(data: Uint8Array, options: GalleryUploadOptions = {}): Promise<GalleryImage> {
    const { featured = false, takenTime = new Date() } = options

    const headers: Record<string, string> = {
      'content-type': 'application/octet-stream',
      'x-ms-showcased-timetaken': formatTakenTime(takenTime),
    }
    if (featured) headers['x-ms-showcased-featured'] = 'true'

    const response = await this.fetchMinecraftServices(await this.galleryUrl(), {
      method: 'POST',
      body: new Uint8Array(data),
      headers,
    })

    if (response.status !== 202) {
      const body = await response.text().catch(() => '')
      throw new Error(`Gallery upload failed with status ${response.status}${body ? `: ${body}` : ''}`)
    }

    const body = await response.json() as RESTGalleryUploadResponse
    return body.result
  }

  /**
   * Makes an image already in the account's gallery the featured image.
   */
  async setFeaturedGalleryImage(id: string) {
    await this.fetchMinecraftServices(await this.galleryUrl(`/featured/${encodeURIComponent(id)}`), { method: 'POST' })
  }

  /**
   * Clears the account's featured image.
   */
  async clearFeaturedGalleryImage() {
    await this.fetchMinecraftServices(await this.galleryUrl('/featured'), { method: 'DELETE' })
  }

  /**
   * Deletes an image from the account's gallery.
   */
  async deleteGalleryImage(id: string) {
    await this.fetchMinecraftServices(await this.galleryUrl(`/${encodeURIComponent(id)}`), { method: 'DELETE' })
  }

  async sendHandle(payload: SessionHandlePayload) {
    return this.fetchJson('https://sessiondirectory.xboxlive.com/handles', {
      method: 'POST',
      body: stringify(payload),
      contractVersion: '107',
    })
  }

  async setActivity(sessionName: string) {
    return this.sendHandle({
      version: 1,
      type: 'activity',
      sessionRef: { scid: SessionConfig.MinecraftSCID, templateName: SessionConfig.MinecraftTemplateName, name: sessionName },
    })
  }

  async sendInvite(sessionName: string, xuid: string) {
    return this.sendHandle({
      version: 1,
      type: 'invite',
      sessionRef: { scid: SessionConfig.MinecraftSCID, templateName: SessionConfig.MinecraftTemplateName, name: sessionName },
      invitedXuid: xuid,
      inviteAttributes: { titleId: SessionConfig.MinecraftTitleID },
    })
  }

  async getSession(sessionName: string) {
    const response = await this.fetchJson<RESTSessionResponse>(`https://sessiondirectory.xboxlive.com/serviceconfigs/${SessionConfig.MinecraftSCID}/sessionTemplates/${SessionConfig.MinecraftTemplateName}/sessions/${sessionName}`, {
      contractVersion: '107',
    })

    return response
  }

  async updateSession(sessionName: string, payload: SessionRequest) {
    const response = await this.fetchJson<RESTSessionResponse>(`https://sessiondirectory.xboxlive.com/serviceconfigs/${SessionConfig.MinecraftSCID}/sessionTemplates/${SessionConfig.MinecraftTemplateName}/sessions/${sessionName}`, {
      method: 'PUT',
      body: stringify(payload),
      contractVersion: '107',
    })

    return response
  }

  async updateMemberCount(sessionName: string, count: number, maxCount?: number) {
    const payload = maxCount ? { MemberCount: count, MaxMemberCount: maxCount } : { MemberCount: count }
    await this.updateSession(sessionName, { properties: { custom: payload } })
  }

  async addConnection(sessionName: string, xuid: string, connectionId: string, subscriptionId: string) {
    const payload: SessionRequest = {
      members: {
        me: {
          constants: { system: { xuid, initialize: true } },
          properties: {
            system: { active: true, connection: connectionId, subscription: { id: subscriptionId, changeTypes: ['everything'] } },
          },
        },
      },
    }

    await this.updateSession(sessionName, payload)
  }

  async updateConnection(sessionName: string, connectionId: string) {
    const payload: SessionRequest = {
      members: { me: { properties: { system: { active: true, connection: connectionId } } } },
    }

    await this.updateSession(sessionName, payload)
  }

  async leaveSession(sessionName: string) {
    await this.updateSession(sessionName, { members: { me: null } })
  }

  async getProfile(input: string) {
    let xuid = input

    if (!isXuid(input)) {
      const target = input === 'me' ? 'me' : `gt(${encodeURIComponent(input)})`
      const response = await this.fetchJson<{ profileUsers: Array<{ id: string }> }>(`https://profile.xboxlive.com/users/${target}/settings`, { contractVersion: '2' })
      xuid = response.profileUsers[0]!.id
    }

    const response = await this.fetchJson<RESTPeoplehubResponse>(`https://peoplehub.xboxlive.com/users/me/people/xuids(${xuid})/decoration/detail,preferredcolor`, { contractVersion: '5' })
    return response.people.shift()!
  }

  async getProfiles(xuids: string[]) {
    const response = await this.fetchJson<RESTPeoplehubResponse>('https://peoplehub.xboxlive.com/users/me/people/batch/decoration/detail,preferredcolor', {
      method: 'POST',
      body: stringify({ xuids }),
      contractVersion: '5',
    })
    return response.people
  }

  async getXboxFriends() {
    const response = await this.fetchJson<RESTPeoplehubResponse>('https://peoplehub.xboxlive.com/users/me/people/social/decoration/detail,preferredColor,follower', { contractVersion: '5' })
    return response.people
  }

  async getXboxFollowers() {
    const response = await this.fetchJson<RESTPeoplehubResponse>('https://peoplehub.xboxlive.com/users/me/people/followers/decoration/detail,preferredColor,follower', { contractVersion: '5' })
    return response.people
  }

  async getFriendRequestsReceived() {
    const response = await this.fetchJson<RESTPeoplehubGetFriendRequestResponse>('https://peoplehub.xboxlive.com/users/me/people/friendrequests(received)/decoration/detail,preferredColor,follower', { contractVersion: '7' })
    return response.people
  }

  async acceptFriendRequests(xuids: string[]) {
    const response = await this.fetchJson<RESTSocialPostBulkFriendRequestResponse>('https://social.xboxlive.com/bulk/users/me/people/friends/v2?method=add', {
      method: 'POST',
      body: stringify({ xuids }),
      contractVersion: '3',
    })
    return response
  }

  async declineFriendRequests(xuids: string[]) {
    const response = await this.fetchJson<RESTSocialPostBulkFriendRequestResponse>('https://social.xboxlive.com/bulk/users/me/people/friends/v2?method=remove', {
      method: 'POST',
      body: stringify({ xuids }),
      contractVersion: '3',
    })
    return response
  }

  async addXboxFriend(xuid: string) {
    await this.fetchJson(`https://social.xboxlive.com/users/me/people/xuid(${xuid})`, {
      method: 'PUT',
      contractVersion: '2',
    })
  }

  async removeXboxFriend(xuid: string) {
    await this.fetchJson(`https://social.xboxlive.com/users/me/people/xuid(${xuid})`, {
      method: 'DELETE',
      contractVersion: '2',
    })
  }

  async getInboxMessages(inbox: 'primary' | 'secondary') {
    const response = await this.fetchJson<RESTXblmessageInboxResponse>(`https://xblmessaging.xboxlive.com/network/xbox/users/me/inbox/${inbox}`, { contractVersion: '1' })
    return response
  }

  async setPresence(xuid: string) {
    await this.fetchJson(`https://userpresence.xboxlive.com/users/xuid(${xuid})/devices/current/titles/current`, {
      method: 'POST',
      body: stringify({ state: 'active' }),
    })
  }

}

const pad = (value: number) => String(value).padStart(2, '0')

/**
 * Formats a date for the `x-ms-showcased-timetaken` header, e.g. `12/19/2026 12:07:43 PM` (UTC).
 */
export function formatTakenTime(date: Date) {
  const hours = date.getUTCHours()
  const hour12 = hours % 12 || 12
  const period = hours < 12 ? 'AM' : 'PM'
  return `${pad(date.getUTCMonth() + 1)}/${pad(date.getUTCDate())}/${date.getUTCFullYear()} ${pad(hour12)}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} ${period}`
}
