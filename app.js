const FramedStream = require('framed-stream')
const PearRuntime = require('pear-runtime')
const ReadyResource = require('ready-resource')

// How long to wait for the worker to leave the swarm before giving up on it.
const SHUTDOWN_TIMEOUT = 5000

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

    // Last updater state the worker reported. Application lifecycle, deliberately
    // kept away from the social state below: an OTA release says nothing about a
    // Space, and a Space says nothing about a release.
    this.update = null

    // The last materialized feed the worker sent. The foreground owns no
    // networking and no storage: this is a render cache, not a source of truth.
    this.feed = []
    this.space = null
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

  // The worker must leave the DHT topic before the pipe goes away. Destroying the
  // IPC first kills it mid-announce, which leaves a record on the topic pointing
  // at a dead process -- and those accumulate, until every peer looking the topic
  // up spends its connection attempts dialling corpses instead of each other.
  async _close() {
    await this._drainWorker()

    const pipe = this.pipe
    const IPC = this.IPC

    this.pipe = null
    this.IPC = null

    pipe?.destroy()
    IPC?.destroy()
  }

  _drainWorker() {
    if (this.pipe === null) return Promise.resolve()

    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.off('worker-closed', done)
        resolve()
      }

      // Unannouncing is a DHT round trip, so it is not instant -- but it must
      // never be able to hang the exit either.
      const timer = setTimeout(() => {
        this.emit('message', '[pulse] worker did not confirm shutdown, forcing')
        done()
      }, SHUTDOWN_TIMEOUT)

      this.on('worker-closed', done)
      this._send('pulse:shutdown')
    })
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

    if (raw === 'pulse:shutdownComplete') {
      this.emit('worker-closed')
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
      // Not 'ready': ReadyResource already emits that for its own lifecycle,
      // and a listener for one would silently receive the other.
      case 'READY':
        this.identity = message.identity
        this.space = message.space
        this.emit('space-ready', message)
        break
      case 'FEED_UPDATED':
        this.feed = message.feed
        this.emit('feed-updated', message.feed)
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
      case 'ERROR':
        this.emit('worker-error', message)
        break
      case 'UPDATE':
        this.update = message
        this.emit('update', message)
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

  // Asks the worker to sign a post and append it to the Space. There is no
  // "sent" -- the write is local and persistent, and replication follows.
  post(text) {
    this._send(JSON.stringify({ type: 'CREATE_POST', text }))
  }

  reply(parentId, text) {
    this._send(JSON.stringify({ type: 'CREATE_REPLY', parentId, text }))
  }

  getFeed() {
    this._send(JSON.stringify({ type: 'GET_FEED' }))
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
