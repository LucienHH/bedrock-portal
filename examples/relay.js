process.env.DEBUG = 'bedrock-portal*'

const { BedrockPortal, Joinability } = require('bedrock-portal')

const main = async () => {
  const portal = new BedrockPortal({

    // The server must support NetherNet. If it uses HTTPS, use the hostname its certificate was issued for
    ip: 'geo.hivebedrock.network',

    // The TCP port of the server's HTTP(S) signaling, not its RakNet port
    port: 19132,

    // Players connect straight to the server instead of joining the portal and being transferred
    mode: 'relay',

    joinability: Joinability.FriendsOfFriends,

    world: {
      hostName: 'BedrockPortal',
      name: 'BedrockPortal',
      version: '1.26.70',
      memberCount: 1,
      maxMemberCount: 10,
    },
  })

  // Emits when a player joins the Xbox session, before their connection is relayed to the server
  portal.on('playerJoin', (player) => {
    console.log(`${player.profile.gamertag} joined the session`)
  })

  await portal.start()

  console.log(`Relaying players to ${portal.options.ip}:${portal.options.port} as ${portal.host.profile.gamertag}`)

}

main()
