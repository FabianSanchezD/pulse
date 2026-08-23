const { test } = require('brittle')
const b4a = require('b4a')

const { deriveTopic, fingerprint, DEV_SPACE } = require('../workers/network.js')
const { createEvent, validateEvent, PROTOCOL_VERSION } = require('../workers/protocol.js')

test('dev space topic is 32 bytes and deterministic', (t) => {
  const a = deriveTopic(DEV_SPACE)
  const b = deriveTopic(DEV_SPACE)

  t.is(a.byteLength, 32, 'hyperswarm requires a 32-byte topic')
  t.ok(b4a.equals(a, b), 'every Pulse instance derives the same topic')
  t.absent(b4a.equals(a, deriveTopic('other-space')), 'different spaces differ')
})

test('fingerprint is a short stable hex id', (t) => {
  const key = b4a.alloc(32, 0xab)
  t.is(fingerprint(key), 'ababab')
})

test('createEvent produces a valid protocol message', (t) => {
  const event = createEvent('hello', { message: 'hi' }, 'alice-1')

  t.is(event.protocol, PROTOCOL_VERSION)
  t.is(event.type, 'hello')
  t.is(validateEvent(event), event, 'round-trips validation')
  t.alike(validateEvent(JSON.parse(JSON.stringify(event))), event, 'survives the wire')
})

test('validateEvent rejects malformed input', (t) => {
  const base = createEvent('hello', { message: 'hi' }, 'alice-1')

  t.is(validateEvent(null), null, 'null')
  t.is(validateEvent('hello'), null, 'not an object')
  t.is(validateEvent({ ...base, protocol: 2 }), null, 'wrong protocol version')
  t.is(validateEvent({ ...base, type: 'post' }), null, 'unknown type')
  t.is(validateEvent({ ...base, id: '' }), null, 'empty id')
  t.is(validateEvent({ ...base, payload: null }), null, 'missing payload')
  t.is(validateEvent({ ...base, payload: { message: 7 } }), null, 'non-string message')
})
