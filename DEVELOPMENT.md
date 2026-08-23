# Pulse — Development & Deployment

Pulse is a standalone Bare CLI built on the [`hello-pear-bare`](https://github.com/holepunchto/hello-pear-bare)
`main` variant: a foreground process that starts a Bare worker via `PearRuntime.run(...)` and talks to
it over framed IPC. The worker owns networking, storage and the Pear OTA updater.

```
bin.mjs  (foreground CLI/TUI)
   |  framed IPC  (app.js  <->  FramedStream)
workers/main.js  (Bare worker: pear-runtime + Hyperswarm + Corestore)
```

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

Useful flags: `--storage <dir>` (isolated storage — **required** when running two instances on one
machine), `--version`, `--help`.

Expected development output:

```
PULSE
The local social network.

v0.0.0-rc.0 · development mode

Updates: disabled

CLI ready. Press Ctrl+C to stop.

Application storage: /var/folders/.../T/pear/Pulse/app-storage
Hello from worker
```

`Hello from worker` arriving proves the worker started and IPC is flowing.

> The `Application storage:` line is printed by the **worker**, which under Bare is a `bare-worker`
> thread sharing this process's stdout — so its position in the output is non-deterministic. All
> worker logging must move onto the IPC channel before a full-screen TUI is added.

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

## Current status

| Item                                            | State                  |
| ----------------------------------------------- | ---------------------- |
| `hello-pear-bare` main worker architecture      | unchanged              |
| Pulse metadata (name, description, build names) | configured             |
| `upgrade` link present and valid                | yes — no `INVALID_URL` |
| `npm start`, worker boot, IPC, clean exit       | verified               |
| `npm run lint`, `npm test`                      | passing                |
| Standalone build + launch (darwin-arm64)        | verified               |
| `pear build` / `stage` / `seed`                 | **not yet run**        |
| `pear install pear://…`                         | **not yet verified**   |
| OTA update on an installed copy                 | **not yet verified**   |

Next: Hyperswarm — connect two Pulse instances on a derived Space topic.
