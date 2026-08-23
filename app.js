const FramedStream = require('framed-stream')
const PearRuntime = require('pear-runtime')
const ReadyResource = require('ready-resource')

module.exports = class App extends ReadyResource {
  constructor({ dir, app, updates, version, upgrade, name, nick }) {
    super()

    this.dir = dir
    this.app = app
    this.updates = updates
    this.version = version
    this.upgrade = upgrade
    this.name = name
    this.nick = nick

    this.IPC = null
    this.pipe = null
    this.peers = 0
  }

  _open() {
    this.IPC = PearRuntime.run(require.resolve('./workers/main.js'), [
      String(this.updates),
      this.version,
      this.upgrade,
      this.name,
      this.dir,
      this.app || '',
      this.nick
    ])
    this.pipe = new FramedStream(this.IPC)

    this.pipe.on('data', (data) => this._onmessage(data))
    this.pipe.on('error', (err) => this.emit('error', err))
    this.IPC.on('error', (err) => this.emit('error', err))
    this.IPC.on('exit', (code) => {
      if (code === 0 || this.closing !== null || this.closed) return
      this.emit('error', new Error(`Updates worker exited with code ${code}`))
    })
  }

  _close() {
    const pipe = this.pipe
    const IPC = this.IPC

    this.pipe = null
    this.IPC = null

    pipe?.destroy()
    IPC?.destroy()
  }

  _onmessage(data) {
    const raw = data.toString()

    // The updater half of the protocol predates Pulse and stays plain strings.
    if (raw === 'updating') {
      this.emit('updating')
      return
    }

    if (raw === 'updated') {
      this.emit('updated')
      this._send('pear:applyUpdate')
      return
    }

    if (raw === 'pear:updateApplied') {
      this.emit('update-applied')
      return
    }

    let message = null
    try {
      message = JSON.parse(raw)
    } catch {
      this.emit('message', raw)
      return
    }

    switch (message.type) {
      case 'NETWORK_READY':
        this.emit('network-ready', message)
        break
      case 'PEER_CONNECTED':
        this.peers = message.peers
        this.emit('peer-connected', message)
        break
      case 'PEER_DISCONNECTED':
        this.peers = message.peers
        this.emit('peer-disconnected', message)
        break
      case 'PULSE_EVENT':
        this.emit('event', message)
        break
      case 'BROADCAST_SENT':
        this.emit('broadcast-sent', message)
        break
      case 'LOG':
        this.emit('message', message.text)
        break
      default:
        this.emit('message', raw)
    }
  }

  // Asks the worker to send `text` to every connected Pulse peer.
  broadcast(text) {
    this._send(JSON.stringify({ type: 'DEV_BROADCAST', text }))
  }

  _send(message) {
    if (this.pipe === null) return
    this.pipe.write(message)
  }

  async exit(code = 0) {
    Bare.exitCode = code
    await this.close()
  }
}
