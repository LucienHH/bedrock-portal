process.env.DEBUG = 'bedrock-portal*'

const { BedrockPortal, Joinability } = require('bedrock-portal')

const main = async () => {
  const portal = new BedrockPortal({
    ip: 'geo.hivebedrock.network',
    port: 19132,
    joinability: Joinability.FriendsOfFriends,
    world: {
      hostName: 'BedrockPortal',
      name: 'BedrockPortal',
      version: '1.21.70',
      // A 16:9 JPEG
      thumbnail: './thumbnail.jpg',
    },
  })

  portal.on('thumbnailUpdated', (image) => {
    console.log(`Thumbnail set as featured gallery image ${image.id}`)
  })

  portal.on('thumbnailError', (error) => {
    console.error('Failed to set thumbnail', error)
  })

  await portal.start()

  console.log(`Portal started on ${portal.options.webRTCNetworkId} as ${portal.host.profile.gamertag}`)
}

main()
