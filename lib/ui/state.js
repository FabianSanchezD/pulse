// The foreground's view of the world.
//
// This is a *projection*, not a database. Every field on it either arrived from
// the worker over IPC or is a fact about this terminal -- what is selected, what
// is half-typed, how wide the window is. Nothing in here is authoritative and
// nothing in here is persisted: throwing the whole object away and asking the
// worker for a fresh STATE must produce an identical screen.
//
// That is the whole reason the split exists. The worker owns identity, peers,
// Autobase and the network; the foreground owns the cursor. Keeping the two in
// separate objects in separate processes is what stops the UI from "fixing" a
// feed by editing its own copy of it.
//
// Deliberately free of terminal escapes, IPC and I/O, so the reducers below can
// be tested without a screen or a swarm.

const { LIMITS, charLength } = require('../protocol.js')

// Views the foreground can be in. `boot` is before the worker has said anything,
// `naming` is the first-run display name prompt, and the rest are the real UI.
const VIEWS = {
  BOOT: 'boot',
  NAMING: 'naming',
  FEED: 'feed',
  PEOPLE: 'people',
  HELP: 'help'
}

// What keystrokes currently mean. `none` is navigation; the others are all
// "characters are going into a buffer".
const INPUT = {
  NONE: 'none',
  NAME: 'name',
  POST: 'post',
  REPLY: 'reply'
}

// Presence honesty, see the note on `networkStatus` below.
const NETWORK = {
  LOCAL: 'LOCAL',
  SEARCHING: 'SEARCHING',
  P2P: 'P2P'
}

// How long a transient message stays on screen.
const NOTICE_MS = 4000

// Debug lines kept in memory. A ring, because this is a diagnostic strip and not
// a log viewer -- an unbounded array here is a memory leak with a nice name.
const LOG_LINES = 200

module.exports = class UIState {
  constructor({ version = '0.0.0', storage = '' } = {}) {
    this.version = version
    this.storage = storage

    /* ------------------------------------------------ from the worker --- */

    // Public identity only: the foreground never sees a secret key.
    this.identity = null

    // `{ name, id, writerKey }`. One Space for now; the field is an object
    // rather than a string so a second one can be added without touching the
    // renderer's shape.
    this.currentSpace = null

    // Materialised feed, newest last. Opaque records -- the foreground does not
    // reconstruct these from anything, it renders what it was handed.
    this.posts = []

    // Live presence, one entry per distinct *person*, not per socket. See
    // workers/network.js for why those are not the same number.
    this.people = []

    // Deliberately separate from `people.length`: having a socket open to
    // somebody who has not finished introducing themselves is a real state, and
    // it is the difference between SEARCHING and P2P.
    this.connections = 0

    this.networkStatus = NETWORK.LOCAL

    // Last thing the Pear updater said. Application lifecycle, not social
    // state; `null` means nothing has happened, which is the normal case.
    this.updateStatus = null

    /* ------------------------------------------------ owned by the UI --- */

    this.view = VIEWS.BOOT
    this.inputMode = INPUT.NONE
    this.inputText = ''

    // A post id, or null. An id and not an index: Autobase reorders the feed as
    // causal information arrives, so an index selects a different post than the
    // one the user was looking at, and post text is not unique.
    this.selectedPost = null

    // Set when composing a reply, so the composer can say who is being replied
    // to and the send path does not have to re-derive it from the selection.
    this.replyTo = null

    // Terminal dimensions. Owned here so the renderer is a pure function of
    // state, and so a resize is just an assignment plus a repaint.
    this.columns = 80
    this.rows = 24

    this.notice = null
    this.log = []
  }

  /* ------------------------------------------------------------- worker --- */

  // Applies a whole STATE snapshot. Everything the worker owns is replaced
  // wholesale; everything the UI owns survives, which is what makes it safe to
  // re-snapshot at any time.
  applySnapshot({ identity, space, posts, peers, connections, network, update }) {
    if (identity !== undefined) this.identity = identity
    if (space !== undefined) this.currentSpace = space
    if (posts !== undefined) this.setPosts(posts)
    if (peers !== undefined) this.setPeople(peers, connections)
    if (network !== undefined) this.networkStatus = network
    if (update !== undefined) this.updateStatus = update

    // A snapshot with an identity in it means the first run is over.
    if (this.identity !== null && (this.view === VIEWS.BOOT || this.view === VIEWS.NAMING)) {
      this.view = VIEWS.FEED
      this.inputMode = INPUT.NONE
      this.inputText = ''
    }
  }

  setPosts(posts) {
    this.posts = Array.isArray(posts) ? posts : []

    // Selection follows the *post*, not its position. If it survived the
    // update, keep it; if it was rolled back out of the view, fall back to the
    // newest post rather than leaving a dangling id behind.
    if (this.selectedPost !== null && this.findPost(this.selectedPost) !== null) return

    const last = this.posts[this.posts.length - 1]
    this.selectedPost = last === undefined ? null : last.id
  }

  setPeople(peers, connections) {
    this.people = Array.isArray(peers) ? peers : []
    if (typeof connections === 'number') this.connections = connections
  }

  findPost(id) {
    for (const post of this.posts) if (post.id === id) return post
    return null
  }

  get selected() {
    return this.selectedPost === null ? null : this.findPost(this.selectedPost)
  }

  /* ---------------------------------------------------------- selection --- */

  // Moves the selection by whole posts. Replies are not selectable yet, so the
  // list this walks is the top-level feed.
  moveSelection(delta) {
    if (this.posts.length === 0) return false

    let index = this.posts.findIndex((post) => post.id === this.selectedPost)
    if (index === -1) index = this.posts.length - 1

    const next = Math.min(this.posts.length - 1, Math.max(0, index + delta))
    if (next === index) return false

    this.selectedPost = this.posts[next].id
    return true
  }

  selectFirst() {
    if (this.posts.length === 0) return
    this.selectedPost = this.posts[0].id
  }

  selectLast() {
    if (this.posts.length === 0) return
    this.selectedPost = this.posts[this.posts.length - 1].id
  }

  /* -------------------------------------------------------------- input --- */

  get limit() {
    return this.inputMode === INPUT.NAME ? LIMITS.displayName.max : LIMITS.text.max
  }

  // Characters remaining. Counted in code points rather than UTF-16 units,
  // because that is the unit the protocol enforces -- so what the composer
  // promises and what the worker accepts are the same number.
  get remaining() {
    return this.limit - charLength(this.inputText)
  }

  get composing() {
    return this.inputMode !== INPUT.NONE
  }

  beginPost() {
    this.inputMode = INPUT.POST
    this.inputText = ''
    this.replyTo = null
  }

  beginReply(post) {
    if (post === null || post === undefined) return false
    this.inputMode = INPUT.REPLY
    this.inputText = ''
    this.replyTo = post
    return true
  }

  beginNaming(reason) {
    this.view = VIEWS.NAMING
    this.inputMode = INPUT.NAME
    this.inputText = ''
    if (reason) this.notify(reason)
  }

  cancelInput() {
    // The first-run prompt is not cancellable: there is no feed to go back to
    // until an identity exists.
    if (this.inputMode === INPUT.NAME) return false

    this.inputMode = INPUT.NONE
    this.inputText = ''
    this.replyTo = null
    return true
  }

  // Appends a typed character. Overflow is refused rather than silently trimmed,
  // so what is on screen is always exactly what pressing Enter would send.
  insert(text) {
    if (this.composing === false) return false

    const next = this.inputText + text
    if (charLength(next) > this.limit) {
      this.notify(`${this.limit} characters is the limit`)
      return false
    }

    this.inputText = next
    return true
  }

  backspace() {
    if (this.inputText === '') return false

    // Pops a whole code point, so backspacing an emoji does not leave half of
    // a surrogate pair in the buffer.
    const characters = Array.from(this.inputText)
    characters.pop()
    this.inputText = characters.join('')
    return true
  }

  // Hands over the finished buffer and clears it. Returns null when there is
  // nothing to send, so callers do not have to check twice.
  takeInput() {
    const text = this.inputText.trim()
    this.inputText = ''
    return text === '' ? null : text
  }

  /* --------------------------------------------------------------- views --- */

  setView(view) {
    if (this.view === VIEWS.NAMING) return false
    if (this.view === view) return false
    this.view = view
    return true
  }

  // Esc from an overlay goes back to the feed; Esc in the feed cancels input.
  back() {
    if (this.composing) return this.cancelInput()
    return this.setView(VIEWS.FEED)
  }

  /* ------------------------------------------------------------ messages --- */

  notify(text, now = Date.now()) {
    this.notice = { text: String(text), until: now + NOTICE_MS }
  }

  // Notices expire on their own so a stale one does not sit on screen forever.
  // Called from the render path rather than a timer: a frame that is not being
  // drawn does not need its notice reaped.
  expireNotice(now = Date.now()) {
    if (this.notice === null) return false
    if (this.notice.until > now) return false
    this.notice = null
    return true
  }

  record(line) {
    this.log.push(String(line))
    if (this.log.length > LOG_LINES) this.log.shift()
  }
}

module.exports.VIEWS = VIEWS
module.exports.INPUT = INPUT
module.exports.NETWORK = NETWORK
module.exports.NOTICE_MS = NOTICE_MS
module.exports.LOG_LINES = LOG_LINES
