import { command, flag, summary } from 'paparam'
import { persistent } from 'bare-storage'
import process from 'bare-process'
import os from 'bare-os'
import { isWindows } from 'which-runtime'
import path from 'bare-path'
import pkg from './package.json'
import App from './app.js'
import protocol from './lib/protocol.js'

const appName = pkg.productName || pkg.name

// Pulse has exactly one identifier -- `pulse` -- and three tools insist on it independently:
// `bare-build` lowercases and kebab-cases --name into the executable filename, `pear build`
// rejects a deployment artifact whose basename is not `productName ?? name`, and `pear install`
// looks for `by-arch/<host>/app/<name>` when package.json has a `bin`. A display-form
// `productName` cannot satisfy all three, so the package deliberately has none: a mismatch here
// is a silent OTA failure on case-sensitive filesystems, not a cosmetic problem.
const binaryName = pkg.name
const isDev = path.basename(Bare.argv[0]) === (isWindows ? 'bare.exe' : 'bare')

const cmd = command(
  appName,
  summary(pkg.description),
  flag('--version|-v', 'Print the current version'),
  flag('--storage <dir>', 'custom storage directory'),
  flag('--no-updates', 'disable OTA updates for this run'),
  flag('--name <name>', 'display name to use when creating an identity'),
  flag('--nick <name>', 'alias for --name'),
  flag('--reset-identity', 'delete this installation identity and start over')
)

cmd.parse(Bare.argv.slice(isDev ? 2 : 1))
if (cmd.flags.help) Bare.exit()
if (cmd.flags.version) {
  console.log(`${appName} v${pkg.version}`)
  Bare.exit()
}

console.log(`
PULSE · OTA VERIFIED
The local social network.

v${pkg.version} · ${isDev ? 'development mode' : 'standalone'}
`)

const updates = cmd.flags.updates

// Identity lives in this directory, so it must be persistent and must never be
// the repository. Development gets its own suffixed directory so hacking on
// Pulse does not disturb an installed copy's identity, and `--storage` gives you
// a throwaway one -- which is how you run two Pulse instances on one machine.
const dir = cmd.flags.storage || path.join(persistent(), appName + (isDev ? '-dev' : ''))

console.log(`Updates: ${updates === false ? 'disabled' : 'enabled'}`)
console.log(`Storage: ${dir}`)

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

// 'starting' -> waiting on the worker, 'naming' -> first-run display name
// prompt, 'ready' -> identity loaded and posting is live.
let mode = 'starting'

// Short id -> full post id, so `/reply` can take the 8 characters printed next
// to a post rather than a 32-character hex string. Rebuilt from every feed.
const recent = new Map()

// Status lines survive a redraw, so diagnostics are not wiped by the next feed
// update. Only the last few: this is a debug strip, not a log viewer.
const STATUS_LINES = 5
const status = []

app.on('message', (message) => print(message))
app.on('error', (err) => console.error('[app:error]', err))

// Updater output. `app.js` still drives the applyUpdate handshake off the raw
// 'updating'/'updated' messages -- these are the human-readable half, and they
// are the only place update state is printed, so nothing double-reports.
app.on('update', ({ state, version, delay, files, message }) => {
  switch (state) {
    case 'SCHEDULED':
      print(`[update] new release seen, checking in ${Math.round(delay / 1000)}s`)
      break
    case 'AVAILABLE':
      print('[update] a newer Pulse is available')
      break
    case 'DOWNLOADING':
      print(`[update] receiving through Pear${files ? ` (${files} files)` : ''}`)
      break
    case 'READY':
      print(`[update] Pulse v${version} ready, applying`)
      break
    case 'APPLIED':
      print(`[update] Pulse v${version} applied -- restart to run it`)
      break
    case 'ERROR':
      print(`[update] failed: ${message}`)
      break
  }
})

app.on('identity-required', ({ reason }) => {
  mode = 'naming'
  if (reason) print(`[identity] ${reason}`)
  else print('No Pulse identity found. Create identity.')
  prompt()
})

app.on('identity-ready', ({ identity, created }) => {
  mode = 'ready'
  print(created ? `[identity] created ${identity.label}` : `[identity] you are ${identity.label}`)
})

app.on('space-ready', ({ space }) => {
  print(`[space] ${space.name} · ${space.id}`)
  print(`[space] writer ${space.writerKey.slice(0, 12)}`)
})

// The worker owns the feed; the foreground just draws whatever it last sent.
app.on('feed-updated', () => render())

app.on('worker-error', ({ reason, detail }) =>
  print(`[error] ${reason}${detail ? ` (${detail})` : ''}`)
)

// The bare connection event is noise until we know who is on the other end, so
// the human-readable line waits for the signed peer:hello.
app.on('peer-connected', ({ peer }) => print(`[network] connection ${peer}`))
app.on('peer-identified', ({ identity }) => print(`Peer connected:\n${clean(identity.label)}`))
app.on('peer-disconnected', ({ peer, identity }) =>
  print(`[network] peer disconnected ${identity ? clean(identity.label) : peer}`)
)

process.on('SIGHUP', () => shutdown(129))
process.on('SIGINT', () => shutdown(130))
process.on('SIGQUIT', () => shutdown(131))
process.on('SIGTERM', () => shutdown(143))

// Last line of defence before anything peer-controlled reaches the terminal.
// The worker already sanitises on the way in, but rendering is where an escape
// sequence would actually do damage, so it is checked here too.
function clean(text) {
  return protocol.sanitizeText(text)
}

// Status output. Kept in a ring buffer so the next feed redraw does not wipe it.
function print(block) {
  for (const line of String(block).split('\n')) {
    status.push(line)
    if (status.length > STATUS_LINES) status.shift()
  }

  if (mode === 'ready') {
    render()
    return
  }

  process.stdout.write(`\r\u001b[K${String(block)}\n`)
  prompt()
}

// Redraws the whole screen from the last feed the worker sent.
//
// A full repaint on every update, deliberately: the feed is materialized state
// that Autobase may reorder, so there is no reliable append-only rendering to
// do. This is not the TUI -- it exists to verify the architecture.
function render() {
  recent.clear()

  const out = [`PULSE · ${clean(app.space?.name ?? 'General')}`, `Peers: ${app.peers}`, '']

  if (app.feed.length === 0) out.push('(no posts yet)', '')

  for (const post of app.feed) {
    const short = post.id.slice(0, 8)
    recent.set(short, post.id)

    out.push(`${clean(post.label)}  [${short}]`, clean(post.text))

    for (const reply of post.replies) {
      recent.set(reply.id.slice(0, 8), reply.id)
      out.push(`  ↳ ${clean(reply.label)}`, `    ${clean(reply.text)}`)
    }

    out.push('')
  }

  for (const line of status) out.push(clean(line))

  // Home, draw, clear everything below: no flicker from a full erase first.
  process.stdout.write('\u001b[H' + out.map((line) => line + '\u001b[K\n').join('') + '\u001b[J')
  prompt()
}

function prompt() {
  if (mode === 'starting') return
  if (mode === 'naming') {
    process.stdout.write('Display name > ')
    return
  }
  process.stdout.write(`Peers: ${app.peers} > `)
}

let exiting = false
async function shutdown(code) {
  if (exiting) return
  exiting = true
  console.log('')

  // stdin holds the Bare event loop open; without this the process lingers
  // after the swarm is gone.
  process.stdin.pause()
  process.stdin.destroy()

  await app.exit(code)
}

try {
  await app.ready()
} catch (err) {
  console.error('[app:error]', err)
  await app.close().finally(() => Bare.exit(1))
}

console.log('PULSE DEV · type a message and press enter, /help for commands, Ctrl+C to quit\n')

// Line-buffered stdin. Cooked mode on purpose: the terminal handles editing and
// Ctrl+C for us, which is plenty before the real TUI exists.
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString()

  let index
  while ((index = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, index).replace(/\r$/, '').trim()
    buffer = buffer.slice(index + 1)

    if (onLine(line) === false) return
  }
})
process.stdin.on('error', () => {})

// Returns false to stop consuming input, i.e. we are shutting down.
function onLine(line) {
  if (line.length === 0) {
    prompt()
    return true
  }

  if (line === '/quit' || line === '/exit') {
    shutdown(0)
    return false
  }

  if (mode === 'naming') {
    app.createIdentity(line)
    return true
  }

  if (mode !== 'ready') {
    print('[pulse] still starting up')
    return true
  }

  if (line.startsWith('/')) {
    onCommand(line)
    return true
  }

  // No local echo: the write goes to the Autobase and comes back as a feed
  // update, so what is on screen is always what actually persisted.
  app.post(line)
  return true
}

function onCommand(line) {
  const [name, ...rest] = line.split(' ')

  switch (name) {
    case '/help':
      print(
        [
          '/whoami            show this installation identity',
          '/peers             connected peer count',
          '/feed              redraw the feed from the worker',
          '/reply <id> <text> reply to a post by its short id',
          '/quit              exit'
        ].join('\n')
      )
      break

    case '/whoami':
      print(
        [
          `${clean(app.identity.label)}`,
          `public key ${app.identity.publicKey}`,
          `storage    ${dir}`
        ].join('\n')
      )
      break

    case '/peers':
      print(`[network] ${app.peers} peer${app.peers === 1 ? '' : 's'} connected`)
      break

    case '/feed':
      app.getFeed()
      break

    case '/reply': {
      const short = rest[0] || ''
      const text = rest.slice(1).join(' ')
      const parentId = recent.get(short) || (short.length === 32 ? short : null)

      if (parentId === null) {
        print(`[post] unknown post id ${short || '(none)'}`)
        break
      }

      app.reply(parentId, text)
      break
    }

    default:
      print(`[pulse] unknown command ${name}`)
  }
}
