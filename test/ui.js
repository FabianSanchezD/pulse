// Tests for the foreground.
//
// Everything covered here is pure by construction -- the width helpers, the
// keymap, the state reducers and the renderer -- so none of it needs a terminal,
// a swarm or a worker. That is the payoff for keeping I/O in lib/ui/screen.js:
// the interesting half of the UI is testable, and the untestable half is small
// enough to read.

const { test } = require('brittle')

const ansi = require('../lib/ui/ansi.js')
const UIState = require('../lib/ui/state.js')
const layout = require('../lib/ui/layout.js')
const keys = require('../lib/ui/keys.js')
const protocol = require('../lib/protocol.js')

const { VIEWS, NETWORK } = UIState
const { render } = layout
const { map, ACTIONS } = keys

const ESC = String.fromCharCode(27)
const BEL = String.fromCharCode(7)

// Matches every escape sequence this UI is allowed to emit. Used to strip our
// own styling back off a frame so what remains can be checked for anything else.
const OUR_ESCAPES = /\u001b\[[0-9;?]*[A-Za-z]/g

// C0 and C1 control ranges, i.e. everything that could start or be part of a
// terminal command.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/

/* ------------------------------------------------------------- fixtures --- */

const NOW = 1740000000000

const key = (name, opts = {}) => ({
  name,
  sequence: opts.sequence ?? name,
  ctrl: opts.ctrl === true,
  meta: opts.meta === true,
  shift: opts.shift === true
})

const post = (id, name, fp, text, replies = []) => ({
  id,
  author: fp.repeat(10) + '0000',
  displayName: name,
  fingerprint: fp,
  label: `${name} · @${fp}`,
  createdAt: NOW - 60_000,
  text,
  replies
})

function feedState({ columns = 80, rows = 24 } = {}) {
  const state = new UIState({ version: '1.2.3' })

  state.columns = columns
  state.rows = rows
  state.identity = {
    publicKey: 'ab'.repeat(32),
    displayName: 'me',
    fingerprint: 'ababab',
    label: 'me · @ababab'
  }
  state.currentSpace = { name: 'General', id: 'abc123', writerKey: 'dead' }
  state.view = VIEWS.FEED
  state.networkStatus = NETWORK.P2P
  state.setPeople(
    [
      {
        publicKey: 'cd'.repeat(32),
        displayName: 'alice',
        fingerprint: 'cdcdcd',
        label: 'alice · @cdcdcd',
        connectedAt: NOW
      }
    ],
    1
  )
  state.setPosts([
    post('p1', 'fabian', '84ac19', 'Anyone figured out Autobase?', [
      {
        id: 'r1',
        label: 'alice · @912abc',
        fingerprint: '912abc',
        text: 'yes — table 4',
        createdAt: NOW
      }
    ]),
    post('p2', 'marco', '22df1a', 'Who needs a USB-C charger?')
  ])

  return state
}

/* ------------------------------------------------------------------ ansi --- */

test('ansi: width ignores the styling we add', (t) => {
  t.is(ansi.width('hello'), 5)
  t.is(ansi.width(ansi.boldCyan('hello')), 5, 'escapes occupy no columns')
  t.is(ansi.width(ansi.grey('') + ansi.red('')), 0)
})

test('ansi: width counts wide characters as two columns', (t) => {
  t.is(ansi.width('日本'), 4)
  t.is(ansi.width('a日'), 3)
})

test('ansi: pad and truncate produce exact widths', (t) => {
  t.is(ansi.width(ansi.pad('abc', 10)), 10)
  t.is(ansi.width(ansi.pad(ansi.green('abc'), 10)), 10, 'styled cells pad to the same width')
  t.is(ansi.width(ansi.truncate('abcdefghij', 5)), 5)
  t.is(ansi.truncate('abcdefghij', 5), 'abcd…')
  t.is(ansi.truncate('abc', 10), 'abc', 'no ellipsis when it fits')
  t.is(ansi.pad('', 0), '')
})

test('ansi: truncating a styled string closes the style', (t) => {
  const cut = ansi.truncate(ansi.green('abcdefghij'), 5)
  t.ok(cut.endsWith('…'), 'ellipsis survives')
  t.ok(cut.includes(ansi.reset), 'colour is reset so it cannot bleed past the cut')
})

test('ansi: split never halves a surrogate pair', (t) => {
  // A single emoji is two UTF-16 units and two columns wide.
  const [head, rest] = ansi.split('🙂🙂', 3)
  t.is(head, '🙂', 'only the whole character that fits')
  t.is(rest, '🙂')
  t.is(ansi.width(head), 2)
})

test('ansi: wrap breaks a word longer than the line', (t) => {
  const lines = ansi.wrap('x'.repeat(25), 10)
  t.is(lines.length, 3)
  for (const line of lines) t.ok(ansi.width(line) <= 10)
  t.is(lines.join(''), 'x'.repeat(25), 'nothing is lost')
})

test('ansi: wrap keeps words whole when it can', (t) => {
  t.alike(ansi.wrap('the local social network', 12), ['the local', 'social', 'network'])
})

test('ansi: safe strips control bytes', (t) => {
  t.is(ansi.safe(ESC + '[31mred' + ESC + '[0m'), '[31mred[0m', 'only the ESC bytes go')
  t.is(ansi.safe('a\nb'), 'a b', 'newlines become spaces')
  t.is(ansi.safe('a' + BEL + 'b'), 'ab')
  t.is(ansi.safe(null), '')
  t.absent(CONTROL.test(ansi.safe(ESC + ']0;title' + BEL)), 'no control byte survives')
})

/* ----------------------------------------------------------------- state --- */

test('state: selection follows the post, not its position', (t) => {
  const state = feedState()

  state.selectedPost = 'p1'

  // Autobase reordered the feed and put a new post in front. An index-based
  // selection would now be pointing at something else.
  state.setPosts([post('p0', 'new', 'aaaaaa', 'first'), state.posts[0], state.posts[1]])

  t.is(state.selectedPost, 'p1', 'still the same post')
})

test('state: a selection that leaves the feed falls back to the newest', (t) => {
  const state = feedState()

  state.selectedPost = 'p1'
  state.setPosts([post('p9', 'x', 'aaaaaa', 'only')])

  t.is(state.selectedPost, 'p9')
})

test('state: navigation stops at both ends', (t) => {
  const state = feedState()

  state.selectFirst()
  t.is(state.selectedPost, 'p1')
  t.absent(state.moveSelection(-1), 'no move past the top')

  t.ok(state.moveSelection(1))
  t.is(state.selectedPost, 'p2')
  t.absent(state.moveSelection(1), 'no move past the bottom')
})

test('state: input refuses to exceed the protocol limit', (t) => {
  const state = feedState()

  state.beginPost()
  t.is(state.remaining, protocol.LIMITS.text.max)

  t.ok(state.insert('x'.repeat(protocol.LIMITS.text.max)))
  t.is(state.remaining, 0)

  t.absent(state.insert('y'), 'overflow is refused, not trimmed')
  t.is(state.remaining, 0, 'and the buffer is untouched')
  t.ok(state.notice !== null, 'the user is told why')
})

test('state: remaining is counted in code points', (t) => {
  const state = feedState()

  state.beginPost()
  state.insert('🙂')

  t.is(state.remaining, protocol.LIMITS.text.max - 1, 'an emoji is one character')
})

test('state: backspace pops a whole code point', (t) => {
  const state = feedState()

  state.beginPost()
  state.insert('a🙂')
  state.backspace()

  t.is(state.inputText, 'a', 'no half surrogate left behind')
})

test('state: the naming prompt cannot be cancelled', (t) => {
  const state = feedState()

  state.beginNaming(null)
  t.absent(state.cancelInput(), 'there is no feed to go back to yet')
  t.is(state.view, VIEWS.NAMING)
})

test('state: a snapshot replaces worker state and keeps UI state', (t) => {
  const state = feedState()

  state.selectedPost = 'p1'
  state.view = VIEWS.PEOPLE

  state.applySnapshot({
    identity: state.identity,
    space: { name: 'General', id: 'abc123', writerKey: 'dead' },
    posts: state.posts,
    peers: [],
    connections: 0,
    network: NETWORK.SEARCHING
  })

  t.is(state.selectedPost, 'p1', "selection is the foreground's and survives")
  t.is(state.view, VIEWS.PEOPLE, 'so is the current view')
  t.is(state.networkStatus, NETWORK.SEARCHING, 'the worker owns this')
})

test('state: notices expire', (t) => {
  const state = feedState()

  state.notify('hello', 1000)
  t.absent(state.expireNotice(1500), 'still fresh')
  t.ok(state.expireNotice(1000 + UIState.NOTICE_MS + 1))
  t.is(state.notice, null)
})

/* ------------------------------------------------------------------ keys --- */

test('keys: navigation shortcuts', (t) => {
  const state = feedState()

  t.is(map(key('j'), state).action, ACTIONS.DOWN)
  t.is(map(key('down'), state).action, ACTIONS.DOWN)
  t.is(map(key('k'), state).action, ACTIONS.UP)
  t.is(map(key('up'), state).action, ACTIONS.UP)
  t.is(map(key('p'), state).action, ACTIONS.POST)
  t.is(map(key('r'), state).action, ACTIONS.REPLY)
  t.is(map(key('u'), state).action, ACTIONS.PEOPLE)
  t.is(map(key('?'), state).action, ACTIONS.HELP)
  t.is(map(key('q'), state).action, ACTIONS.QUIT)
  t.is(map(key('escape'), state).action, ACTIONS.BACK)
})

test('keys: g and G are the same key with a modifier', (t) => {
  const state = feedState()

  t.is(map(key('g'), state).action, ACTIONS.TOP)
  t.is(map(key('g', { shift: true }), state).action, ACTIONS.BOTTOM)
})

test('keys: u and ? toggle their own views', (t) => {
  const state = feedState()

  state.view = VIEWS.PEOPLE
  t.is(map(key('u'), state).action, ACTIONS.BACK, 'u closes what u opened')

  state.view = VIEWS.HELP
  t.is(map(key('?'), state).action, ACTIONS.BACK)
})

test('keys: ctrl+c quits from every mode', (t) => {
  const state = feedState()

  t.is(map(key('c', { ctrl: true }), state).action, ACTIONS.QUIT)

  state.beginPost()
  t.is(map(key('c', { ctrl: true }), state).action, ACTIONS.QUIT)
})

test('keys: composing mode types text instead of firing shortcuts', (t) => {
  const state = feedState()

  state.beginPost()

  t.alike(map(key('q'), state), { action: ACTIONS.INSERT, text: 'q' }, 'q is a letter here')
  t.alike(map(key('space'), state), { action: ACTIONS.INSERT, text: ' ' })
  t.is(map(key('return'), state).action, ACTIONS.SUBMIT)
  t.is(map(key('backspace'), state).action, ACTIONS.BACKSPACE)
  t.is(map(key('escape'), state).action, ACTIONS.BACK)
})

test('keys: capital letters come from the sequence, not the name', (t) => {
  const state = feedState()

  state.beginPost()

  // This is how the decoder reports shift+a. Reading `name` would type 'a'.
  t.alike(map(key('a', { shift: true, sequence: 'A' }), state), {
    action: ACTIONS.INSERT,
    text: 'A'
  })
})

test('keys: a control sequence is never typed into the buffer', (t) => {
  const state = feedState()

  state.beginPost()

  // An unnamed cursor key: its sequence contains a raw ESC.
  t.is(map(key('f5', { sequence: ESC + '[15~' }), state).action, ACTIONS.NONE)
  t.absent(keys.typed(key('f5', { sequence: ESC + '[15~' })))
})

/* ---------------------------------------------------------------- layout --- */

// The single structural invariant: whatever the state, the frame is exactly the
// size of the terminal. Everything that could break a border breaks this.
function assertFrame(t, state, note) {
  const frame = render(state, NOW)

  t.is(frame.length, state.rows, `${note}: ${state.rows} rows`)

  for (const line of frame) {
    if (ansi.width(line) !== state.columns) {
      t.fail(
        `${note}: row is ${ansi.width(line)} columns, expected ${state.columns}: ${JSON.stringify(line)}`
      )
      return
    }
  }

  t.pass(`${note}: every row is ${state.columns} columns`)
}

test('layout: every view fills the frame exactly', (t) => {
  for (const view of [VIEWS.FEED, VIEWS.PEOPLE, VIEWS.HELP, VIEWS.BOOT, VIEWS.NAMING]) {
    const state = feedState()
    state.view = view
    assertFrame(t, state, view)
  }
})

test('layout: the frame survives every terminal size', (t) => {
  const sizes = [
    [24, 10],
    [30, 12],
    [40, 14],
    [55, 15],
    [56, 16],
    [80, 24],
    [120, 40],
    [200, 60]
  ]

  for (const [columns, rows] of sizes) {
    for (const view of [VIEWS.FEED, VIEWS.PEOPLE, VIEWS.HELP]) {
      const state = feedState({ columns, rows })
      state.view = view
      assertFrame(t, state, `${view} at ${columns}x${rows}`)
    }
  }
})

test('layout: a terminal below the minimum degrades instead of breaking', (t) => {
  for (const [columns, rows] of [
    [1, 1],
    [10, 4],
    [23, 9],
    [80, 3]
  ]) {
    const state = feedState({ columns, rows })
    assertFrame(t, state, `${columns}x${rows}`)
  }
})

test('layout: the sidebar is dropped rather than squeezed', (t) => {
  const wide = render(feedState({ columns: 60, rows: 24 }), NOW).join('\n')
  const narrow = render(feedState({ columns: 50, rows: 24 }), NOW).join('\n')

  t.ok(wide.includes('SPACES'), 'shown when there is room')
  t.absent(narrow.includes('SPACES'), 'dropped when there is not')
})

test('layout: an empty feed gets the empty state, not a blank pane', (t) => {
  const state = feedState()
  state.setPosts([])

  const frame = render(state, NOW).join('\n')

  t.ok(frame.includes("You're the first one here."))
  t.ok(frame.includes('looking for peers'))
  t.is(state.selectedPost, null)
  assertFrame(t, state, 'empty')
})

test('layout: network status never claims the machine is offline', (t) => {
  const state = feedState()

  state.setPeople([], 0)
  state.networkStatus = NETWORK.LOCAL
  const local = render(state, NOW).join('\n')

  t.ok(local.includes('LOCAL'))
  t.ok(local.includes('local history available'))
  t.absent(/offline/i.test(local), 'the word offline is never used')

  state.networkStatus = NETWORK.SEARCHING
  const searching = render(state, NOW).join('\n')
  t.ok(searching.includes('SEARCHING'))
  t.ok(searching.includes('0 peers'))

  state.setPeople(
    [{ publicKey: 'ab', displayName: 'a', fingerprint: 'ab', label: 'a · @ab', connectedAt: NOW }],
    1
  )
  state.networkStatus = NETWORK.P2P
  const p2p = render(state, NOW).join('\n')
  t.ok(p2p.includes('P2P'))
  t.ok(p2p.includes('1 peer'))
  t.absent(p2p.includes('1 peers'), 'singular, and not "1 peers"')
})

test('layout: peer count comes from people, not from sockets', (t) => {
  const state = feedState()

  // Four connections, two of which are duplicate sockets to the same two people.
  state.setPeople(
    [
      {
        publicKey: 'aa',
        displayName: 'alice',
        fingerprint: 'aa',
        label: 'alice · @aa',
        connectedAt: NOW
      },
      {
        publicKey: 'bb',
        displayName: 'bob',
        fingerprint: 'bb',
        label: 'bob · @bb',
        connectedAt: NOW
      }
    ],
    4
  )

  t.ok(render(state, NOW).join('\n').includes('2 peers'), 'people, not connections')
})

test('layout: the update state is surfaced without a second updater', (t) => {
  const state = feedState()

  state.updateStatus = { state: 'READY', version: '0.2.0' }
  t.ok(render(state, NOW).join('\n').includes('Pulse v0.2.0 ready'))

  state.updateStatus = { state: 'APPLIED', version: '0.2.0' }
  t.ok(render(state, NOW).join('\n').includes('updated to v0.2.0'))

  state.updateStatus = null
  t.ok(render(state, NOW).join('\n').includes('Pulse v1.2.3'), 'version when there is no news')
})

test('layout: relative times', (t) => {
  t.is(layout.ago(NOW, NOW), 'now')
  t.is(layout.ago(NOW - 44_000, NOW), 'now')
  t.is(layout.ago(NOW - 120_000, NOW), '2m')
  t.is(layout.ago(NOW - 3 * 3600_000, NOW), '3h')
  t.is(layout.ago(NOW - 5 * 86400_000, NOW), '5d')
  t.is(layout.ago(undefined, NOW), 'now', 'a missing timestamp does not render NaN')
})

test('layout: the composer counts down and marks overflow', (t) => {
  const state = feedState()

  state.beginPost()
  t.absent(render(state, NOW).join('\n').includes('500'), 'no counter until it matters')

  state.insert('x'.repeat(protocol.LIMITS.text.max - 20))
  t.ok(render(state, NOW).join('\n').includes('20'), 'counter appears near the limit')
})

/* -------------------------------------------------------- terminal safety --- */

test('layout: peer text cannot reach the terminal as a control sequence', (t) => {
  const state = feedState()

  const attacks = [
    ESC + '[2J' + ESC + '[H', // clear screen, home cursor
    ESC + ']0;pwned' + BEL, // OSC window title change
    ESC + '[1;1H', // absolute cursor move
    ESC + '[?1049l', // leave the alternate screen out from under us
    ESC + '[38;5;196m', // set a colour and never reset it
    'line\nbreak\r\n', // raw newlines, which would shift every row below
    '\u0000\u0007\u007f\u009b', // NUL, BEL, DEL, and a raw CSI introducer
    '\u200b\u202e' // zero width space and a right-to-left override
  ]

  for (const attack of attacks) {
    state.setPosts([
      {
        ...post('x1', attack, 'ffffff', attack),
        replies: [{ id: 'x1r', label: attack, fingerprint: 'ffffff', text: attack, createdAt: NOW }]
      }
    ])
    state.setPeople(
      [
        { publicKey: 'ff', displayName: attack, fingerprint: 'ff', label: attack, connectedAt: NOW }
      ],
      1
    )
    state.notify(attack, NOW)

    for (const view of [VIEWS.FEED, VIEWS.PEOPLE]) {
      state.view = view

      const frame = render(state, NOW).join('\n')

      // Strip the styling this UI emits. Anything left that is a control byte
      // got there from peer-controlled data, which is the bug being tested for.
      const residue = frame.replace(OUR_ESCAPES, '').replace(/\n/g, '')

      if (CONTROL.test(residue)) {
        t.fail(`control byte survived rendering of ${JSON.stringify(attack)} in ${view}`)
        return
      }

      assertFrame(t, state, `hostile ${view}`)
    }
  }

  t.pass('no control byte from peer data reaches the frame')
})

test('layout: a hostile string is rendered as inert text, not dropped silently', (t) => {
  const state = feedState()

  state.setPosts([post('x1', 'mallory', 'ffffff', ESC + '[2J cleared your screen')])

  const frame = render(state, NOW).join('\n')

  t.ok(frame.includes('cleared your screen'), 'the readable part is still shown')
  t.absent(frame.includes(ESC + '[2J'), 'the sequence is not')
})

test('layout: the frame holds up under a large feed and many peers', (t) => {
  // A deterministic sweep rather than a fuzz: enough posts to force scrolling,
  // enough peers to overflow the People card, text long enough to wrap and
  // words long enough to break, at sizes on both sides of every breakpoint.
  const posts = []
  for (let i = 0; i < 40; i++) {
    posts.push({
      ...post(
        'p' + i,
        'user' + i,
        String(i).padStart(6, '0'),
        i % 3 === 0 ? 'x'.repeat(200) : ('word' + i + ' ').repeat(20).trim()
      ),
      replies:
        i % 4 === 0
          ? [
              {
                id: 'r' + i,
                label: 'r · @' + i,
                fingerprint: 'aaaaaa',
                text: 'y'.repeat(90),
                createdAt: NOW
              }
            ]
          : []
    })
  }

  const peers = []
  for (let i = 0; i < 30; i++) {
    peers.push({
      publicKey: String(i).padStart(64, '0'),
      displayName: 'peer' + i,
      fingerprint: String(i).padStart(6, '0'),
      label: 'peer' + i + ' · @' + String(i).padStart(6, '0'),
      connectedAt: NOW - i * 1000
    })
  }

  for (const [columns, rows] of [
    [24, 10],
    [37, 11],
    [55, 14],
    [56, 15],
    [81, 25],
    [140, 45]
  ]) {
    const state = feedState({ columns, rows })

    state.setPosts(posts)
    state.setPeople(peers, 60)

    for (const view of [VIEWS.FEED, VIEWS.PEOPLE, VIEWS.HELP]) {
      state.view = view

      // Walk the selection across the whole feed at every size, which is what
      // exercises the viewport arithmetic.
      state.selectFirst()
      for (let i = 0; i < posts.length; i++) {
        assertFrame(t, state, `${view} ${columns}x${rows} #${i}`)
        state.moveSelection(1)
      }

      // And once while composing, which changes the composer row's shape.
      state.beginPost()
      state.insert('z'.repeat(300))
      assertFrame(t, state, `${view} ${columns}x${rows} composing`)
      state.cancelInput()
    }
  }
})
