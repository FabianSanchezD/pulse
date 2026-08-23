const FramedStream = require('framed-stream')
const PearRuntime = require('pear-runtime')
const ReadyResource = require('ready-resource')

module.exports = class App extends ReadyResource {
  constructor({ dir, app, updates, version, upgrade, name, displayName, resetIdentity }) {
    super()

    this.dir = dir
    this.app = app
    this.updates = updates
    this.version = version
    this.upgrade = upgrade
    this.name = name
    this.displayName = displayName
    this.resetIdentity = resetIdentity

    this.IPC = null
    this.pipe = null
    this.peers = 0
    this.identity = null
  }

  _open() {
    this.IPC = PearRuntime.run(require.resolve('./workers/main.js'), [
      String(this.updates),
      this.version,
      this.upgrade,
      this.name,
      this.dir,
      this.app || '',
      this.displayName || '',
      this.resetIdentity ? 'reset' : ''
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
      case 'IDENTITY_REQUIRED':
        this.emit('identity-required', message)
        break
      case 'IDENTITY_READY':
        this.identity = message.identity
        this.emit('identity-ready', message)
        break
      case 'NETWORK_READY':
        this.emit('network-ready', message)
        break
      case 'PEER_CONNECTED':
        this.peers = message.peers
        this.emit('peer-connected', message)
        break
      case 'PEER_IDENTIFIED':
        this.emit('peer-identified', message)
        break
      case 'PEER_DISCONNECTED':
        this.peers = message.peers
        this.emit('peer-disconnected', message)
        break
      case 'PULSE_EVENT':
        this.emit('event', message)
        break
      case 'POST_SENT':
        this.emit('post-sent', message)
        break
      case 'LOG':
        this.emit('message', message.text)
        break
      default:
        this.emit('message', raw)
    }
  }

  // Answers the worker's first-run identity prompt.
  createIdentity(displayName) {
    this._send(JSON.stringify({ type: 'IDENTITY_CREATE', displayName }))
  }

  // Asks the worker to sign a post and send it to every connected Pulse peer.
  post(text) {
    this._send(JSON.stringify({ type: 'DEV_POST', text }))
  }

  reply(parentId, text) {
    this._send(JSON.stringify({ type: 'DEV_REPLY', parentId, text }))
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
