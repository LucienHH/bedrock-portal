# BedrockPortal
[![NPM version](https://img.shields.io/npm/v/bedrock-portal.svg)](http://npmjs.com/package/bedrock-portal)
[![Discord](https://img.shields.io/badge/chat-on%20discord-brightgreen.svg)](https://discord.gg/KTyd9HWuBD)

Handles and creates a Minecraft Bedrock game session which will redirect players to the specified server. Join our [Discord](https://discord.com/invite/KTyd9HWuBD) for support.

## Installation
Requires Node.js 24 or newer. WebRTC uses [nethernet](https://github.com/PrismarineJS/node-nethernet) with Werift.

```shell
npm install bedrock-portal
```

### Warning
This package is not meant to be used with your main account. It is meant to be used with alt accounts. If you use this package with your main account, you may be banned from the XSAPI. This package is not affiliated with Mojang or Microsoft.

## Migration

**v2 to v3:** Upgrade to Node.js 24 or newer, then run `npm install bedrock-portal@3`. Existing configurations and built-in modules require no changes. If you use `portal.server` directly, review the [new server implementation](https://github.com/LucienHH/bedrock-portal/blob/main/src/minecraft/server.ts). Custom `onServerConnection` handlers now run after login authentication.

**v1 to v2:** See the [v2 migration guide](docs/migration-v2.md).

## Usage

### BedrockPortal(options)
**Parameters**
- options
  - **ip** - The IP address of the server to redirect players to (required)
  - **port** - The port of the server to redirect players to | default: 19132
  - **mode** - How players reach the server, either `'transfer'` or `'relay'`. See [Relay mode](#relay-mode) | default: 'transfer'
  - **joinability** - The joinability of the session  | default: Joinability.FriendsOfFriends
  - **host** - Either an Authflow instance from [prismarine-auth](https://github.com/PrismarineJS/prismarine-auth#authflow) or an object with the following properties:
    - **username** - The username of the account to use for the session | default: 'BedrockPortal'
    - **cache** - The cache directory to use for the session | default: './'
    - **options** - Options for the Authflow instance from [prismarine-auth](https://github.com/PrismarineJS/prismarine-auth#authflow)
  - **peers** - Additional accounts that should be connected to the session. Each entry can be either an Authflow instance or an object with the same shape as **host**. | default: []
  - **updatePresence** - Whether to update the presence of the authenticated account making it appear as if they are playing Minecraft. Will also update the presence of any connected peers. | default: true
  - **world** - The world config to use for the session. Changes the session card which is displayed in the Minecraft client. (optional)
	  - **hostName** - string
	  - **name** - string
	  - **version** - string
	  - **memberCount** - number
	  - **maxMemberCount** - number
	  - **thumbnail** - string | Buffer - A path to a JPEG file, or the raw JPEG bytes, to show on the session card. See [Set a session thumbnail](#set-a-session-thumbnail)

### Create a session redirect to a server
```js
const { BedrockPortal, Joinability } = require('bedrock-portal');

const main = async () => {
  
  const portal = new BedrockPortal({
    // The server IP & port to redirect players to
    ip: 'your.server.ip',
    port: 19132,

     // The joinability of the session. Joinability.FriendsOfFriends, Joinability.FriendsOnly, Joinability.InviteOnly
    joinability: Joinability.FriendsOfFriends
  });

  await portal.start();
	
  // accepts a player's gamertag or xuid
  await portal.invitePlayer('your_gamertag_or_xuid');

};

main();
```

### Relay mode
By default players join the portal, which then transfers them to the server. With `mode: 'relay'` the portal passes the player's connection request to the server and returns its answer, so they connect straight to it. Consoles on 1.26.70 and newer appear to only accept a transfer to servers with HTTPS signaling and a trusted certificate, which relaying avoids.

```js
const portal = new BedrockPortal({
  ip: 'your.server.ip',
  port: 19132,
  mode: 'relay',
});
```

- The server must support NetherNet, and **port** must be the TCP port of its HTTP(S) signaling. RakNet-only servers need `transfer`.
- Players must be able to reach the addresses the server advertises, so servers behind NAT or in Docker have to advertise a public address.
- HTTPS is tried first, followed by HTTP. If the server uses HTTPS, set **ip** to the hostname its certificate was issued for.
- Players never join the portal, so `ServerFromList` and custom `onServerConnection` handlers aren't supported.

Set `DEBUG=bedrock-portal:relay` to see why a player couldn't be relayed.

> [!NOTE]
> Some servers only accept a connection request sent from the player's own network, and reject relayed ones (often with HTTP 400). Use `transfer` for those servers, or host the portal on the same network as the player.

### Use multiple joinable accounts
```js
const { BedrockPortal, Modules } = require('bedrock-portal')
const { Titles } = require('prismarine-auth')

const main = async () => {
  const portal = new BedrockPortal({
    ip: 'your.server.ip',
    port: 19132,
    peers: [
      { username: 'account1' },
      { username: 'account2' },
    ],
  })

  portal.use(Modules.AutoFriendAdd, {
    inviteOnAdd: true,
  })

  await portal.start()
}

main()
```

### Set a session thumbnail
Shows a custom image on the session card in the Friends tab.

```js
const { BedrockPortal } = require('bedrock-portal')

const main = async () => {
  const portal = new BedrockPortal({
    ip: 'your.server.ip',
    port: 19132,
    world: {
      thumbnail: './thumbnail.jpg', // or a Buffer
    },
  })

  await portal.start()

  // Change it later while the portal is running
  await portal.setThumbnail('./event-thumbnail.jpg')
}

main()
```

- The image is set as the host account's featured gallery image. Other gallery images are not changed.
- Use a 16:9 JPEG, for example 1920x1080.
- If the thumbnail can't be set on start, the portal still starts and emits `thumbnailError`. `portal.setThumbnail()` throws instead.
- `portal.host.rest` also has `getGalleryImages`, `uploadGalleryImage`, `setFeaturedGalleryImage`, `clearFeaturedGalleryImage` and `deleteGalleryImage`.

## Modules

Modules are used to extend the functionality of the BedrockPortal class. **Modules should be initialised before calling the `start` method.**

Modules that operate on Xbox accounts use the primary **host** account and any configured **peers** automatically.

### ServerFormList

Instead of redirecting players to a server, the portal will display a list of servers to join from a form. `#.use(Modules.serverFormList, options);`

Options:
- **form**: Form - The form to display to the player. At the moment only simple forms are supported. (required)
- **timeout**: number - The time in milliseconds before the player is kicked from the session if they don't select a server (default: 60000ms)
- **timeoutMessage**: string - The message to display to the player when they are kicked from the session (default: 'You took too long to select a server!')

The form will be sent to the player when they join the server and every 5 seconds after they clost the form.

```js
const { BedrockPortal, Joinability, Modules } = require('bedrock-portal')

const main = async () => {

  const portal = new BedrockPortal({ ... })

  portal.use(Modules.ServerFromList, {
    form: {
      title: '§l§aServer Form List',
      content: '§7Please select a server to join',
      buttons: [
        { text: '§8Anarchy Server\n§7Click Here§!', ip: 'bedrock.opblocks.com', port: 19132 },
        { text: '§7Creative Server\n§7Click Here§', ip: 'bedrock.opblocks.com', port: 19132 },
        { text: '§6Survival Server\n§7Click Here§!', ip: 'bedrock.opblocks.com', port: 19132 },
      ],
    },
    timeout: 60000,
    timeoutMessage: '§cYou took too long to select a server!',
  })

  await portal.start()
}

main()
```

### RedirectFromRealm

> Requires [bedrock-protocol](https://github.com/PrismarineJS/bedrock-protocol) to be installed. `npm install bedrock-protocol`

Invites players when they join a Realm to the specified server or if they use the chat command. `#.use(Modules.redirectFromRealm, options);`

Options:
- **clientOptions**: ClientOptions - The client options to use when connecting to the Realm. These are passed directly to a [bedrock-protocol createClient](https://github.com/PrismarineJS/bedrock-protocol/blob/master/docs/API.md#becreateclientoptions--client) function. See the documentation for more information. 
- **chatCommand**: object - Options for the chat command
  - **enabled**: boolean - Whether sending the command in chat should trigger an invite (default: true)
  - **message**: string - The message to send in chat to run the command (default: 'invite')
  - **cooldown**: number - The cooldown between being able to send the command in chat (default: 60000ms)

```js
const { BedrockPortal, Modules } = require('bedrock-portal');

const portal = new BedrockPortal({ ... })

portal.use(Modules.RedirectFromRealm, {
  // The client options to use when connecting to the Realm.
  clientOptions: {
    realms: {
      realmInvite: ''
    }
  },
  // Options for the chat command
  chatCommand: {
    // Whether sending the command in chat should trigger an invite (optional - defaults to true)
    enabled: true,
    // The message to send in chat to run the command (optional - defaults to 'invite')
    message: 'invite',
    // The cooldown between being able to send the command in chat (optional - defaults to 60000ms)
    cooldown: 60000,
  }
}
```

### UpdateMemberCount

> Requires [bedrock-protocol](https://github.com/PrismarineJS/bedrock-protocol) to be installed. `npm install bedrock-protocol`

Periodically updates the member count of the session. `#.use(Modules.UpdateMemberCount, options);`

Options:
- **updateInterval**: number - How often to update the member count (default: 60000ms)
- **updateMaxMemberCount**: boolean - Whether to update the max member count (default: true)

```js
const { BedrockPortal, Modules } = require('bedrock-portal');

const portal = new BedrockPortal({ ... })

portal.use(Modules.UpdateMemberCount, {
  updateInterval: 60000,
  updateMaxMemberCount: true,
});
```

### AutoFriendAdd

Automatically adds the account's followers as friends and invites them to the game. `#.use(Modules.autoFriendAdd);`

Options:
- **inviteOnAdd**: boolean - Automatically invites recently added friends to the game (default: false)
- **conditionToMeet**: (player: RawPlayer) => boolean - A function that returns a boolean. If the function returns true, followers will be added as a friend and the friends that don't will be removed (default: () => true)
- **checkInterval**: number - How often to check for friends to add/remove (default: 30000ms)
- **addInterval**: number - How long to wait between adding friends (default: 2000ms)
- **removeInterval**: number - How long to wait between removing friends (default: 2000ms)

```js
const { BedrockPortal, Modules } = require('bedrock-portal');

const portal = new BedrockPortal({ ... })

portal.use(Modules.AutoFriendAdd);

// or

portal.use(Modules.AutoFriendAdd, {
  // When a friend is added, automatically invite them to the game
  inviteOnAdd: true,
  // Only add friends that are online and remove friends that are offline
  conditionToMeet: (player) => player.presenceState === 'Online',
  // How often to check for friends to add/remove (optional - defaults to 30000ms)
  checkInterval: 30000,
  // How long to wait between adding friends (optional - defaults to 2000ms)
  addInterval: 2000,
  // How long to wait between removing friends (optional - defaults to 2000ms)
  removeInterval: 2000,
});
```

### AutoFriendAccept

Automatically accepts friend requests sent to the account. `#.use(Modules.autoFriendAdd);`

Options:
- **inviteOnAdd**: boolean - Automatically invites added friends to the game (default: false)
- **conditionToMeet**: (player: Player) => boolean - If the function returns true then the request will be accepted (default: () => true)

```js
const { BedrockPortal, Modules } = require('bedrock-portal');

const portal = new BedrockPortal({ ... })

portal.use(Modules.AutoFriendAccept);

// or

portal.use(Modules.AutoFriendAccept, {
  // When a friend is added invite them to the game
  inviteOnAdd: true,
  // Only accept friends that have 'elite' in their gamertag
  conditionToMeet: (player) => player.gamertag.includes('elite'),
});
```

### InviteOnMessage

Automatically invites players to the game when they send a message in the chat. `#.use(Modules.inviteOnMessage);`

Options:
- **command**: string - The command to use to invite players (default: 'invite')

```js
const { BedrockPortal, Modules } = require('bedrock-portal');

const portal = new BedrockPortal({ ... })

portal.use(Modules.InviteOnMessage);

// or

portal.use(Modules.InviteOnMessage, {
  // The command to use to invite players (optional - defaults to 'invite')
  command: 'invite'
});
```

## Modules API

Creating a module is easy. You can create a module by extending the `Module` class.

Note: The `stopped` property is set to `true` when the portal is stopped. You can use this to stop the module's loop (if one is present) else the process will not exit.

```js
const { Module } = require('bedrock-portal');

const myModule = class MyModule extends Module {
  constructor() {
    super('myModule', 'Description of my module');
    this.options = {
      option1: true,
    }
  }

  async run(portal) {
    // portal - The BedrockPortal instance

    // Do stuff here
  }

  async stop() {
    super.stop();
    // Do stuff when the module is stopped
  }
}

portal.use(myModule, {
  option1: false,
});

```

## Events

### portal.on('sessionCreated', (session) => void)
Emitted when a session is created.

### portal.on('sessionUpdated', (session) => void)
Emitted when a session is updated.

### portal.on('playerJoin', (player) => void)
Emitted when a player joins the session.

### portal.on('playerLeave', (player) => void)
Emitted when a player leaves the session.


### portal.on('friendAdded', (player) => void)
Emitted when a player is added as a friend. This event is only emitted when the `autoFriendAdd` module is enabled.

### portal.on('friendRemoved', (player) => void)
Emitted when a player is removed as a friend. This event is only emitted when the `autoFriendAdd` module is enabled.

### portal.on('messageReceived', (message) => void)
Emitted when a message is received from a player. This event is only emitted when the `inviteOnMessage` module is enabled.

### portal.on('memberCountUpdate', (memberCount) => void)
Emitted when the member count of the session is updated. This event is only emitted when the `updateMemberCount` module is enabled.

### portal.on('thumbnailUpdated', (image) => void)
Emitted when the session thumbnail has been set. `image` is the featured gallery image: `{ id, url, isFeatured, takenTime, lastModified }`.

### portal.on('thumbnailError', (error) => void)
Emitted when the `world.thumbnail` option couldn't be set while the portal was starting.

## Debugging

You can enable some debugging output using the `DEBUG` enviroment variable. Through node.js, you can add `process.env.DEBUG = 'bedrock-portal*'` at the top of your code.

## License

[MIT](LICENSE)
