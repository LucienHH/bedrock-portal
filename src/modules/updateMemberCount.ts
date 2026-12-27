import { BedrockPortal } from '..'

import Module from '../classes/Module'

export default class UpdateMemberCount extends Module {

  private interval?: NodeJS.Timeout

  public options: {
    /**
      * How often to update the member count
      * @default 60000
    */
    updateInterval: number,
    /**
      * Whether to update the max member count
      * @default true
    */
    updateMaxMemberCount: boolean,
  }

  constructor(portal: BedrockPortal) {
    super(portal, 'updateMemberCount', 'Periodically updates the member count of the session to the amount of players online')
    this.options = {
      updateInterval: 60000,
      updateMaxMemberCount: true,
    }
  }

  private async getStatus() {
    const { ip, port } = this.portal.options
    const authority = `${ip.includes(':') ? `[${ip}]` : ip}:${port}`

    for (const scheme of ['https', 'http']) {
      try {
        const response = await fetch(`${scheme}://${authority}/v1/join`, { signal: AbortSignal.timeout(5000) })
        if (!response.ok) continue

        const info = await response.json() as Record<string, unknown>
        const online = Number(info.players ?? info.playerCount)
        const max = Number(info.maxPlayers)
        if (Number.isFinite(online) && Number.isFinite(max)) return { online, max }
      }
      catch (error: any) {
        this.debug(`No ${scheme} status from ${authority} - ${error.message}`)
      }
    }

    throw new Error(`No NetherNet status from ${authority}`)
  }

  async run() {

    let cycle = 0

    const session = this.portal.session
    this.interval = setInterval(async () => {
      try {
        const { online, max } = await this.getStatus()
        if (this.stopped || this.portal.session !== session) return

        this.debug(`Updating member count to ${online} / ${max}`)

        await this.portal.updateMemberCount(online, this.options.updateMaxMemberCount ? max : undefined)

        this.portal.emit('memberCountUpdate', { online, max, cycle })
      }
      catch (error: any) {
        this.debug(`Error updating member count - ${error.message}`, error)
      }
      cycle++
    }, this.options.updateInterval)

  }

  async stop() {
    clearInterval(this.interval)
    await super.stop()
  }
}
