// A live Pulse Space: Corestore + Autobase + materialized feed.
//
// Runs in the Bare worker and owns all persistent social state. The foreground
// never sees an Autobase, a Hypercore or a Hyperbee -- it gets plain arrays of
// posts and a `feed-update` event, and that is the whole contract.
//
// Presence is deliberately NOT here. Who is online is derived from Hyperswarm
// connections in workers/network.js and is never written to the Autobase; a log
// that persists "peer is online" would be wrong the moment anyone closed a lid.
//
// See lib/space.js for how a Space is addressed and lib/feed.js for how blocks
// become a feed.

const ReadyResource = require('ready-resource')
const Autobase = require('autobase')
const Wakeup = require('protomux-wakeup')
const b4a = require('b4a')

const protocol = require('../lib/protocol.js')
const feed = require('../lib/feed.js')
const space = require('../lib/space.js')

module.exports = class PulseSpace extends ReadyResource {
  constructor({ store, identity, name = space.SPACE_NAME }) {
    super()

    this.name = name
    this.key = space.genesisKey(name)
    this.topic = space.topic(name)
    this.identity = identity

    // Its own namespace, so the Space's `local` writer core can never collide
    // with the Pear updater's cores in the shared root store.
    this.store = store.namespace(space.namespace(name))

    // Autobase would make its own, but we need it before `ready()` so that a
    // connection arriving during startup can still be wired up.
    this.wakeup = new Wakeup()

    this.base = null
  }

  get shortId() {
    return space.shortId(this.name)
  }

  // The Autobase core this device appends from. This is the identifier that the
  // `space:writer` binding covers.
  get writerKey() {
    return this.base === null ? null : b4a.toString(this.base.local.key, 'hex')
  }

  async _open() {
    this.base = new Autobase(this.store, this.key, {
      open: feed.open,
      close: feed.close,
      apply: feed.apply,

      // The genesis core is unwritable by design, so no peer is ever a
      // conventional Autobase writer. `optimistic` lets a non-writer append and
      // makes `apply` the authority on whether the block counts -- which is
      // what lib/feed.js uses the Pulse signature for.
      optimistic: true,

      // Blocks are Pulse event envelopes, which are already plain JSON.
      valueEncoding: 'json',

      wakeup: this.wakeup
    })

    // Autobase reorders and reapplies as causal information arrives, so the
    // only honest thing to tell the UI is "the feed changed, ask again".
    this.base.on('update', () => this.emit('feed-update'))
    this.base.on('error', (err) => this.emit('error', err))
    this.base.on('warning', (err) => this.emit('warning', err))

    await this.base.ready()
    await this._announceWriter()
  }

  async _close() {
    if (this.base !== null) await this.base.close()
    await this.store.close()
    this.wakeup.destroy()
  }

  /* -------------------------------------------------------- replication --- */

  // Corestore replication is hooked up once for the whole root store by the
  // worker, because the Pear updater shares these sockets. What is left for us
  // is the wakeup protocol, which is how peers hint to each other which writer
  // cores are active -- without it a peer has to guess when to look for new
  // blocks, and catch-up after a reconnect gets slow.
  addStream(connection) {
    try {
      this.wakeup.addStream(connection)
    } catch {
      // A socket that died between `connection` and here is not our problem.
    }
  }

  /* -------------------------------------------------------------- writes --- */

  // Every device's first block binds its Pulse identity to its Autobase writer
  // core. Idempotent across restarts: if the binding is already in the view
  // there is nothing to say, so a long-lived install appends this exactly once.
  async _announceWriter() {
    const core = this.writerKey
    const existing = await this.base.view.get(feed.writerKey(core))
    if (existing !== null) return

    await this._append('space:writer', {
      writerKey: core,
      displayName: this.identity.displayName
    })
  }

  // Builds, signs and appends. Signing happens here and nowhere else, so there
  // is exactly one code path that can put this device's key behind a claim.
  async _append(type, payload) {
    const built = protocol.buildEvent({
      type,
      author: this.identity.publicKeyHex,
      payload
    })

    if (built.ok === false) return built

    const event = protocol.signEvent(built.event, (bytes) => this.identity.sign(bytes))

    // `optimistic` on every append: this device is never a writer in the
    // membership sense, so a plain append would be refused.
    await this.base.append(event, { optimistic: true })

    return { ok: true, event }
  }

  post(text) {
    if (this.opened === false || this.closing !== null) {
      return Promise.resolve({ ok: false, reason: 'not-ready' })
    }
    return this._append('post:create', { text })
  }

  reply(parentId, text) {
    if (this.opened === false || this.closing !== null) {
      return Promise.resolve({ ok: false, reason: 'not-ready' })
    }
    return this._append('post:reply', { parentId, text })
  }

  /* --------------------------------------------------------------- reads --- */

  getFeed(opts) {
    if (this.opened === false) return Promise.resolve([])
    return feed.materialize(this.base.view, opts)
  }

  getWriters() {
    if (this.opened === false) return Promise.resolve([])
    return feed.writers(this.base.view)
  }
}
