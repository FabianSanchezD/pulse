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

Early, but alive. Two Pulse instances discover each other on a shared Space topic over Hyperswarm,
introduce themselves with signed identities, and exchange signed posts and replies — no server
involved at any point. Each installation has a persistent ed25519 identity, and the Pulse Protocol v1
envelope is defined, validated and signed end to end.

**Nothing is persisted yet.** Posts live only in the moment they are sent; durable replicated social
history is the next milestone (Corestore, then Autobase).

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
- **One Space is one Autobase.** Posts are appended to a multi-writer log, replicated by Corestore
  over the swarm, and materialized into a Hyperbee the worker reads the feed from. Every device can
  write; there is no leader and no primary replica.
- **The Space needs no invite.** Its Autobase key is derived from its name, so every device computes
  the same Space independently and two peers that have never met cannot end up on different ones.
- **Public key = identity.** No usernames, no passwords, no auth server. Display names are mutable
  metadata; the short handle is the truth — `fabian · @84ac19`.
- **Presence is derived, never stored.** Who's online comes from live connection state, not history.
- **Nothing arriving from a peer is trusted.** Every event is validated against its type's schema and
  its signature checked against the author key it claims, before anything reaches the screen.

## Quick start

```sh
npm install
npm start
```

## Requirements

- [Node.js][nodejs] (for `npm` and the build tooling)
- [`pear`][pear-docs] — `npx pear`

## Roadmap

~~Peer connectivity~~ → ~~protocol v1 + persistent identity~~ → ~~one replicated Space~~ → real Pear
deployment (`pear install` + OTA) → full-screen TUI → invite-based Spaces → files over Hyperdrive →
multiple Spaces.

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
