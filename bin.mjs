// Pulse foreground.
//
// This process draws the screen and reads the keyboard. That is the whole of its
// job. It does not import Hyperswarm, Corestore, Autobase or hypercore-crypto --
// grep this file for any of them and you will not find them, which is the point:
// every fact on screen arrived over the IPC pipe in `app.js` from the Bare worker
// that owns the network and the disk.
//
// The loop is deliberately boring:
//
//   worker event  ->  mutate the projection  ->  repaint
//   keystroke     ->  an action              ->  mutate, or ask the worker
//
// Repaints are whole-frame and diffed against the last one in lib/ui/screen.js,
// because Autobase can reorder the feed underneath us: there is no correct
// incremental update to apply, so the only honest strategy is to redraw from
// whatever the worker last said and let the diff make it cheap.

import { command, flag, summary } from 'paparam'
import { persistent } from 'bare-storage'
import process from 'bare-process'
import os from 'bare-os'
import fs from 'bare-fs'
import { isWindows } from 'which-runtime'
import path from 'bare-path'
import pkg from './package.json'
import App from './app.js'
import Screen from './lib/ui/screen.js'
import UIState from './lib/ui/state.js'
import layout from './lib/ui/layout.js'
import keys from './lib/ui/keys.js'

// Destructured at runtime rather than imported by name: these modules are
// CommonJS, and a default import of one is the part Bare guarantees.
const { VIEWS, INPUT } = UIState
const { render } = layout
const { map: mapKey, ACTIONS } = keys

const appName = pkg.productName || pkg.name

// Pulse has exactly one identifier -- `pulse` -- and three tools insist on it
// independently: `bare-build` lowercases and kebab-cases --name into the
// executable filename, `pear build` rejects a deployment artifact whose basename
// is not `productName ?? name`, and `pear install` looks for
// `by-arch/<host>/app/<name>` when package.json has a `bin`. A display-form
// `productName` cannot satisfy all three, so the package deliberately has none:
// a mismatch here is a silent OTA failure on case-sensitive filesystems, not a
// cosmetic problem.
const binaryName = pkg.name
const isDev = path.basename(Bare.argv[0]) === (isWindows ? 'bare.exe' : 'bare')

// Clock tick. Nothing in the model changes, but "2m" becomes "3m" and the peer
// dot should not wait for a keystroke to be right.
const TICK_MS = 1000

const cmd = command(
  appName,
  summary(pkg.description),
  flag('--version|-v', 'Print the current version'),
  flag('--storage <dir>', 'custom storage directory'),
  flag('--no-updates', 'disable OTA updates for this run'),
  flag('--name <name>', 'display name to use when creating an identity'),
  flag('--nick <name>', 'alias for --name'),
  flag('--reset-identity', 'delete this installation identity and start over'),
  flag('--debug', 'write worker diagnostics to <storage>/debug.log')
)

cmd.parse(Bare.argv.slice(isDev ? 2 : 1))
if (cmd.flags.help) Bare.exit()
if (cmd.flags.version) {
  console.log(`${appName} v${pkg.version}`)
  Bare.exit()
}

const updates = cmd.flags.updates

// Identity lives in this directory, so it must be persistent and must never be
// the repository. Development gets its own suffixed directory so hacking on
// Pulse does not disturb an installed copy's identity, and `--storage` gives you
// a throwaway one -- which is how you run two Pulse instances on one machine.
const dir = cmd.flags.storage || path.join(persistent(), appName + (isDev ? '-dev' : ''))

/* ----------------------------------------------------------------- debug --- */

// Once the TUI owns the terminal, a stray write anywhere tears the frame. So
// nothing prints: diagnostics go to a file, and only when asked for.
//
// This is why `--debug` exists rather than a verbosity level. The worker is a
// thread in this same process sharing this same stdout, so a `console.log` in it
// lands in the middle of a frame -- there is no "quiet by default" that a
// forgotten log statement cannot break, only "not on the terminal at all".
let debugStream = null

if (cmd.flags.debug) {
  try {
    fs.mkdirSync(dir, { recursive: true })
    debugStream = fs.createWriteStream(path.join(dir, 'debug.log'), { flags: 'a' })
    debugStream.on('error', () => {
      debugStream = null
    })
  } catch {
    debugStream = null
  }
}

function debug(line) {
  state.record(line)
  if (debugStream === null) return
  try {
    debugStream.write(new Date().toISOString() + ' ' + line + '\n')
  } catch {}
}

/* ------------------------------------------------------------------ wiring --- */

const screen = new Screen()

const state = new UIState({ version: pkg.version, storage: dir })
state.columns = screen.columns
state.rows = screen.rows

const app = new App({
  dir,
  app: isDev ? null : os.execPath(),
  updates,
  version: pkg.version,
  upgrade: pkg.upgrade,
  name: isWindows ? binaryName + '.exe' : binaryName,
  displayName: cmd.flags.name || cmd.flags.nick || '',
  resetIdentity: cmd.flags.resetIdentity === true
})

// Assigned in the boot section at the bottom. Declared up here because
// `shutdown()` clears it and the signal handlers are installed before boot.
let ticker = null

// A repaint is idempotent and cheap, so events call it freely rather than
// reasoning about whether their particular change was visible.
function draw() {
  state.expireNotice()
  screen.paint(render(state))
}

// Something the user should see. In the TUI it becomes the notice line; with no
// TUI -- piped output, CI -- it is a plain line on stdout, because there is no
// frame to put it in.
function notify(text) {
  state.notify(text)
  screen.note(text)
  draw()
}

/* ------------------------------------------------------------ worker events --- */

app.on('error', (err) => debug('[app] ' + err.message))
app.on('message', (text) => debug(String(text)))

app.on('identity-required', ({ reason }) => {
  state.beginNaming(reason ?? null)
  draw()
})

app.on('identity-ready', ({ identity, created }) => {
  state.identity = identity
  debug(`[identity] ${created ? 'created' : 'loaded'} ${identity.label}`)
  draw()
})

// The Space is open, which means the worker can answer a snapshot request. Ask
// for one rather than assembling the screen out of the events so far.
app.on('space-ready', ({ space }) => {
  debug(`[space] ${space.name} · ${space.id} · writer ${space.writerKey.slice(0, 12)}`)
  app.getState()
})

app.on('state', (snapshot) => {
  state.applySnapshot(snapshot)
  draw()
})

app.on('feed-updated', (feed) => {
  state.setPosts(feed)
  draw()
})

app.on('peers-updated', ({ peers, connections }) => {
  state.setPeople(peers, connections)
  draw()
})

app.on('network-status', ({ network }) => {
  state.networkStatus = network
  draw()
})

// Arrivals and departures are worth a line even though the count already moved:
// in a room, who showed up is the interesting part.
app.on('peer-identified', ({ identity }) => notify(`${identity.label} is here`))
app.on('peer-connected', ({ peer }) => debug(`[network] connection ${peer}`))
app.on('peer-disconnected', ({ peer, identity }) => {
  if (identity === null || identity === undefined) {
    debug(`[network] connection ${peer} closed`)
    return
  }
  notify(`${identity.label} left`)
})

// A rejected write. The worker validated it, so the reason is authoritative.
app.on('worker-error', ({ reason, detail }) => {
  debug(`[worker] ${reason}${detail ? ` (${detail})` : ''}`)
  notify(reasonText(reason))
})

// Update state comes from the existing Pear updater in the worker. Nothing here
// starts, schedules or applies anything -- it is display only.
app.on('update', (update) => {
  state.updateStatus = update
  debug(`[update] ${update.state}${update.version ? ` v${update.version}` : ''}`)

  if (update.state === 'READY') notify(`Pulse v${update.version} is ready`)
  if (update.state === 'APPLIED') notify(`Updated to v${update.version} — restart to run it`)
  if (update.state === 'ERROR') notify('Update failed')

  draw()
})

// Worker rejection reasons are machine-facing. These are the ones a user can do
// something about; anything else gets a generic line and a debug entry.
function reasonText(reason) {
  switch (reason) {
    case 'space-not-ready':
      return 'Still starting up'
    case 'text:empty':
      return 'Nothing to post'
    case 'text:too-long':
      return 'That post is too long'
    default:
      return 'That did not go through'
  }
}

/* ------------------------------------------------------------------- input --- */

screen.on('resize', ({ columns, rows }) => {
  state.columns = columns
  state.rows = rows
  draw()
})

screen.on('key', (key) => onKey(key))

function onKey(key) {
  if (exiting) return

  const { action, text, all } = mapKey(key, state)

  switch (action) {
    case ACTIONS.QUIT:
      shutdown(0)
      return

    case ACTIONS.SUBMIT:
      submit()
      return

    case ACTIONS.INSERT:
      state.insert(text)
      break

    case ACTIONS.BACKSPACE:
      if (all === true) state.inputText = ''
      else state.backspace()
      break

    case ACTIONS.BACK:
      state.back()
      break

    case ACTIONS.POST:
      if (state.identity === null) break
      state.setView(VIEWS.FEED)
      state.beginPost()
      break

    case ACTIONS.REPLY: {
      if (state.identity === null) break
      const post = state.selected
      if (post === null) {
        notify('Select a post to reply to')
        return
      }
      state.setView(VIEWS.FEED)
      state.beginReply(post)
      break
    }

    case ACTIONS.PEOPLE:
      state.setView(VIEWS.PEOPLE)
      break

    case ACTIONS.HELP:
      state.setView(VIEWS.HELP)
      break

    case ACTIONS.UP:
      state.moveSelection(-1)
      break

    case ACTIONS.DOWN:
      state.moveSelection(1)
      break

    case ACTIONS.TOP:
      state.selectFirst()
      break

    case ACTIONS.BOTTOM:
      state.selectLast()
      break

    // Re-ask the worker for everything and redraw from that, which is the escape
    // hatch for a screen that somehow disagrees with reality.
    case ACTIONS.REFRESH:
      app.getState()
      return

    default:
      return
  }

  draw()
}

// Enter. One complete post per keypress, never one event per keystroke: the text
// is signed and appended once, when it is finished.
function submit() {
  const mode = state.inputMode
  const parent = state.replyTo

  const text = state.takeInput()

  if (text === null) {
    // Empty submit leaves the composer rather than sending nothing, except on
    // the first-run prompt where there is nowhere to leave to.
    if (mode !== INPUT.NAME) state.cancelInput()
    draw()
    return
  }

  if (mode === INPUT.NAME) {
    // The worker validates and either accepts or asks again with a reason, so
    // there is one authority on what a display name may be.
    app.createIdentity(text)
    draw()
    return
  }

  if (mode === INPUT.REPLY && parent !== null) app.reply(parent.id, text)
  else app.post(text)

  state.cancelInput()
  draw()
}

/* ---------------------------------------------------------------- shutdown --- */

let exiting = false

// q, Ctrl+C and every signal land here.
//
// Order matters. The terminal is restored first, because everything after it can
// block on the network: leaving the alternate screen immediately means the user
// gets their shell back while the swarm is still unannouncing, instead of
// staring at a frozen frame. `app.close()` then does the real work -- it asks
// the worker to stand down and waits for it, so the Space closes, the DHT
// announcement is withdrawn and the swarm is destroyed before the pipe goes.
async function shutdown(code) {
  if (exiting) return
  exiting = true

  if (ticker !== null) clearInterval(ticker)

  screen.restore()
  screen.release()

  try {
    await app.exit(code)
  } catch {
    Bare.exitCode = code
  }

  if (debugStream !== null) {
    try {
      debugStream.end()
    } catch {}
  }
}

process.on('SIGHUP', () => shutdown(129))
process.on('SIGINT', () => shutdown(130))
process.on('SIGQUIT', () => shutdown(131))
process.on('SIGTERM', () => shutdown(143))

// Even a crash has to give the terminal back. Raw mode and a hidden cursor
// outlive the process, and a user who has to run `reset` to get a working shell
// will remember that longer than whatever the exception was.
process.on('uncaughtException', (err) => {
  screen.restore()
  console.error(err)
  Bare.exit(1)
})

process.on('unhandledRejection', (err) => {
  screen.restore()
  console.error(err)
  Bare.exit(1)
})

/* -------------------------------------------------------------------- boot --- */

// The screen is taken before the worker starts, so the boot frame is the first
// thing on it and nothing the worker does can land on a bare terminal.
screen.open()
draw()

// Unreferenced, so a repaint timer can never be the reason the process will not
// exit.
ticker = setInterval(draw, TICK_MS)
ticker.unref?.()

try {
  await app.ready()
} catch (err) {
  screen.restore()
  screen.release()
  console.error('[pulse]', err.message)
  await app.close().finally(() => Bare.exit(1))
}
