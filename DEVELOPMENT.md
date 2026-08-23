# Pulse — Development & Deployment

Pulse is a standalone Bare CLI built on the [`hello-pear-bare`](https://github.com/holepunchto/hello-pear-bare)
`main` variant: a foreground process that starts a Bare worker via `PearRuntime.run(...)` and talks to
it over framed IPC. The worker owns networking, storage and the Pear OTA updater.

```
bin.mjs  (foreground CLI/TUI)
   |  framed IPC  (app.js  <->  FramedStream)
workers/main.js  (Bare worker: pear-runtime + Hyperswarm + Corestore + identity)
   |
workers/network.js   Space topic, protomux channel, signed event send/receive
lib/protocol.js      Pulse Protocol v1: envelope, canonical signing bytes, validation
lib/identity.js      ed25519 key pair, persistence, fingerprint, sign/verify
```

The secret key never leaves the worker. `lib/protocol.js` is pure and has no networking or storage
dependency, which is why the foreground can import it too — it re-sanitises peer text at render
time.

> Pear/Bare is not Node.js. There is no `Pear` global in this variant — the API is the embeddable
> `pear-runtime` module (`PearRuntime.run`). Use `bare-*` packages, not Node built-ins.

---

## 1. Development start command

```sh
npm install
npm start                       # => bare bin.mjs --no-updates
```

`--no-updates` is the development default so an OTA update never swaps the binary mid-iteration.
To exercise the updater locally:

```sh
npm start -- --updates
```

Flags:

| Flag                 | Purpose                                                                    |
| -------------------- | -------------------------------------------------------------------------- |
| `--storage <dir>`    | isolated storage — **required** when running two instances on one machine  |
| `--name <name>`      | display name to use when creating an identity (skips the first-run prompt) |
| `--reset-identity`   | delete this installation's identity and mint a new one                     |
| `--no-updates`       | disable OTA updates for this run                                           |
| `--version` `--help` |                                                                            |

Expected first-run output:

```
PULSE
The local social network.

v0.0.0-rc.0 · development mode

Updates: disabled
Storage: /Users/you/Library/Application Support/Pulse-dev
PULSE DEV · type a message and press enter, /help for commands, Ctrl+C to quit

No Pulse identity found. Create identity.
Display name > fabian
[identity] created fabian · @84ac19
[network] joined dev space pulse-dev-space-v1
[network] topic 59a4641cbf385dab...
```

On every later launch the first identity line reads `[identity] you are fabian · @84ac19` — the same
fingerprint, because the key is loaded rather than generated. `--name` is only consulted when there is
no identity on disk; it never renames an existing one.

In-app commands: `/whoami`, `/peers`, `/reply <id> <text>`, `/help`, `/quit`. Anything else you type
is broadcast as a signed `post:create`.

> All worker output travels over the IPC channel as structured messages (`app.js._onmessage`), so
> nothing races the foreground's stdout. That is a prerequisite for the full-screen TUI.

---

## 2. How to generate the Pear upgrade link

```sh
pear touch
```

This mints a new random `pear://` project link. **This has already been done for Pulse — do not run it
again.** Regenerating the link orphans every already-installed copy, which would break OTA updates for
anyone who installed the old link.

---

## 3. Where the `pear://` upgrade link is configured

Top-level `upgrade` field in `package.json` (this variant has no `pear` field):

```json
{
  "version": "0.0.0-rc.1",
  "upgrade": "pear://dhur8r47grcknqxdpqke7yu9h61jpoo4ih4x4qj3wbscg6shqg4o"
}
```

`bin.mjs` reads it and passes it to `PearRuntime` in the worker. If it still held the
`pear://<YOUR_KEY_HERE>` placeholder, startup would fail with `INVALID_URL`.

---

## 4. Standalone build command

```sh
npm run make                    # auto-detects host, delegates to make:<platform>-<arch>
```

Or explicitly: `npm run make:darwin-arm64` | `make:darwin-x64` | `make:linux-arm64` |
`make:linux-x64` | `make:win32-arm64` | `make:win32-x64`.

Each runs `bare-build --name pulse --standalone --host <host> --out ./out/<host> bin.mjs`.

> **The `--name` must match the `name` that `bin.mjs` passes to `PearRuntime`.** The updater mirrors
> `/by-arch/<host>/app/<name>` to swap the binary, so a mismatch is a **silent** OTA failure that
> only surfaces at demo time.
>
> `bare-build` runs `--name` through a kebab-case + `toLowerCase()` identifier function on every
> platform, so the executable is always `pulse` no matter how the flag is cased. `pear build` and
> `pear install` then require that same identifier, which is why `package.json` carries no
> `productName` and `pulse` is the one name used everywhere. See RELEASE.md §1.

---

## 5. Binary output path

```
out/<platform>-<arch>/pulse          (pulse.exe on Windows)
```

Verified on this machine: `out/darwin-arm64/pulse` — Mach-O 64-bit executable arm64, 80,833,712
bytes, linked against only `libSystem.B.dylib` and `CoreFoundation`. Launched under
`env -i PATH=/usr/bin:/bin` from outside the repo it started, created an identity and replicated
posts with a development peer — no Node, no npm, no Bare CLI, no source checkout.

All six targets (`darwin`/`linux`/`win32` × `arm64`/`x64`) cross-build from macOS arm64.

The standalone binary takes the non-dev path: persistent storage under the OS app-data dir and OTA
updates **enabled** by default. It reports `standalone` instead of `development mode`.

---

## 6. Release, seeding, install and OTA

All of it — `pear build`, `pear stage`, `pear seed`, `pear install`, the OTA lifecycle, the judging
checklist and the known risks — lives in **[RELEASE.md](RELEASE.md)**. It is a runbook of commands
that have actually been run, so it is the single source of truth for shipping and is not duplicated
here.

The short version:

```sh
npm version prerelease                                   # updater compares versions
npm run make                                             # standalone binaries -> out/<host>/
pear build --package=package.json --<host>-app … --target out/build
pear stage --dry-run pear://dhur8… ./out/build           # read every line of the diff
pear stage           pear://dhur8… ./out/build
caffeinate -dimsu pear seed pear://dhur8…                # must stay running
```

Three things that are easy to get wrong and expensive to discover late:

- **`package.json` has no `productName`, deliberately.** `bare-build` always emits a lowercase
  `pulse`, and `pear build` requires the artifact basename to equal `productName ?? name`. A
  display-form `productName` fails the build on Linux and, worse, can pass on a case-insensitive
  filesystem while leaving OTA silently broken. See RELEASE.md §1.
- **Seeding is a live requirement.** Installed copies join the updater drive as client-only and never
  reseed, so if every `pear seed` is offline nobody can install or update.
- **Install and OTA cannot be tested on the staging machine.** A same-host `pear install` times out
  even with a healthy announced seeder. Always verify from a second machine. RELEASE.md §7.

## 7. Pulse Protocol v1 & identity

### Envelope

Every social fact is one immutable event. `protocol` is checked before anything else, so a future
version is rejected as `unsupported-protocol` rather than misread.

```js
{
  protocol: 1,
  id: '<32 hex chars>',        // 16 random bytes, per-event
  type: 'peer:hello' | 'space:writer' | 'post:create' | 'post:reply',
  author: '<64 hex chars>',    // ed25519 public key = the Pulse identity
  createdAt: 1755900000000,    // ms epoch
  payload: { ... },            // shape fixed per type
  signature: '<128 hex chars>' // ed25519 detached, NOT part of the signed bytes
}
```

| type           | payload                  | limits                                       |
| -------------- | ------------------------ | -------------------------------------------- |
| `peer:hello`   | `displayName, publicKey` | 1–32 chars; `publicKey` must equal `author`  |
| `space:writer` | `writerKey, displayName` | `writerKey` is a 64-hex Autobase core key    |
| `post:create`  | `text`                   | 1–500 chars                                  |
| `post:reply`   | `parentId, text`         | `parentId` is a 32-hex event id; 1–500 chars |

The ordered field list in `TYPES` (lib/protocol.js) is the single source of truth for both the payload
shape and the canonical signing order, so the two cannot drift apart.

### What gets signed

Never `JSON.stringify`. Key order in a JSON object is an implementation detail, and a signature over a
nondeterministic serialisation is a signature over nothing. Instead every event is rendered to a
length-prefixed byte string, which makes the encoding injective:

```
pulse:event:v1 \n 1 \n <id> \n <type> \n <author> \n <createdAt> \n
<field count> \n
<utf8 byteLength>:<value> \n     once per field, in declared order
```

`pulse:event:v1` is domain separation. Unknown payload keys are dropped during normalisation, so they
are never signed and a peer padding a valid event cannot invalidate it.

Text is sanitised **before** signing and sanitisation is idempotent, so the sender and the receiver
derive identical bytes. A peer that signs clean text but puts raw escapes on the wire fails
verification — the tampering is caught, not rendered.

### Identity

`loadOrCreateIdentity()` / `getPublicIdentity()` / `getFingerprint()` / `sign()` / `verify()` in
`lib/identity.js`. ed25519 via `hypercore-crypto` (sodium-universal) — the Bare-compatible primitive
in this stack; `node:crypto` does not exist here.

Stored at `<storage>/identity.json`, mode `0600`, written temp-then-rename so a crash cannot truncate
a key. `<storage>` is `bare-storage.persistent()/Pulse` (`Pulse-dev` in development), never the
repository, and the OTA updater swaps the binary and not the storage directory — so identity survives
restart, reinstall and update. A corrupt or version-mismatched file is refused with an error rather
than silently replaced, because the alternative is destroying a key.

The public key is the identity; `displayName` is metadata and is explicitly not unique. `@84ac19` is
the first 6 hex characters of the public key — a human disambiguator, never a security boundary.

### Rejections

Concise warning to the log, event dropped, worker unaffected:

`not-an-object` · `unsupported-protocol` · `unknown-type` · `bad-id` · `bad-author` ·
`bad-created-at` · `created-at-in-future` · `bad-signature-format` · `payload-not-an-object` ·
`<field>:not-a-string` · `<field>:empty` · `<field>:too-long` · `<field>:absurdly-long` ·
`publicKey:author-mismatch` · `invalid-signature` · `unexpected-type` · `identity-changed`

`created-at-in-future` is separate from `bad-created-at` on purpose. It is the only rejection that
depends on the wall clock, and it is therefore the only one that is **not** applied when replaying
the Autobase log — see "Determinism" below.

---

## 8. Persistent social state: Corestore + Autobase

```
                    Pulse foreground
                          |
                  IPC (framed JSON)
                          |
                    Bare worker
                          |
              +-----------+-----------+
              |                       |
         Hyperswarm               Corestore
              |                       |
              +---- replication ------+
                                      |
                                  Autobase
                                      |
                            Hyperbee (the view)
                                      |
                              materialized feed
```

One Space = one Autobase. For this milestone there is exactly one Space, `General`.

### Storage layout

`<storage>/pear-runtime/corestore` — one Corestore, shared with the Pear updater's drive. The Space
lives in its own namespace (`pulse:space:v1:General`) so its `local` writer core can never collide
with an updater core. Nothing social is stored anywhere else: there is no JSON cache, and the feed on
screen is always a materialization of replicated Hypercores.

### Addressing a Space without a server

An Autobase is identified by its bootstrap core's key. Normally the first peer creates that core and
everybody else has to be told the key out of band, which is what invite and pairing flows exist for.

Pulse instead **derives** the bootstrap keypair from the Space name:

```
seed    = blake2b('pulse:space:v1:General')
genesis = ed25519_keypair(seed).publicKey     // the Autobase key
topic   = discoveryKey(genesis)               // the Hyperswarm topic
```

Every device computes the same 32-byte Space key from a string compiled into the binary. Nobody is the
founder, there is nothing to exchange, and two devices that have never met cannot end up on two
different `General`s. Discovery and replication are keyed on the same value, so any peer met on the
topic is by definition a peer of this Autobase.

The **secret half of the genesis keypair is derived and immediately discarded** (lib/space.js) and
never enters a Corestore. That is load-bearing: if a peer held it, that peer would become the genesis
writer, and two of them appending would fork the core. Because no peer can write to it, the genesis
core stays empty forever.

### Writer model

Since the genesis core is unwritable, **no peer is ever an Autobase writer** in the membership sense
and `base.writable` is `false` everywhere. The base is opened `optimistic: true`, which lets a
non-writer append and makes `apply` the authority on whether a block counts — Autobase keeps an
optimistic block only if `apply` calls `host.ackWriter()` for it.

So "who may write" becomes a pure function of the block, which is exactly what a signed protocol
already provides. The credential is a Pulse identity:

- A device's **first** block is a signed `space:writer` event binding its Pulse public key to the
  Autobase core it appends from. It is appended once, ever — on later boots the binding is already in
  the view.
- `apply` accepts that binding only if `payload.writerKey` equals the core the block actually arrived
  on, then calls `ackWriter()` and records it.
- Every later block is authorised only if its core is bound **and** bound to the identity that signed
  it. That second half is what stops a peer lifting a valid signed post out of someone else's log and
  replaying it as its own: the signature would verify, but it would arrive on the wrong core.

Answering the membership questions directly:

| Question                              | Answer                                                                                                            |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| How does a new writer get authorised? | It authorises itself, per block, by signing with a valid Pulse identity. No human approves anyone.                |
| Who can add a writer?                 | Nobody — there is no `addWriter` op and no admin. This is an open-door Space by design.                           |
| What does a read-only peer do?        | Any peer that never appends (or whose blocks fail verification) still replicates and materializes the whole feed. |
| What invite data is exchanged?        | **None.** The Space key is derived from its name. There is nothing to paste.                                      |

This is deliberately the developer-oriented mechanism the milestone allows, and the trade-off is not
hidden: anyone who runs the binary can post to `General`. There is no moderation, no removal and no
private Space. A real Space will need `blind-pairing` invites (the `autopass` pattern) — that is a
later milestone, and it is a different writer model, not a tweak to this one.

### The view

`open()` returns a Hyperbee over one AutoStore core, which the current Autobase docs name as the usual
view. Keys:

```
writers/<coreKey>                          -> { author, displayName }
posts/<createdAt padded>/<id>              -> post record
replies/<parentId>/<createdAt padded>/<id> -> reply record
```

Keys are byte-sorted, so the zero-padded timestamp gives chronological order and the id breaks ties —
`(createdAt, id)`, identical on every peer. Because the key is derived from the event id, applying the
same event twice (which happens whenever two peers relay the same block) is idempotent.

`materialize()` reads the newest N posts and attaches each post's replies, which is the only shape the
foreground ever sees. A reply whose parent does not exist is simply never surfaced: orphans cannot
corrupt the view, so a reply to a made-up `parentId` is stored and ignored rather than validated
against a lookup.

### Determinism

`apply` **must** be deterministic. Autobase reorders and replays blocks as causal information
arrives, and two peers that decided differently about the same block would never converge. So `apply`
uses no clock, no randomness and no state outside `view`, and calls
`protocol.parseEvent(value, { clock: false })` — the future-timestamp check is a wire-level concern
and is enforced when the local user posts, not when a log is replayed.

### Presence stays ephemeral

Nothing about who is online is ever appended. `workers/network.js` keeps the connection → identity map
in memory, derived from Hyperswarm, and the Autobase holds only posts and replies. A log that
persisted "peer is online" would be wrong the moment somebody closed a lid.

### Known limitations

- **No indexer ever advances `signedLength`.** Acking requires an indexer, the genesis core is the
  only indexer, and nobody can write to it. Consequently there are no consensus checkpoints and no
  fast-forward: a joining peer replays the log rather than jumping to a signed snapshot, and the view
  is rebuilt on boot. Correct and convergent (verified), but O(history) — fine for a room, not for a
  year of traffic.
- **Ordering trusts `createdAt` within the skew window.** A peer with a deliberately skewed clock can
  place its posts up to 24h off. Every peer still agrees on the same order, so this is a fairness
  issue, not a convergence one. Ordering by the linearized position instead would fix it.
- **Open door.** See the writer model above.
- **Nothing is ever deleted.** No removal, no expiry, no compaction.
- Display names are captured per post from the writer binding, so renaming needs a profile event that
  does not exist yet.

---

## 9. The terminal UI

`bin.mjs` draws a full-screen frame and reads the keyboard. It imports no Hyperswarm, no Corestore
and no Autobase — grep it — because every fact on screen arrived over the IPC pipe from the worker.

### Why not a TUI framework

Bare is not Node. There is no `require('tty')`, no `child_process`, no terminfo on disk, and no
npm-installed native module unless it ships Bare prebuilds. So the usual candidates are not "heavy"
here, they are non-starters:

| Candidate | Why not                                                                      |
| --------- | ---------------------------------------------------------------------------- |
| `blessed` | shells out to `tput` and reads terminfo off the filesystem                   |
| `ink`     | React plus a custom reconciler plus Node's `stream`                          |
| `chalk`   | probes Node's `process.env`/`os` for colour support in ways Bare does not do |

What Bare does have is two first-party Holepunch modules that were **already in Pulse's dependency
tree before this milestone** — `bare-stdio` pulls `bare-tty`, and `bare-stylize`/`bare-inspect` pull
`bare-ansi-escapes`:

| Module              | What Pulse uses it for                                           |
| ------------------- | ---------------------------------------------------------------- |
| `bare-tty`          | raw mode, `columns`/`rows`, and a `resize` event (real SIGWINCH) |
| `bare-ansi-escapes` | escape-sequence constants and `key-decoder` (bytes → named keys) |

Both are now declared **explicitly** in `dependencies`. They resolved transitively already, but a
direct `require` on a transitive dependency breaks the day an unrelated package bumps — the same
reason `bare-fs` was promoted earlier. Nothing else was added, and `bare-tty`'s native binding was
already being loaded by the old CLI through `process.stdout`, so this milestone introduces **no new
native dependency** and therefore no new risk to `pear stage`.

### Files

| File               | Owns                                                            | Pure? |
| ------------------ | --------------------------------------------------------------- | ----- |
| `lib/ui/ansi.js`   | every escape Pulse may emit; display-width, wrap, pad, `safe()` | yes   |
| `lib/ui/state.js`  | the UI projection and its reducers                              | yes   |
| `lib/ui/keys.js`   | `Key` → action                                                  | yes   |
| `lib/ui/layout.js` | `render(state, now) → string[]`                                 | yes   |
| `lib/ui/screen.js` | the terminal: alt screen, cursor, raw mode, diff paint, restore | no    |
| `bin.mjs`          | wiring: worker events in, keystrokes out                        | no    |

Only `screen.js` touches the terminal. Everything else is a pure function, which is why
`scripts/preview.js` can render every state from fixtures (`npm run preview`) and why `test/ui.js`
can assert on frames without a pty or a swarm.

### The one structural invariant

`render()` returns exactly `rows` strings, each exactly `columns` display columns wide. Every bug
that could break a border breaks this, so `test/ui.js` asserts it across every view, eight terminal
sizes, and hostile input.

Making that hold requires the width helpers to **see through styling**: a cell is styled and _then_
padded to fit a border, so counting an SGR sequence's bytes as columns is what makes a box lean.
`ansi.width`/`split`/`truncate`/`pad` skip escapes. That is only sound because of an asymmetry —
anything from a peer has been through `safe()`, which strips every byte that could begin an escape,
so an escape reaching the width helpers is necessarily one Pulse put there.

### Terminal safety

Peer text is sanitised three times: on the way into the worker, again by `parseEvent` (a signature
over unsanitised bytes does not verify), and once more by `safe()` at the point a string enters a
cell. The third is not redundant — it is the only one positioned where a control byte would actually
be executed. A hostile post renders as inert literal text (`[2J cleared your screen`), not as a
command and not as a silent drop.

### Rendering discipline

Repaints are whole-frame and diffed row-by-row in `screen.js`. That is not laziness: Autobase
reorders the feed as causal information arrives, so there is no correct incremental update to apply.
Redraw from whatever the worker last said, and let the diff make it cheap.

Nothing prints. The worker is a thread in this same process sharing this same stdout, so one
`console.log` in it lands in the middle of a frame — there is no "quiet by default" a forgotten log
statement cannot break. Diagnostics go to `<storage>/debug.log`, and only under `--debug`.

### Presence

Presence is keyed on the **Pulse identity**, not on the socket. Two instances can hold more than one
connection between them — both sides dial on discovery, a hole punch lands while a relayed connection
is still up, a peer restarts before its old socket times out — and each carries its own signed
`peer:hello` from the same key. Counting connections would show "4 peers" in a room of two, so
`workers/network.js` exposes `people` (deduplicated, earliest connection wins) alongside `peerCount`
(sockets). The UI renders `people`. Still ephemeral, still never appended to Autobase.

### Network status, worded precisely

Pulse does not know whether the machine has internet, so it never says so. What it knows is how much
of the _Pulse_ network it can see:

| Label       | Means                                                      |
| ----------- | ---------------------------------------------------------- |
| `LOCAL`     | not announced on the topic yet                             |
| `SEARCHING` | announced, nobody has introduced themselves — not an error |
| `P2P`       | at least one authenticated peer                            |

None of the three claims anything about connectivity, and none says history is unavailable, because
it is on disk either way. The word "offline" does not appear in the UI, and `test/ui.js` asserts it.

### IPC

Added this milestone, alongside the existing `FEED_UPDATED` / `UPDATE` / `READY`:

| Direction | Message                                                      |
| --------- | ------------------------------------------------------------ |
| fg → w    | `GET_STATE`                                                  |
| w → fg    | `STATE` — identity, space, posts, peers, network, update     |
| w → fg    | `PEERS_UPDATED` — `peers` (people) + `connections` (sockets) |
| w → fg    | `NETWORK_STATUS` — `LOCAL` / `SEARCHING` / `P2P`             |

`STATE` exists so the UI holds no accumulated state it depends on: it can throw its projection away,
ask again, and be correct. That property is what keeps the boundary honest — a UI that can always
re-derive never has a reason to patch its own copy of the feed. `PEER_CONNECTED` /
`PEER_IDENTIFIED` / `PEER_DISCONNECTED` remain, and are now what the debug log is written from.

### Keys

| Key       | Does                   |
| --------- | ---------------------- |
| `j` / `↓` | next post              |
| `k` / `↑` | previous post          |
| `g` / `G` | first / last post      |
| `p`       | compose a post         |
| `r`       | reply to selected post |
| `u`       | people here (toggles)  |
| `?`       | help (toggles)         |
| `esc`     | back / cancel          |
| `q`       | quit                   |
| `ctrl+c`  | quit, from any mode    |
| `ctrl+u`  | clear the composer     |
| `ctrl+l`  | re-snapshot and redraw |

Two subtleties the decoder forces. Shift arrives as a flag on the unshifted name — `G` is `g` +
`shift`, and typed text must come from `key.sequence` rather than `key.name` or capitals are
impossible. And Ctrl+C must be handled explicitly: in raw mode the terminal no longer does it, and a
full-screen app with no way out is worse than no app.

### Resize and small terminals

`bare-tty` raises `resize` off SIGWINCH. Since the layout is a pure function of size, handling it is
one assignment and a repaint. Below 24×10 Pulse says "Pulse needs a bigger window" rather than
emitting a broken frame; the sidebar is dropped under 56 columns and the shortcuts strip under 15
rows. Verified by resizing a real pty through 200×60 down to 10×3 and back.

### Shutdown

`q`, `ctrl+c` and every signal reach one `shutdown()`. The terminal is restored **first** — the user
gets their shell back while the swarm is still unannouncing, rather than staring at a frozen frame —
and then `app.close()` does the real work: the worker stands down, the Space closes, the DHT
announcement is withdrawn and the swarm is destroyed before the pipe goes. `uncaughtException` and
`unhandledRejection` also restore the terminal, because raw mode and a hidden cursor outlive the
process and a user who has to run `reset` remembers that longer than the exception.

---

## Current status

| Item                                              | State                                 |
| ------------------------------------------------- | ------------------------------------- |
| `hello-pear-bare` main worker architecture        | unchanged                             |
| Corestore persisting on disk                      | verified                              |
| One Autobase per Space (`General`)                | verified                              |
| Multi-writer, no leader                           | verified                              |
| Feed survives local restart                       | verified                              |
| Offline peer catches up after reconnect           | verified                              |
| Simultaneous writes converge                      | verified                              |
| Pulse metadata (name, description, build names)   | configured                            |
| `upgrade` link present and valid                  | yes — no `INVALID_URL`                |
| `npm start`, worker boot, IPC, clean exit         | verified                              |
| `npm run lint`, `npm test`                        | passing (68 tests, 367 asserts)       |
| Two instances discovering + replicating posts     | verified                              |
| Persistent identity, stable fingerprint           | verified                              |
| Standalone build + launch (all six targets)       | verified                              |
| Standalone binary doing real P2P social traffic   | verified                              |
| `pear build` deployment folder                    | verified — 7 files                    |
| `pear stage --dry-run` inspected                  | verified                              |
| `pear stage` (rc.0 len 8, rc.1 len 15)            | verified                              |
| `pear seed` announcing                            | verified                              |
| `pear install pear://…` on a second machine       | verified                              |
| OTA on an installed copy, no reinstall            | **pending observation**               |
| Same-machine install / OTA                        | **does not work** — see RELEASE.md §7 |
| `npm test` TEST C                                 | **flaky on `main`** — pre-existing    |
| Full-screen TUI (feed, people, help, first run)   | verified                              |
| Live presence deduplicated per identity           | verified — two peers over real swarm  |
| Posting and replication through the TUI           | verified                              |
| Replicated history renders after restart          | verified                              |
| Terminal resize 200x60 -> 10x3 -> back            | verified — no crash, degrades         |
| Hostile control bytes cannot reach the terminal   | verified — unit + fixture             |
| Clean exit on `q` and `ctrl+c`, terminal restored | verified — no lingering process       |
| Standalone binary running the TUI                 | verified                              |
| `pear install` / OTA re-verification              | **not re-run** — no new native dep    |

Release procedure: [RELEASE.md](RELEASE.md).

Next: the production-quality Pulse TUI and live peer presence.
