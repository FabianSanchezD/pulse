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
  "version": "0.0.0-rc.0",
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

> **The `--name` must match the `name` that `bin.mjs` passes to `PearRuntime`.** The updater uses
> that name to locate and swap the binary, so a mismatch is a **silent** OTA failure that only
> surfaces at demo time.
>
> `bare-build` runs `--name` through a kebab-case + `toLowerCase()` identifier function on every
> platform, so the executable is always `pulse` no matter how the flag is cased. That is why
> `bin.mjs` hands the updater `pkg.name` (`pulse`, the identifier) and not
> `pkg.productName` (`Pulse`, the display name). Keep those two roles separate.

---

## 5. Binary output path

```
out/<platform>-<arch>/pulse          (pulse.exe on Windows)
```

Verified on this machine: `out/darwin-arm64/pulse` — Mach-O 64-bit executable arm64, ~80 MB,
self-contained (no Node, no `node_modules` required at runtime).

The standalone binary takes the non-dev path: persistent storage under the OS app-data dir and OTA
updates **enabled** by default. It reports `standalone` instead of `development mode`.

---

## 6. How the app will be seeded

Full release chain, run from the repo root. Bump `version` in `package.json` first — the updater
compares versions, so re-staging the same version produces no update.

```sh
# 1. build the host binaries (repeat per target, or collect from CI)
npm run make

# 2. assemble the deployment folder  ->  out/build/{package.json,by-arch/<platform-arch>/app}
pear build --package=package.json \
  --darwin-arm64-app out/darwin-arm64/pulse \
  --target out/build

# 3. stage into the project drive — dry-run first, compare the diffs
pear stage --dry-run pear://dhur8r47grcknqxdpqke7yu9h61jpoo4ih4x4qj3wbscg6shqg4o ./out/build
pear stage           pear://dhur8r47grcknqxdpqke7yu9h61jpoo4ih4x4qj3wbscg6shqg4o ./out/build

# 4. seed — this process must stay running for anyone to install or update
pear seed pear://dhur8r47grcknqxdpqke7yu9h61jpoo4ih4x4qj3wbscg6shqg4o
```

Ship all six `--<host>-app` flags in step 2 for a real release; one arch is fine for local testing.

**Seeding is a live requirement, not a one-off.** `pear seed` must be running throughout judging — a
closed lid or dropped network means nobody can install. Plan to seed from two machines.

Note: `pear` 3.2.0 has no `pear release`. Release gating is `pear provision` + `pear multisig`, which
Pulse does not need.

---

## 7. How we will later test `pear install`

> **Not yet verified.** Nothing has been staged or seeded, so `pear install` has not been run. Do not
> claim it works until the checklist below passes on a machine that has never built Pulse.

With a seeder running (section 6, step 4):

```sh
pear install pear://dhur8r47grcknqxdpqke7yu9h61jpoo4ih4x4qj3wbscg6shqg4o
```

Installs peer-to-peer into the OS application folder. Then launch the installed binary and confirm the
banner and version.

Checklist for a genuine verification:

- [ ] a second machine (or clean VM) that has never run `npm install` here
- [ ] `pear install pear://…` completes without a timeout
- [ ] the installed binary launches and prints `standalone` plus the expected version
- [ ] macOS: note the Gatekeeper prompt for the unsigned binary and the right-click → Open workaround
- [ ] the built binary actually reaches the network (native addons `sodium-native`, `udx-native`,
      `rocksdb-native` must survive `--standalone` bundling — a binary that starts is not proof)

### OTA update test (later, after install is verified)

1. Leave an installed copy running **with updates enabled** (no `--no-updates`).
2. On the dev machine: bump `version`, `npm run make`, `pear build`, `pear stage`.
3. The running copy should log `updating` → `updated`, auto-apply, then `pear:updateApplied`.
4. Restart it — the new version runs. **No reinstall command.**

That chain already works in the template and must not be broken: the updater branch in
`app.js._onmessage` stays first and untouched, and the worker keeps sharing one `swarm` + `store` with
`PearRuntime`.

---

## 8. Pulse Protocol v1 & identity

### Envelope

Every social fact is one immutable event. `protocol` is checked before anything else, so a future
version is rejected as `unsupported-protocol` rather than misread.

```js
{
  protocol: 1,
  id: '<32 hex chars>',        // 16 random bytes, per-event
  type: 'peer:hello' | 'post:create' | 'post:reply',
  author: '<64 hex chars>',    // ed25519 public key = the Pulse identity
  createdAt: 1755900000000,    // ms epoch
  payload: { ... },            // shape fixed per type
  signature: '<128 hex chars>' // ed25519 detached, NOT part of the signed bytes
}
```

| type          | payload                  | limits                                       |
| ------------- | ------------------------ | -------------------------------------------- |
| `peer:hello`  | `displayName, publicKey` | 1–32 chars; `publicKey` must equal `author`  |
| `post:create` | `text`                   | 1–500 chars                                  |
| `post:reply`  | `parentId, text`         | `parentId` is a 32-hex event id; 1–500 chars |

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
`bad-created-at` · `bad-signature-format` · `payload-not-an-object` · `<field>:not-a-string` ·
`<field>:empty` · `<field>:too-long` · `<field>:absurdly-long` · `publicKey:author-mismatch` ·
`invalid-signature` · `no-hello-yet` · `author-mismatch` · `identity-changed`

---

## Current status

| Item                                            | State                  |
| ----------------------------------------------- | ---------------------- |
| `hello-pear-bare` main worker architecture      | unchanged              |
| Pulse metadata (name, description, build names) | configured             |
| `upgrade` link present and valid                | yes — no `INVALID_URL` |
| `npm start`, worker boot, IPC, clean exit       | verified               |
| `npm run lint`, `npm test`                      | passing (21 tests)     |
| Two instances discovering + exchanging events   | verified               |
| Persistent identity, stable fingerprint         | verified               |
| Standalone build + launch (darwin-arm64)        | verified               |
| `pear build` / `stage` / `seed`                 | **not yet run**        |
| `pear install pear://…`                         | **not yet verified**   |
| OTA update on an installed copy                 | **not yet verified**   |

Next: Corestore — durable, replicated social history.
