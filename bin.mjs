import { command, flag, summary } from 'paparam'
import { persistent } from 'bare-storage'
import process from 'bare-process'
import os from 'bare-os'
import { isWindows } from 'which-runtime'
import path from 'bare-path'
import pkg from './package.json'
import App from './app.js'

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
  flag('--nick <name>', 'temporary display name for this milestone')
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

v${pkg.version} \u00b7 ${isDev ? 'development mode' : 'standalone'}
`)

const updates = cmd.flags.updates
const storage = cmd.flags.storage || (isDev ? null : path.join(persistent(), appName))
const dir = storage || path.join(os.tmpdir(), 'pear', appName)

console.log(`Updates: ${updates === false ? 'disabled' : 'enabled'}`)

// Temporary identity. Replaced by a persistent cryptographic identity in the
// next milestone; for now it just has to be distinct between two test machines.
const nick = cmd.flags.nick || `pulse-${Math.random().toString(16).slice(2, 8)}`

const app = new App({
  dir,
  app: isDev ? null : os.execPath(),
  updates,
  version: pkg.version,
  upgrade: pkg.upgrade,
  name: isWindows ? binaryName + '.exe' : binaryName,
  nick
})

app.on('message', (message) => print(message))
app.on('updating', () => print('[updater] getting new update'))
app.on('updating-delta', (delta) => print(`[updater] ${delta}`))
app.on('updated', () => print('[updater] update complete... applying'))
app.on('update-applied', () => print('[updater] applied update, restart to run latest version'))
app.on('error', (err) => console.error('[app:error]', err))

app.on('network-ready', ({ space, topic }) => {
  print(`[network] joined dev space ${space}`)
  print(`[network] topic ${topic.slice(0, 16)}...`)
})
app.on('peer-connected', ({ id }) => print(`[network] peer connected ${id}`))
app.on('peer-disconnected', ({ id }) => print(`[network] peer disconnected ${id}`))
app.on('event', ({ from, message }) => print(`[P2P] ${from}: ${message}`))
app.on('broadcast-sent', ({ sent }) => {
  if (sent === 0) print('[network] no peers connected, nothing sent')
})

process.on('SIGHUP', () => shutdown(129))
process.on('SIGINT', () => shutdown(130))
process.on('SIGQUIT', () => shutdown(131))
process.on('SIGTERM', () => shutdown(143))

// Reprints the prompt after async output so the input line is never orphaned.
function print(line) {
  process.stdout.write(`\r\u001b[K${line}\n`)
  prompt()
}

function prompt() {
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

console.log('PULSE DEV \u00b7 type a message and press enter, Ctrl+C to quit')
console.log(`You are ${nick}\n`)
prompt()

// Line-buffered stdin. Cooked mode on purpose: the terminal handles editing and
// Ctrl+C for us, which is plenty before the real TUI exists.
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk.toString()

  let index
  while ((index = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, index).replace(/\r$/, '').trim()
    buffer = buffer.slice(index + 1)

    if (line.length === 0) {
      prompt()
      continue
    }

    if (line === '/quit' || line === '/exit') {
      shutdown(0)
      return
    }

    app.broadcast(line)
    prompt()
  }
})
process.stdin.on('error', () => {})
