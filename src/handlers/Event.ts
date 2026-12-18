import debugFn from 'debug'
import { EventResponse } from 'xbox-rta'

import { BedrockPortal } from '..'

import Player from '../classes/Player'

const debug = debugFn('bedrock-portal')

export default async (portal: BedrockPortal, event: EventResponse) => {

  if (!(event.data as { ncid?: string } | null)?.ncid) return
  const current = portal.session

  portal.emit('rtaEvent', event)

  const session = await portal.syncSessionNonces()
  if (portal.session !== current) return
  const nonces = current.nonces

  portal.emit('sessionUpdated', session)

  debug('Session updated', current.name, session.changeNumber)

  const sessionMembers = Object.values(session.members).filter(member => member.constants.system.xuid !== portal.host?.profile?.xuid)

  const xuids = sessionMembers.map(e => e.constants.system.xuid)

  const profiles = xuids.length ? await portal.host.rest.getProfiles(xuids).catch(() => []) : []
  if (portal.session !== current || portal.session.nonces !== nonces) return

  const players = sessionMembers.map(sessionMember => {
    const xuid = sessionMember.constants.system.xuid
    const player = new Player(profiles.find(p => p.xuid === xuid) ?? null, sessionMember)
    player.profile.xuid = xuid
    return player
  })

  for (const player of players) {
    const xuid = 'xuid' in player.profile ? player.profile.xuid : undefined

    if (!xuid) continue

    if (!portal.players.has(xuid)) { portal.emit('playerJoin', player) }
  }

  for (const [xuid, player] of portal.players) {
    if (!players.find(p => p.profile.xuid === xuid)) { portal.emit('playerLeave', player) }
  }

  portal.players = new Map(players.map(p => [p.profile.xuid!, p]))

}
