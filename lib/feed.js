// The materialized social view of a Space.
//
// Autobase hands us a linearized stream of blocks from every writer and we turn
// it into a Hyperbee that already has the shape the UI wants. The foreground
// never reconstructs network history: it asks for a feed and gets an array.
//
// Two rules govern everything in this file.
//
// 1. `apply` MUST be deterministic. Autobase reorders and replays blocks as
//    causal information arrives, and two peers that made different decisions
//    about the same block would never converge. So: no clocks, no randomness, no
//    state outside `view`. This is why `parseEvent` is called with
//    `clock: false` -- see lib/protocol.js.
//
// 2. Every block is untrusted, including blocks that arrived via replication
//    from a peer we like. A block that fails validation is skipped and nothing
//    else about it is remembered, so a malformed or forged event can neither
//    corrupt the view nor take the worker down.
//
// -------------------------------------------------------------------------
// Writer authorisation
// -------------------------------------------------------------------------
//
// The Space's genesis core is unwritable by design (see lib/space.js), so no
// peer is ever an Autobase writer in the membership sense and nobody can be
// added as one. Instead the base is `optimistic`: a non-writer may append, and
// Autobase only keeps the block if `apply` calls `host.ackWriter()` for it.
// That turns "who may write" into a pure function of the block itself, which is
// exactly what a signed protocol already gives us.
//
// The credential is a Pulse identity. A device's first block is a signed
// `space:writer` event binding its Pulse public key to the Autobase core it
// appends from. Thereafter a block is authorised only if the core it arrived on
// is bound, and bound to the identity that signed it. That last check is what
// stops a peer from lifting a valid signed post out of someone else's log and
// replaying it as their own: the signature would verify, but it would be
// arriving on the wrong core.

const Hyperbee = require('hyperbee')
const b4a = require('b4a')

const protocol = require('./protocol.js')
const { fingerprint, label } = require('./names.js')

// The single view core. Named, so it is stable across restarts.
const VIEW_NAME = 'feed'

// Hyperbee sorts keys as bytes, so a numeric timestamp has to be zero padded to
// a fixed width to sort chronologically. 15 digits covers milliseconds well past
// any date this code will see.
const TIME_WIDTH = 15

// Greater than every byte an ASCII key can contain, so `[prefix, prefix+MAX]`
// is exactly the set of keys under `prefix`.
const KEY_MAX = '￿'

// How many posts a feed request returns by default: the most recent N.
const DEFAULT_LIMIT = 200

/* ------------------------------------------------------------------ keys --- */

// (createdAt, id) is the social ordering. createdAt is author-controlled, but
// it is bounded by the protocol's skew window on the way in, and id breaks ties
// so two posts in the same millisecond still order identically everywhere.
function sortable(event) {
  return String(event.createdAt).padStart(TIME_WIDTH, '0') + '/' + event.id
}

const writerKey = (core) => 'writers/' + core
const postKey = (event) => 'posts/' + sortable(event)
const replyKey = (event) => 'replies/' + event.payload.parentId + '/' + sortable(event)

function under(prefix) {
  return { gte: prefix, lte: prefix + KEY_MAX }
}

/* ------------------------------------------------------------------ view --- */

function open(store) {
  return new Hyperbee(store.get(VIEW_NAME), {
    keyEncoding: 'utf-8',
    valueEncoding: 'json',
    // The view is derived state; peers replicate the writers' logs and build
    // their own, so the bee does not need its own extension protocol.
    extension: false
  })
}

function close(view) {
  return view.close()
}

/* ----------------------------------------------------------------- apply --- */

// What a post looks like on disk. displayName is denormalised out of the
// writer record at apply time so that rendering a feed is a pure read, and so a
// post keeps the name its author actually signed at the time.
function record(event, writer) {
  return {
    id: event.id,
    author: event.author,
    displayName: writer.displayName,
    createdAt: event.createdAt,
    text: event.payload.text
  }
}

async function apply(nodes, view, host) {
  for (const node of nodes) {
    // Autobase appends `null` blocks to acknowledge causal forks.
    if (node.value === null || node.value === undefined) continue

    const result = protocol.parseEvent(node.value, { clock: false })
    if (result.ok === false) continue

    const event = result.event
    const core = b4a.toString(node.from.key, 'hex')

    if (event.type === 'space:writer') {
      // The binding is only meaningful if it names the core it arrived on.
      if (event.payload.writerKey !== core) continue

      await host.ackWriter(node.from.key)
      await view.put(writerKey(core), {
        author: event.author,
        displayName: event.payload.displayName
      })
      continue
    }

    const writer = await view.get(writerKey(core))
    if (writer === null) continue // core never introduced itself
    if (writer.value.author !== event.author) continue // signed by someone else

    await host.ackWriter(node.from.key)

    // Keyed by (time, id), so applying the same event twice -- which happens
    // whenever two peers relay the same block -- is idempotent.
    if (event.type === 'post:create') {
      await view.put(postKey(event), record(event, writer.value))
    } else if (event.type === 'post:reply') {
      await view.put(replyKey(event), record(event, writer.value))
    }

    // Any other known type (peer:hello) is transport-level and not social
    // state, so it is verified above and then deliberately dropped.
  }
}

/* ----------------------------------------------------------- materialising --- */

// Adds the presentation fields the UI wants but the view should not store,
// because they are derived and would go stale.
function decorate(post) {
  return {
    ...post,
    fingerprint: fingerprint(post.author),
    label: label(post.displayName, post.author)
  }
}

async function repliesTo(view, id) {
  const out = []
  for await (const entry of view.createReadStream(under('replies/' + id + '/'))) {
    out.push(decorate(entry.value))
  }
  return out
}

// The feed the foreground renders: newest `limit` posts in chronological order,
// each with its replies already attached.
async function materialize(view, { limit = DEFAULT_LIMIT } = {}) {
  const posts = []

  // Read backwards so a long-lived Space does not have to be walked in full
  // just to render the tail of it.
  for await (const entry of view.createReadStream({
    ...under('posts/'),
    reverse: true,
    limit
  })) {
    posts.push(entry.value)
  }

  posts.reverse()

  const feed = []
  for (const post of posts) {
    feed.push({ ...decorate(post), replies: await repliesTo(view, post.id) })
  }

  return feed
}

// Writer roster, for `/writers`. Membership is observable, not secret.
async function writers(view) {
  const out = []
  for await (const entry of view.createReadStream(under('writers/'))) {
    out.push({
      core: entry.key.slice('writers/'.length),
      author: entry.value.author,
      displayName: entry.value.displayName,
      label: label(entry.value.displayName, entry.value.author)
    })
  }
  return out
}

module.exports = {
  VIEW_NAME,
  DEFAULT_LIMIT,
  open,
  close,
  apply,
  materialize,
  writers,
  writerKey,
  postKey,
  replyKey,
  under
}
