# Pulse

> The local social network.
>
> No accounts. No servers. Peer-to-peer.

Pulse is a local-first, peer-to-peer social network for **physical** communities — hackathons,
conferences, campuses, coworking spaces, meetups. People in the same place join a **Space** and share
a feed: posts, replies, who's here right now, and eventually files.

There is no application backend. No database, no account server, no API, no WebSocket service, no
cloud. The devices in the room collectively _are_ the network.

Pulse is a standalone terminal application built on [Pear][pear-docs] and [Bare][bare], deployed
peer-to-peer and updated peer-to-peer.

## Status

Early. The foundation is in place — Pear/Bare template verified, Pulse metadata configured,
standalone binary building and launching, OTA updater wired. **The social network itself is not
implemented yet.** Next up is Hyperswarm peer connectivity.

See [DEVELOPMENT.md](DEVELOPMENT.md) for build, run and deployment instructions.

## How it works

Pulse is built on the `main` variant of [`hello-pear-bare`][hello-pear-bare]: a foreground terminal
process that starts a Bare worker and talks to it over framed IPC. The worker is a local backend — it
owns networking, storage, identity and the Pear OTA updater, so the interface never touches a socket.

```
   Pulse TUI  (bin.mjs)          feed · input · spaces · people
        |
       IPC                       framed-stream over PearRuntime.run
        |
   Bare worker  (workers/main.js)
        |                        identity · Hyperswarm · Corestore
        |                        Autobase · Pulse protocol · updater
     P2P swarm
        |
   +----+----+----+
   |         |    |
 Peer A   Peer B  Peer C
```

Design commitments:

- **Append-only events, not database rows.** Every social fact (`post:create`, `post:reply`,
  `profile:update`, …) is an immutable event carrying a protocol version, so peers on different
  versions stay compatible.
- **Public key = identity.** No usernames, no passwords, no auth server. Display names are mutable
  metadata; the short handle is the truth — `fabian · @84ac19`.
- **Presence is derived, never stored.** Who's online comes from live connection state, not history.

## Quick start

```sh
npm install
npm start
```

## Requirements

- [Node.js][nodejs] (for `npm` and the build tooling)
- [`pear`][pear-docs] — `npx pear`

## Roadmap

Peer connectivity → persistent identity → one replicated Space → full-screen TUI → presence →
replies → files over Hyperdrive → multiple Spaces.

Deliberately out of scope: followers, algorithmic feeds, OAuth, tokens, mobile, web dashboards, and
anything centralized.

## Credits

Built on [`hello-pear-bare`][hello-pear-bare] and the [Holepunch][holepunch] stack — Bare,
Hyperswarm, HyperDHT, Corestore, Hypercore, Autobase, Hyperdrive. Licensed Apache-2.0; see
[NOTICE](NOTICE) for upstream attribution.

<!-- Reference Links -->

[pear-docs]: https://docs.pears.com
[bare]: https://github.com/holepunchto/bare
[hello-pear-bare]: https://github.com/holepunchto/hello-pear-bare
[holepunch]: https://holepunch.to
[nodejs]: https://nodejs.org
