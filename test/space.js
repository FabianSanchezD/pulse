// Integration tests for the persistent replicated Space.
//
// These run against real Corestore storage, a real Autobase and real hypercore
// replication -- no mocks. Peers are joined with a SecretStream pair, which is
// what a Hyperswarm connection is once it is established, and each peer wires it
// up exactly the way the worker does: `store.replicate(connection)` for the
// cores plus `space.addStream(connection)` for the wakeup protocol.

const { test } = require('brittle')
const b4a = require('b4a')
const os = require('bare-os')
const path = require('bare-path')
const fs = require('bare-fs').promises
const crypto = require('hypercore-crypto')
const Corestore = require('corestore')
const SecretStream = require('@hyperswarm/secret-stream')

const PulseSpace = require('../workers/space.js')
const identityStore = require('../lib/identity.js')
const protocol = require('../lib/protocol.js')

// Replication over a local pipe is fast, but Autobase still has to linearize
// and reapply, so convergence is polled rather than assumed.
const SETTLE_TIMEOUT = 30000
const POLL_INTERVAL = 50

/* ---------------------------------------------------------------- helpers --- */

function tmpdir(t) {
  const dir = path.join(os.tmpdir(), 'pulse-space-' + b4a.toString(crypto.randomBytes(8), 'hex'))
  t.teardown(() => fs.rm(dir, { recursive: true, force: true }), { order: 1000 })
  return dir
}

// Opens (or reopens) one device: its own identity on disk, its own Corestore.
// Reopening the same directory is exactly what a restart is.
async function open(dir, displayName) {
  const identity =
    (await identityStore.loadIdentity(dir)) ??
    (await identityStore.createIdentity(dir, displayName))

  const store = new Corestore(path.join(dir, 'corestore'))
  const space = new PulseSpace({ store, identity })

  space.on('error', () => {})
  space.on('warning', () => {})

  await space.ready()

  return { dir, displayName, identity, store, space }
}

async function close(peer) {
  await peer.space.close()
  await peer.store.close()
}

async function restart(peer) {
  await close(peer)
  return open(peer.dir, peer.displayName)
}

function connect(a, b) {
  const s1 = new SecretStream(true)
  const s2 = new SecretStream(false)

  s1.on('error', () => {})
  s2.on('error', () => {})
  s1.rawStream.pipe(s2.rawStream).pipe(s1.rawStream)

  for (const [peer, stream] of [
    [a, s1],
    [b, s2]
  ]) {
    peer.store.replicate(stream)
    peer.space.addStream(stream)
  }

  return () => {
    s1.destroy()
    s2.destroy()
  }
}

const texts = async (peer) => (await peer.space.getFeed()).map((post) => post.text)

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Polls until `check` returns truthy. Returns false on timeout rather than
// throwing, so the assertion that follows reports the actual feed contents.
async function until(check, timeout = SETTLE_TIMEOUT) {
  const deadline = Date.now() + timeout

  while (Date.now() < deadline) {
    if (await check()) return true
    await sleep(POLL_INTERVAL)
  }

  return false
}

function sameFeed(...lists) {
  const [first, ...rest] = lists.map((list) => JSON.stringify(list))
  return rest.every((other) => other === first)
}

function converged(...peers) {
  return until(async () => {
    const feeds = []
    for (const peer of peers) feeds.push(await texts(peer))
    return sameFeed(...feeds) && feeds[0].length > 0
  })
}

/* ------------------------------------------------------------------ tests --- */

test('TEST A - a post survives a restart, from Corestore and nothing else', async (t) => {
  t.timeout(SETTLE_TIMEOUT)
  const dir = tmpdir(t)

  let alice = await open(path.join(dir, 'alice'), 'alice')
  await alice.space.post('P1')

  t.alike(await texts(alice), ['P1'], 'the write is visible immediately, with no peers')

  alice = await restart(alice)
  t.alike(await texts(alice), ['P1'], 'and is still there after a restart')

  // Proof it came from the replicated log rather than a cache: the post carries
  // the signing identity, which only the Autobase knows about.
  const [post] = await alice.space.getFeed()
  t.is(post.author, alice.identity.publicKeyHex, 'attributed to the stored identity')
  t.is(post.displayName, 'alice')

  await close(alice)
})

test('TEST B - a post replicates to a connected peer', async (t) => {
  t.timeout(SETTLE_TIMEOUT)
  const dir = tmpdir(t)

  const alice = await open(path.join(dir, 'alice'), 'alice')
  const fabian = await open(path.join(dir, 'fabian'), 'fabian')
  const cut = connect(alice, fabian)

  await fabian.space.post('hello')

  t.ok(await converged(alice, fabian), 'both peers agree')
  t.alike(await texts(alice), ['hello'], 'alice received it')

  const [post] = await alice.space.getFeed()
  t.is(post.author, fabian.identity.publicKeyHex, 'signed by fabian, not re-signed by alice')
  t.is(post.displayName, 'fabian', 'the name arrived with the writer binding')

  cut()
  await close(alice)
  await close(fabian)
})

test('TEST C - an offline peer catches up when it comes back', async (t) => {
  t.timeout(SETTLE_TIMEOUT * 2)
  const dir = tmpdir(t)

  let alice = await open(path.join(dir, 'alice'), 'alice')
  const fabian = await open(path.join(dir, 'fabian'), 'fabian')
  let cut = connect(alice, fabian)

  await fabian.space.post('hello')
  t.ok(await converged(alice, fabian), 'alice is in sync before going away')

  // Alice closes Pulse entirely.
  cut()
  await close(alice)

  await fabian.space.post('second message')
  t.alike(await texts(fabian), ['hello', 'second message'], 'fabian posts alone')

  // Alice starts Pulse again and reconnects.
  alice = await open(path.join(dir, 'alice'), 'alice')
  t.alike(await texts(alice), ['hello'], 'she starts with only what she had on disk')

  cut = connect(alice, fabian)

  t.ok(await converged(alice, fabian), 'and converges after reconnecting')
  t.alike(await texts(alice), ['hello', 'second message'], 'including what she missed')

  cut()
  await close(alice)
  await close(fabian)
})

test('TEST D - both peers can write and converge', async (t) => {
  t.timeout(SETTLE_TIMEOUT)
  const dir = tmpdir(t)

  const alice = await open(path.join(dir, 'alice'), 'alice')
  const fabian = await open(path.join(dir, 'fabian'), 'fabian')
  const cut = connect(alice, fabian)

  await fabian.space.post('A1')
  await alice.space.post('B1')
  await fabian.space.post('A2')
  await alice.space.post('B2')

  t.ok(await converged(alice, fabian), 'no leader, no server, still one feed')

  const feed = await texts(alice)
  t.is(feed.length, 4, 'every write survived')
  for (const text of ['A1', 'A2', 'B1', 'B2']) t.ok(feed.includes(text), `${text} is present`)

  const writers = await alice.space.getWriters()
  t.is(writers.length, 2, 'two writers authorised themselves')

  cut()
  await close(alice)
  await close(fabian)
})

test('TEST E - near-simultaneous writes reach the same ordering', async (t) => {
  t.timeout(SETTLE_TIMEOUT * 2)
  const dir = tmpdir(t)

  const alice = await open(path.join(dir, 'alice'), 'alice')
  const fabian = await open(path.join(dir, 'fabian'), 'fabian')
  const cut = connect(alice, fabian)

  // Interleaved without waiting for replication in between: each round is a
  // causal fork that Autobase has to linearize identically on both sides.
  for (let i = 0; i < 5; i++) {
    await Promise.all([alice.space.post('alice-' + i), fabian.space.post('fabian-' + i)])
  }

  t.ok(await converged(alice, fabian), 'the two views are identical')

  const feed = await texts(alice)
  t.is(feed.length, 10, 'nothing was lost to the forks')
  t.alike(await texts(fabian), feed, 'and the ordering matches, not just the contents')

  cut()
  await close(alice)
  await close(fabian)
})

test('TEST F - forged and malformed blocks cannot corrupt the view', async (t) => {
  t.timeout(SETTLE_TIMEOUT)
  const dir = tmpdir(t)

  const alice = await open(path.join(dir, 'alice'), 'alice')
  await alice.space.post('genuine')

  const stranger = crypto.keyPair()
  const strangerHex = b4a.toString(stranger.publicKey, 'hex')

  const build = (author, payload, type = 'post:create') =>
    protocol.buildEvent({ type, author, payload }).event

  // A valid post, signed by a key that this writer core is not bound to. The
  // signature verifies; the block must still be refused, or anyone could replay
  // somebody else's posts into their own log.
  const foreign = protocol.signEvent(build(strangerHex, { text: 'not mine to post' }), (bytes) =>
    crypto.sign(bytes, stranger.secretKey)
  )

  // A post from the right author whose signature has been tampered with.
  const tampered = {
    ...protocol.signEvent(build(alice.identity.publicKeyHex, { text: 'tampered' }), (bytes) =>
      alice.identity.sign(bytes)
    ),
    signature: 'ff'.repeat(64)
  }

  const garbage = [
    foreign,
    tampered,
    null,
    'not an event',
    42,
    [],
    { protocol: 99 },
    { ...tampered, payload: null },
    { ...tampered, createdAt: 'yesterday' },
    // A reply pointing at a post that does not exist.
    protocol.signEvent(
      build(
        alice.identity.publicKeyHex,
        { parentId: 'ab'.repeat(16), text: 'orphan' },
        'post:reply'
      ),
      (bytes) => alice.identity.sign(bytes)
    )
  ]

  for (const block of garbage) {
    await alice.space.base.append(block, { optimistic: true })
  }

  await alice.space.base.update()

  t.alike(await texts(alice), ['genuine'], 'the view is unchanged')

  const authors = (await alice.space.getFeed()).map((post) => post.author)
  t.absent(authors.includes(strangerHex), 'the stranger never appears')

  // Still fully functional afterwards: nothing was left in a broken state.
  await alice.space.post('after the garbage')
  t.alike(await texts(alice), ['genuine', 'after the garbage'], 'writes still work')

  await close(alice)
})

test('TEST G - repeated open/close cycles do not corrupt storage', async (t) => {
  t.timeout(SETTLE_TIMEOUT)
  const dir = tmpdir(t)

  let alice = await open(path.join(dir, 'alice'), 'alice')
  const firstWriter = alice.space.writerKey

  for (let i = 0; i < 4; i++) {
    await alice.space.post('cycle-' + i)
    alice = await restart(alice)
  }

  t.alike(
    await texts(alice),
    ['cycle-0', 'cycle-1', 'cycle-2', 'cycle-3'],
    'every cycle is intact and in order'
  )

  t.is(alice.space.writerKey, firstWriter, 'the writer core is stable across restarts')

  // The binding is appended once, not once per boot.
  const writers = await alice.space.getWriters()
  t.is(writers.length, 1, 'one writer record after five opens')

  await close(alice)
})

test('replies attach to their parent post', async (t) => {
  t.timeout(SETTLE_TIMEOUT)
  const dir = tmpdir(t)

  const alice = await open(path.join(dir, 'alice'), 'alice')
  const fabian = await open(path.join(dir, 'fabian'), 'fabian')
  const cut = connect(alice, fabian)

  await fabian.space.post('Need help with Autobase?')
  t.ok(await converged(alice, fabian))

  const [post] = await alice.space.getFeed()
  await alice.space.reply(post.id, 'I do.')

  const ok = await until(async () => {
    const feed = await fabian.space.getFeed()
    return feed.length === 1 && feed[0].replies.length === 1
  })

  t.ok(ok, 'the reply replicated')

  const feed = await fabian.space.getFeed()
  t.is(feed.length, 1, 'a reply is not a top-level post')
  t.is(feed[0].replies[0].text, 'I do.')
  t.is(feed[0].replies[0].author, alice.identity.publicKeyHex)

  cut()
  await close(alice)
  await close(fabian)
})

test('every peer derives the same Space with nothing exchanged', async (t) => {
  t.timeout(SETTLE_TIMEOUT)
  const dir = tmpdir(t)

  const alice = await open(path.join(dir, 'alice'), 'alice')
  const fabian = await open(path.join(dir, 'fabian'), 'fabian')

  t.ok(b4a.equals(alice.space.key, fabian.space.key), 'same Autobase key, never negotiated')
  t.ok(b4a.equals(alice.space.topic, fabian.space.topic), 'same swarm topic')
  t.not(alice.space.writerKey, fabian.space.writerKey, 'but distinct writer cores')

  // Nobody is a conventional Autobase writer: the genesis core is unwritable by
  // construction, which is what makes the Space joinable without an invite.
  t.absent(alice.space.base.writable, 'no peer is a member in the Autobase sense')

  await close(alice)
  await close(fabian)
})
