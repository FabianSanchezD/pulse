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

// bare-build lowercases and kebab-cases --name into the executable filename, so the name handed
// to the updater must be the identifier form (pkg.name), not the display form (productName).
// A mismatch is a silent OTA failure on case-sensitive filesystems.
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
PULSE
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

// Short id -> full event id, so `/reply` can take the 8 characters printed next
// to a post rather than a 32-character hex string. Ephemeral, like the posts.
const recent = new Map()

app.on('message', (message) => print(message))
app.on('updating', () => print('[updater] getting new update'))
app.on('updating-delta', (delta) => print(`[updater] ${delta}`))
app.on('updated', () => print('[updater] update complete... applying'))
app.on('update-applied', () => print('[updater] applied update, restart to run latest version'))
app.on('error', (err) => console.error('[app:error]', err))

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

app.on('network-ready', ({ space, topic }) => {
  print(`[network] joined dev space ${space}`)
  print(`[network] topic ${topic.slice(0, 16)}...`)
})

// The bare connection event is noise until we know who is on the other end, so
// the human-readable line waits for the signed peer:hello.
app.on('peer-connected', ({ peer }) => print(`[network] connection ${peer}`))
app.on('peer-identified', ({ identity }) => print(`Peer connected:\n${clean(identity.label)}`))
app.on('peer-disconnected', ({ peer, identity }) =>
  print(`[network] peer disconnected ${identity ? clean(identity.label) : peer}`)
)

app.on('event', (event) => {
  const short = event.id.slice(0, 8)
  recent.set(short, event.id)

  const header = `${clean(event.label)}  [${short}]`

  if (event.kind === 'post:reply') {
    print(`${header} ↳ ${event.parentId.slice(0, 8)}\n${clean(event.text)}`)
    return
  }

  print(`${header}\n${clean(event.text)}`)
})

app.on('post-sent', ({ ok, reason, sent, id }) => {
  if (ok === false) {
    print(`[post] not sent: ${reason}`)
    return
  }

  if (id !== null) recent.set(id.slice(0, 8), id)
  if (sent === 0) print('[network] no peers connected, nothing sent')
})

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

// Reprints the prompt after async output so the input line is never orphaned.
function print(block) {
  const lines = String(block).split('\n')
  process.stdout.write(`\r\u001b[K${lines.join('\n')}\n`)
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

  app.post(line)
  print(`${clean(app.identity.label)}\n${clean(line)}`)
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

    case '/reply': {
      const short = rest[0] || ''
      const text = rest.slice(1).join(' ')
      const parentId = recent.get(short) || (short.length === 32 ? short : null)

      if (parentId === null) {
        print(`[post] unknown post id ${short || '(none)'}`)
        break
      }

      app.reply(parentId, text)
      print(`${clean(app.identity.label)} ↳ ${parentId.slice(0, 8)}\n${clean(text)}`)
      break
    }

    default:
      print(`[pulse] unknown command ${name}`)
  }
}
