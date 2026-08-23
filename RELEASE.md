# Pulse — Release Runbook

Everything needed to build, stage, seed, install and update Pulse over Pear. Every command here has
been run; where something has **not** been verified it says so explicitly.

`DEVELOPMENT.md` covers the architecture and day-to-day development. This file is only about shipping.

---

## 0. The release line

One project link, one drive, no production governance:

```
package.json "upgrade"  ->  pear://dhur8r47grcknqxdpqke7yu9h61jpoo4ih4x4qj3wbscg6shqg4o
        |
   npm run make            standalone binaries, one per target        out/<host>/pulse
        |
   pear build              deployment folder                          out/build/
        |
   pear stage --dry-run    inspect the diff
        |
   pear stage              append to the project drive                length grows
        |
   pear seed               announce + serve the drive                 must stay running
        |
   pear install            peer-to-peer install into ~/.local/bin/pulse
        |
   pear-runtime-updater    OTA: same link, no reinstall
```

`pear` 3.2.0 has no `pear release`. Release gating is `pear provision` + `pear multisig`, which is
production signing coordination Pulse does not need — a single staged project drive already satisfies
`pear install pear://<key>` and P2P OTA. We deliberately do not introduce it.

**The project link is public and safe to publish. Its private key is not in this repository** — it
lives in the Pear platform keystore of the machine that ran `pear touch`. `pear stage` is the only
thing that needs it. Never commit it, never paste it into a log.

> Do not run `pear touch` again. It mints a _new_ link, which orphans every installed copy and
> permanently breaks their OTA path.

---

## 1. One identifier: `pulse`

This is the subtlety that breaks a release most easily, so it comes before the commands.

Three tools each derive the app filename independently and they must agree:

| Tool           | What it does                                                   |
| -------------- | -------------------------------------------------------------- |
| `bare-build`   | lowercases + kebab-cases `--name` into the executable filename |
| `pear build`   | requires `basename(app) === (productName ?? name)`             |
| `pear install` | installs the `bin` target as `by-arch/<host>/app/<name>`       |
| updater        | mirrors `/by-arch/<host>/app/<name>` to swap the binary        |

`bare-build` always emits `pulse`, so a display-form `productName: "Pulse"` makes `pear build` fail
with `expected directory Pulse but got pulse`. **`package.json` therefore has no `productName`** and
`pulse` is the single identifier everywhere.

On a case-insensitive filesystem (macOS default) a mismatch here would not fail loudly — it would be
a _silent_ OTA failure that only appears at demo time on Linux. Do not reintroduce `productName`.

Consequence to be aware of: standalone storage is `<app-data>/pulse` (`pulse-dev` in development).

---

## 2. Development

```sh
npm install
npm start                       # => bare bin.mjs --no-updates
```

`--no-updates` is the development default so an OTA never swaps a binary mid-iteration. Development
also never _applies_ updates regardless: `pear-runtime-updater` sets `bundled = !!opts.app`, and
`bin.mjs` passes `app: null` outside a standalone build.

Two instances on one machine:

```sh
npm start -- --storage /tmp/pulse-a --name alice
npm start -- --storage /tmp/pulse-b --name bob
```

Allow **45–60 seconds** for the two to find each other. Hyperswarm has no local discovery; this is
DHT lookup latency, not a bug. A 40-second test window reports a false negative.

---

## 3. Standalone build

```sh
npm run make                    # host target, auto-detected
npm run make:darwin-arm64       # or any explicit target
```

Targets: `darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, `win32-arm64`, `win32-x64`.
All six cross-build from macOS arm64.

Output: `out/<platform>-<arch>/pulse` (`pulse.exe` on Windows).

Verified for `v0.0.0-rc.0` on darwin-arm64: Mach-O 64-bit arm64, **80,833,712 bytes**, linked against
only `libSystem.B.dylib` and `CoreFoundation` — no Node, no npm, no Bare CLI, no source checkout. It
was launched under `env -i PATH=/usr/bin:/bin` from a directory outside the repo and reached the
network: it exchanged signed identities with a development peer and replicated posts both ways.

Approximate sizes: darwin-arm64 81 MB · darwin-x64 84 MB · linux-arm64 99 MB · linux-x64 99 MB ·
win32-arm64 53 MB · win32-x64 57 MB.

---

## 4. Deployment folder

```sh
rm -rf out/build
pear build --package=package.json \
  --darwin-arm64-app out/darwin-arm64/pulse \
  --darwin-x64-app   out/darwin-x64/pulse \
  --linux-arm64-app  out/linux-arm64/pulse \
  --linux-x64-app    out/linux-x64/pulse \
  --win32-x64-app    out/win32-x64/pulse.exe \
  --win32-arm64-app  out/win32-arm64/pulse.exe \
  --target out/build
```

Produces exactly seven files and nothing else:

```
out/build/package.json
out/build/by-arch/darwin-arm64/app/pulse
out/build/by-arch/darwin-x64/app/pulse
out/build/by-arch/linux-arm64/app/pulse
out/build/by-arch/linux-x64/app/pulse
out/build/by-arch/win32-arm64/app/pulse.exe
out/build/by-arch/win32-x64/app/pulse.exe
```

Do not hand-assemble this layout; `pear build` owns it. `out/` is gitignored, so no deployment
artifact is ever committed.

Confirm before staging that the folder holds no `.env`, no `.DS_Store`, no identity file, no
`corestore/`, no development storage and no nested release folder. The tree above is the whole
release: no source, so no secret can leak through it.

---

## 5. Stage

Always dry-run first and read every line of the diff.

```sh
pear stage --dry-run pear://dhur8r47grcknqxdpqke7yu9h61jpoo4ih4x4qj3wbscg6shqg4o ./out/build
pear stage           pear://dhur8r47grcknqxdpqke7yu9h61jpoo4ih4x4qj3wbscg6shqg4o ./out/build
```

Staged so far:

| Version      | Drive length | Version link         | Diff                  |
| ------------ | ------------ | -------------------- | --------------------- |
| `0.0.0-rc.0` | 8            | `pear://0.8.dhur8…`  | 7 files added         |
| `0.0.0-rc.1` | 15           | `pear://0.15.dhur8…` | same 7 files modified |

A successful non-dry `pear stage` is also the proof that this machine holds the project's private key.

Bump the version **before** building — the updater compares `package.json` versions, so re-staging
the same version produces no update at all.

```sh
npm version prerelease          # 0.0.0-rc.0 -> 0.0.0-rc.1, commits and tags
```

---

## 6. Seed

```sh
caffeinate -dimsu pear seed pear://dhur8r47grcknqxdpqke7yu9h61jpoo4ih4x4qj3wbscg6shqg4o
```

Expect `^_^ announced`, then `drive length`, `semantic version`, and a live network line. A running
seeder picks up a new `pear stage` on its own — the length line updated from 8 to 15 without a
restart.

**Seeding is a live requirement, not a publish step.** Nothing else serves the drive:

- `workers/main.js` joins the updater drive `{ client: true, server: false }` — an installed Pulse
  downloads releases and never serves them.
- `pear-install` tears its swarm down when it finishes and only mirrors the host's own binary, so a
  judge who installs does not become a seeder.

If every seeder is offline, `pear install` times out and running copies never see a new release.

For judging:

- run it in a terminal you own, not as a child of some other tool, so it outlives that tool
- `caffeinate -dimsu` — a closed lid kills discovery as effectively as `Ctrl+C`
- seed from **two** machines; `pear seed` on a second machine pulls the drive and reseeds it
- prefer Ethernet over conference wifi
- the drive is ~474 MB across six targets; a reseeder must pull that before it is useful

---

## 7. Install

```sh
pear install --timeout 180 pear://dhur8r47grcknqxdpqke7yu9h61jpoo4ih4x4qj3wbscg6shqg4o
```

The default network timeout is 30 s and DHT discovery routinely needs 45–60 s, so pass `--timeout`.

Because `package.json` has a `bin`, `pear-install` resolves the CLI target and installs to
**`~/.local/bin/pulse`**, adding that directory to `PATH`. Launch it as:

```sh
pulse                       # or ~/.local/bin/pulse
pulse --name yourname
```

It needs no `npm install`, no `git clone`, no `node`, and no source tree. macOS may show a Gatekeeper
prompt for the unsigned binary; right-click → Open, or clear the quarantine attribute.

**Verified:** installed successfully from this link on a second machine while a seeder was running.

**Known limitation — same-machine install does not work.** With `pear seed` running here, three
`pear install` attempts (30 s, 180 s, 240 s) all timed out, and an independent plain-Hyperswarm
client joining the seeder's exact discovery key
(`5xto7bsmzgp7f1c8ow7eg487aqpqf6u3ttqwfu6d3rdfb3ozb51y`) saw 0 peers over 90 s while the seeder
reported `^_^ announced`. Two Pulse _app_ peers on the same machine do connect, so this is specific
to reaching a same-host seeder. Always test installs from a different machine; a same-host timeout
proves nothing about whether the release is reachable.

---

## 8. OTA update

Full cycle for a new release:

```sh
npm version prerelease
npm run make:<each target>
pear build … --target out/build
pear stage --dry-run pear://dhur8… ./out/build
pear stage           pear://dhur8… ./out/build
# keep seeding
```

Do **not** run `pear install` again. That is the whole point.

### What the installed copy does

From `pear-runtime-updater`, so these are real events and real timings, not guesses:

| Trigger                            | Timing                                                           |
| ---------------------------------- | ---------------------------------------------------------------- |
| App boot (`_open`)                 | checks immediately                                               |
| Drive `append` within 60 s of boot | acts immediately                                                 |
| Drive `append` later               | `Math.floor(Math.random() * delay)` — **library default 1 hour** |

`workers/main.js` passes `delay: 30_000`, so from `v0.0.0-rc.1` onward a release that lands while
Pulse is running is picked up within 30 seconds. **A copy built before that carries the 1-hour
default** — to demo OTA on such a copy, quit and relaunch it, which forces the boot-time check.
Relaunching is not reinstalling.

Then: download → `updated` → the foreground auto-sends `pear:applyUpdate` → `applyUpdate()` swaps the
binary at `os.execPath()` via `fsx.swap` → restart runs the new version. Storage is untouched by a
swap, so identity and social history survive.

### Update events

`pear-runtime-updater` emits exactly `update-scheduled`, `updating`, `updating-delta`, `updated` and
`error`. `workers/main.js` maps those onto application-level IPC (`{ type: 'UPDATE', state }`) which
`bin.mjs` renders:

```
[update] new release seen, checking in 30s      <- update-scheduled
[update] a newer Pulse is available             <- updating
[update] receiving through Pear (3 files)       <- updating-delta, sampled at 1s
[update] Pulse v0.0.0-rc.1 ready, applying      <- updated
[update] Pulse v0.0.0-rc.1 applied -- restart to run it
[update] failed: <reason>                       <- error
```

No custom HTTP updater and no invented events. Update state is kept out of the Pulse social protocol
entirely: a release is a fact about an installation, a post is replicated social history.

A copy built before this mapping prints the older strings instead — `[updater] getting new update`,
`[updater] update complete... applying`, `[updater] applied update, restart to run latest version`.

### Proof that a new release actually ran

The banner changed from `PULSE` to `PULSE · OTA VERIFIED` in `v0.0.0-rc.1`, alongside the version
line. Deliberately trivial, so the OTA test measures the release mechanism and nothing else.

---

## 9. Pre-submission checklist

```sh
pear info pear://dhur8r47grcknqxdpqke7yu9h61jpoo4ih4x4qj3wbscg6shqg4o
```

- [ ] `version` is the version you meant to ship
- [ ] `length` / `verlink` match your last `pear stage`
- [ ] a seeder is running and shows `^_^ announced` — ideally two, on two machines
- [ ] `pear install --timeout 180 pear://…` succeeds **from a machine that has never built Pulse**
- [ ] the installed `pulse` launches and prints the expected version and `standalone`
- [ ] the installed copy reaches another Pulse peer and replicates a post
- [ ] no secret is in `out/build` — the seven files in §4 and nothing else

---

## 10. Known release risks

- **Seeder availability is the single point of failure.** No installed copy reseeds. Nothing works
  without a live seeder.
- **474 MB drive** across six targets. Slow first install, slow reseed, and every release restages
  all six binaries. Cutting targets shrinks it if the judging platform is known.
- **Discovery latency.** 45–60 s peer discovery and a 30 s default install timeout mean an impatient
  test looks like a failure. Use `--timeout 180`.
- **Same-host install/OTA is untestable** (§7). Every install and OTA check needs a second machine.
- **Unsigned binaries.** macOS Gatekeeper prompts on first launch; there is no notarization.
- **OTA needs one relaunch** on copies older than `v0.0.0-rc.1`, because of the 1-hour default delay.
- **Flaky test.** `test/space.js` "TEST C — an offline peer catches up when it comes back" throws an
  unhandled `SESSION_CLOSED` in roughly half of runs on `main`, from `until()` polling `getFeed()`
  while the space is closing. Pre-existing and unrelated to release work, but it makes `npm test` an
  unreliable release gate until fixed.
