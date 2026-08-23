const { test } = require('brittle')
const b4a = require('b4a')
const os = require('bare-os')
const path = require('bare-path')
const fs = require('bare-fs').promises
const crypto = require('hypercore-crypto')

const { connectionId } = require('../workers/network.js')
const protocol = require('../lib/protocol.js')
const identityStore = require('../lib/identity.js')
const spaceInfo = require('../lib/space.js')

const { PROTOCOL_VERSION, buildEvent, signEvent, validateEvent, parseEvent, sanitizeText } =
  protocol

const ESC = '\u001b'

/* ---------------------------------------------------------------- helpers --- */

function tmpdir(t) {
  const dir = path.join(os.tmpdir(), 'pulse-test-' + b4a.toString(crypto.randomBytes(8), 'hex'))
  t.teardown(() => fs.rm(dir, { recursive: true, force: true }))
  return dir
}

// A signer that is not tied to a stored identity, for protocol-level tests.
function signer() {
  const keyPair = crypto.keyPair()

  return {
    publicKey: b4a.toString(keyPair.publicKey, 'hex'),
    sign: (bytes) => crypto.sign(bytes, keyPair.secretKey)
  }
}

function signedPost(author, text = 'hello') {
  const built = buildEvent({ type: 'post:create', author: author.publicKey, payload: { text } })
  return signEvent(built.event, author.sign)
}

// Everything crosses protomux as JSON, so tests validate what actually arrives.
function overTheWire(event) {
  return JSON.parse(JSON.stringify(event))
}

/* ------------------------------------------------------------ dev space --- */

test('the Space key and topic are deterministic, so peers need no invite', (t) => {
  t.is(spaceInfo.genesisKey().byteLength, 32)
  t.is(spaceInfo.topic().byteLength, 32, 'hyperswarm requires a 32-byte topic')

  t.ok(
    b4a.equals(spaceInfo.genesisKey(), spaceInfo.genesisKey()),
    'every Pulse instance derives the same Space'
  )
  t.absent(
    b4a.equals(spaceInfo.genesisKey('General'), spaceInfo.genesisKey('Other')),
    'different Space names are different Spaces'
  )
  t.absent(
    b4a.equals(spaceInfo.genesisKey(), spaceInfo.topic()),
    'the topic is the discovery key, never the Space key itself'
  )
})

test('connectionId is a short stable hex id', (t) => {
  t.is(connectionId(b4a.alloc(32, 0xab)), 'ababab')
})

/* --------------------------------------------------------- sanitisation --- */

test('sanitizeText strips terminal control sequences', (t) => {
  t.is(sanitizeText(ESC + '[31mred' + ESC + '[0m'), '[31mred[0m', 'ESC itself is removed')
  t.is(sanitizeText('a\u0007b'), 'ab', 'bell')
  t.is(sanitizeText('a\u0008\u007fb'), 'ab', 'backspace and delete')
  t.is(sanitizeText('a\u009bb'), 'ab', 'C1 control')
  t.is(sanitizeText('one\ntwo\rthree\tfour'), 'one two three four', 'newlines become spaces')
  t.is(sanitizeText('  padded   out  '), 'padded out', 'whitespace collapsed and trimmed')
  t.is(sanitizeText('a\u200bb\u202eC'), 'abC', 'zero width and bidi override')
  t.is(sanitizeText('\ud800lone'), 'lone', 'unpaired high surrogate')
  t.is(sanitizeText('café ❤️'), 'café ❤️', 'real text survives')
  t.is(sanitizeText(42), '', 'non-strings become empty')
})

test('sanitizeText is idempotent, so signed bytes are stable', (t) => {
  for (const input of [ESC + '[2Jclear', 'a\u200b b ', 'plain text']) {
    t.is(sanitizeText(sanitizeText(input)), sanitizeText(input), JSON.stringify(input))
  }
})

test('charLength counts code points, not utf16 units', (t) => {
  t.is(protocol.charLength('❤️'), 2)
  t.is(protocol.charLength('😀'), 1, 'an emoji costs one character')
})

/* ------------------------------------------------------- valid envelopes --- */

test('every event type round-trips build, sign, wire and verify', (t) => {
  const author = signer()

  const cases = [
    ['peer:hello', { displayName: 'fabian', publicKey: author.publicKey }],
    ['post:create', { text: 'hello' }],
    ['post:reply', { parentId: protocol.randomId(), text: 'hi back' }]
  ]

  for (const [type, payload] of cases) {
    const built = buildEvent({ type, author: author.publicKey, payload })
    t.ok(built.ok, `${type} builds`)

    const event = signEvent(built.event, author.sign)
    t.is(event.protocol, PROTOCOL_VERSION, `${type} carries the protocol version`)
    t.is(event.signature.length, 128, `${type} is signed`)

    const parsed = parseEvent(overTheWire(event))
    t.ok(parsed.ok, `${type} verifies after the wire`)
    t.alike(parsed.event, event, `${type} normalises to the same envelope`)
  }
})

test('signing ignores payload key order and unknown keys', (t) => {
  const author = signer()
  const parentId = protocol.randomId()

  const a = buildEvent({
    type: 'post:reply',
    author: author.publicKey,
    payload: { parentId, text: 'hi' }
  })
  const b = buildEvent({
    type: 'post:reply',
    author: author.publicKey,
    payload: { text: 'hi', parentId, colour: 'red' },
    id: a.event.id,
    createdAt: a.event.createdAt
  })

  t.alike(protocol.signable(a.event), protocol.signable(b.event), 'canonical bytes match')
  t.absent('colour' in b.event.payload, 'unknown keys are dropped, never signed')

  // A peer padding a valid event with extra keys cannot invalidate it.
  const signed = signEvent(a.event, author.sign)
  const padded = { ...overTheWire(signed), extra: 'junk', payload: { ...signed.payload, x: 1 } }
  t.ok(parseEvent(padded).ok, 'extra keys are ignored on the way in')
})

test('the signature covers every envelope field', (t) => {
  const author = signer()
  const event = overTheWire(signedPost(author))

  const tampered = {
    text: { ...event, payload: { text: 'goodbye' } },
    id: { ...event, id: protocol.randomId() },
    createdAt: { ...event, createdAt: event.createdAt - 1000 },
    type: { ...event, type: 'peer:hello' }
  }

  for (const [field, mutated] of Object.entries(tampered)) {
    const result = parseEvent(mutated)
    t.absent(result.ok, `tampering with ${field} is caught`)
  }
})

/* ---------------------------------------------------------- security cases --- */

test('malformed and hostile events are rejected with a reason', (t) => {
  const author = signer()
  const good = overTheWire(signedPost(author))
  const reason = (event) => parseEvent(event).reason

  t.is(reason(null), 'not-an-object', 'null')
  t.is(reason('hello'), 'not-an-object', 'a bare string')
  t.is(reason([good]), 'not-an-object', 'an array')
  t.is(reason({}), 'unsupported-protocol', 'no protocol field')
  t.is(reason({ ...good, protocol: 2 }), 'unsupported-protocol', 'a future Pulse')
  t.is(reason({ ...good, protocol: '1' }), 'unsupported-protocol', 'a stringy version')
  t.is(reason({ ...good, type: 'post:react' }), 'unknown-type', 'an unimplemented type')
  t.is(reason({ ...good, type: 42 }), 'unknown-type', 'a non-string type')
  t.is(reason({ ...good, id: '' }), 'bad-id', 'an empty id')
  t.is(reason({ ...good, id: 'not-hex' }), 'bad-id', 'a non-hex id')
  t.is(reason({ ...good, author: 'nope' }), 'bad-author', 'a malformed author')
  t.is(reason({ ...good, createdAt: 0 }), 'bad-created-at', 'the epoch')
  t.is(reason({ ...good, createdAt: 'now' }), 'bad-created-at', 'a stringy timestamp')
  t.is(reason({ ...good, createdAt: 1.5e12 + 0.5 }), 'bad-created-at', 'a fractional timestamp')
  t.is(
    reason({ ...good, createdAt: Date.now() + 5 * 86400000 }),
    'created-at-in-future',
    'the future'
  )
  t.is(reason({ ...good, signature: undefined }), 'bad-signature-format', 'no signature')
  t.is(reason({ ...good, signature: 'ab' }), 'bad-signature-format', 'a short signature')
  t.is(reason({ ...good, payload: null }), 'payload-not-an-object', 'a null payload')
  t.is(reason({ ...good, payload: 'text' }), 'payload-not-an-object', 'a string payload')
  t.is(reason({ ...good, payload: {} }), 'text:not-a-string', 'a missing field')
})

test('post text limits are enforced', (t) => {
  const author = signer()
  const build = (text) =>
    buildEvent({ type: 'post:create', author: author.publicKey, payload: { text } })

  t.ok(build('a').ok, '1 character is allowed')
  t.ok(build('a'.repeat(500)).ok, '500 characters is allowed')
  t.is(build('a'.repeat(501)).reason, 'text:too-long', '501 characters is not')
  t.is(build('').reason, 'text:empty', 'a blank post')
  t.is(build('   ').reason, 'text:empty', 'a whitespace-only post')
  t.is(build('\u0007\u0008').reason, 'text:empty', 'only control characters')
  t.is(build(ESC + '[2J').event.payload.text, '[2J', 'an escape sequence loses its ESC')
  t.is(build('a'.repeat(100000)).reason, 'text:absurdly-long', 'an absurd post is rejected early')
})

test('display name limits are enforced', (t) => {
  const author = signer()
  const build = (displayName) =>
    buildEvent({
      type: 'peer:hello',
      author: author.publicKey,
      payload: { displayName, publicKey: author.publicKey }
    })

  t.ok(build('f').ok, '1 character is allowed')
  t.ok(build('f'.repeat(32)).ok, '32 characters is allowed')
  t.is(build('f'.repeat(33)).reason, 'displayName:too-long', '33 characters is not')
  t.is(build('').reason, 'displayName:empty', 'a blank name')
})

test('a post signed by one key cannot claim another author', (t) => {
  const alice = signer()
  const mallory = signer()

  // Mallory builds a post that names Alice as the author and signs it herself.
  const built = buildEvent({
    type: 'post:create',
    author: alice.publicKey,
    payload: { text: 'alice would never say this' }
  })
  const forged = signEvent(built.event, mallory.sign)

  t.is(
    parseEvent(overTheWire(forged)).reason,
    'invalid-signature',
    'the author field is not trusted'
  )
})

test('peer:hello cannot introduce a key other than its own author', (t) => {
  const alice = signer()
  const bob = signer()

  const built = buildEvent({
    type: 'peer:hello',
    author: alice.publicKey,
    payload: { displayName: 'alice', publicKey: bob.publicKey }
  })

  t.is(built.reason, 'publicKey:author-mismatch')
})

test('control characters in remote text never survive validation', (t) => {
  const author = signer()

  // A peer that signs sanitised text is accepted, and what it signed is clean.
  const honest = signedPost(author, 'hello' + ESC + '[31m world')
  t.absent(honest.payload.text.includes(ESC), 'sanitised before signing')
  t.ok(parseEvent(overTheWire(honest)).ok, 'and still verifies')

  // A peer that signs the sanitised form but puts raw escapes on the wire has
  // tampered with the payload, so the signature no longer matches.
  const smuggled = { ...overTheWire(honest), payload: { text: ESC + '[2Jwiped' } }
  t.is(parseEvent(smuggled).reason, 'invalid-signature', 'smuggled escapes are caught')
})

test('validateEvent and verifyEvent never throw on garbage', (t) => {
  const inputs = [
    undefined,
    NaN,
    { protocol: 1, type: 'post:create', id: 1, author: [], createdAt: {}, payload: [] },
    {
      protocol: 1,
      type: 'post:create',
      id: 'a'.repeat(32),
      author: 'z'.repeat(64),
      createdAt: Date.now(),
      payload: { text: 'x' },
      signature: 'q'.repeat(128)
    }
  ]

  for (const input of inputs) {
    t.execution(() => validateEvent(input), 'validateEvent survives ' + JSON.stringify(input))
    t.execution(() => parseEvent(input), 'parseEvent survives ' + JSON.stringify(input))
  }

  t.absent(protocol.verifyEvent({ type: 'nope' }), 'an unknown type cannot verify')
  t.absent(identityStore.verify('data', 'not-hex', 'not-hex'), 'verify() rejects junk keys')
})

/* ---------------------------------------------------------------- identity --- */

test('identity is created once and reloaded unchanged', async (t) => {
  const dir = tmpdir(t)

  t.is(await identityStore.loadIdentity(dir), null, 'no identity on first launch')

  const created = await identityStore.createIdentity(dir, 'fabian')
  const fingerprint = created.getFingerprint()

  t.is(fingerprint.length, 6, 'the fingerprint is six hex characters')
  t.is(created.publicKeyHex.slice(0, 6), fingerprint, 'derived from the public key')
  t.is(created.getPublicIdentity().label, `fabian · @${fingerprint}`)

  // Launch 2: a fresh load of the same storage directory, as after a restart.
  const reloaded = await identityStore.loadIdentity(dir)
  t.is(reloaded.publicKeyHex, created.publicKeyHex, 'the same key across restarts')
  t.is(reloaded.getFingerprint(), fingerprint, 'the same fingerprint across restarts')
  t.is(reloaded.displayName, 'fabian', 'the display name persists')

  // loadOrCreateIdentity must not mint a new key when one already exists.
  const again = await identityStore.loadOrCreateIdentity(dir, { displayName: 'someone-else' })
  t.is(again.publicKeyHex, created.publicKeyHex, 'no new key per boot')
  t.is(again.displayName, 'fabian', 'and no silent rename')

  // Launch 3: identity storage deleted on purpose.
  t.ok(await identityStore.resetIdentity(dir), 'reset removes the identity file')
  t.is(await identityStore.loadIdentity(dir), null, 'and it is gone')

  const replacement = await identityStore.createIdentity(dir, 'fabian')
  t.absent(replacement.publicKeyHex === created.publicKeyHex, 'a reset yields a new identity')
})

test('identity is not written into the repository', async (t) => {
  const dir = tmpdir(t)
  await identityStore.createIdentity(dir, 'fabian')

  t.is(identityStore.identityFile(dir), path.join(dir, 'identity.json'))
  t.absent(
    await fs.stat(path.join(dir, 'identity.json')).then(
      () => false,
      () => true
    )
  )
})

test('display names are metadata, not identity', async (t) => {
  const a = tmpdir(t)
  const b = tmpdir(t)

  const one = await identityStore.createIdentity(a, 'fabian')
  const two = await identityStore.createIdentity(b, 'fabian')

  t.is(one.displayName, two.displayName, 'two people may share a display name')
  t.absent(one.publicKeyHex === two.publicKeyHex, 'but never a public key')
  t.absent(one.getFingerprint() === two.getFingerprint(), 'the fingerprint tells them apart')
})

test('display names are validated and sanitised', async (t) => {
  const dir = tmpdir(t)

  t.is(identityStore.validateDisplayName('  fabian  ').displayName, 'fabian', 'trimmed')
  t.is(identityStore.validateDisplayName('fa' + ESC + '[31mbian').displayName, 'fa[31mbian')
  t.absent(identityStore.validateDisplayName('').ok, 'empty is refused')
  t.absent(identityStore.validateDisplayName('n'.repeat(33)).ok, 'over 32 is refused')
  t.absent(identityStore.validateDisplayName(7).ok, 'non-strings are refused')

  await t.exception(identityStore.createIdentity(dir, ''), /cannot be empty/)
  t.is(await identityStore.loadIdentity(dir), null, 'a refused name creates nothing')
})

test('a corrupt identity file is refused, never silently replaced', async (t) => {
  const dir = tmpdir(t)
  const created = await identityStore.createIdentity(dir, 'fabian')
  const file = identityStore.identityFile(dir)

  await fs.writeFile(file, 'not json at all')
  await t.exception(identityStore.loadIdentity(dir), /not valid JSON/)

  const record = JSON.parse(
    JSON.stringify({
      version: 1,
      publicKey: b4a.toString(crypto.keyPair().publicKey, 'hex'),
      secretKey: b4a.toString(crypto.keyPair().secretKey, 'hex'),
      displayName: 'mallory',
      createdAt: Date.now()
    })
  )
  await fs.writeFile(file, JSON.stringify(record))
  await t.exception(identityStore.loadIdentity(dir), /does not match/, 'mismatched key pair')

  await fs.writeFile(file, JSON.stringify({ ...created._record(), version: 99 }))
  await t.exception(identityStore.loadIdentity(dir), /unsupported identity version/)
})

test('a stored identity signs events the protocol can verify', async (t) => {
  const dir = tmpdir(t)
  const identity = await identityStore.createIdentity(dir, 'fabian')

  const built = buildEvent({
    type: 'post:create',
    author: identity.publicKeyHex,
    payload: { text: 'hello' }
  })
  const event = signEvent(built.event, (bytes) => identity.sign(bytes))

  const parsed = parseEvent(overTheWire(event))
  t.ok(parsed.ok, 'a real identity produces verifiable events')
  t.is(parsed.event.author, identity.publicKeyHex)
  t.ok(identity.verify(protocol.signable(event), event.signature, identity.publicKeyHex))
})

/* ------------------------------------------------------- apply determinism --- */

// Autobase replays and reorders `apply`, so any check that consults the wall
// clock would let two peers reach different views of the same log.
test('validation is deterministic when the clock is ignored', (t) => {
  const author = signer()
  const future = Date.now() + 5 * 86400000

  const built = buildEvent({
    type: 'post:create',
    author: author.publicKey,
    payload: { text: 'from a fast clock' },
    createdAt: future
  })

  const event = overTheWire(signEvent(built.event, author.sign))

  t.is(parseEvent(event).reason, 'created-at-in-future', 'rejected on the wire')
  t.ok(parseEvent(event, { clock: false }).ok, 'accepted when replaying a log')

  // The lower bound is a constant, so it stays enforced either way.
  const ancient = overTheWire(
    signEvent(
      buildEvent({
        type: 'post:create',
        author: author.publicKey,
        payload: { text: 'before Pulse existed' },
        createdAt: 1000
      }).event,
      author.sign
    )
  )

  t.is(parseEvent(ancient, { clock: false }).reason, 'bad-created-at', 'still bounded below')
})

test('a space:writer binding cannot claim a key it does not sign for', (t) => {
  const author = signer()
  const core = b4a.toString(crypto.randomBytes(32), 'hex')

  const built = buildEvent({
    type: 'space:writer',
    author: author.publicKey,
    payload: { writerKey: core, displayName: 'fabian' }
  })

  t.ok(built.ok, 'a well-formed binding builds')

  const event = overTheWire(signEvent(built.event, author.sign))
  t.ok(parseEvent(event).ok, 'and verifies')
  t.is(parseEvent(event).event.payload.writerKey, core, 'carrying the writer core key')

  // The signature covers writerKey, so a peer cannot rewrite the binding to
  // point at its own core while keeping someone else's identity.
  t.absent(
    parseEvent({ ...event, payload: { ...event.payload, writerKey: core.replace(/^../, 'ff') } })
      .ok,
    'a tampered binding does not verify'
  )
})
