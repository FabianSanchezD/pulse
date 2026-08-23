// Renders the Pulse TUI's states to stdout, from fixtures, with no worker and no
// terminal.
//
// The layout is a pure function of the UI projection, which is what makes this
// possible -- and being able to see every state without joining a swarm, waiting
// for a peer or provoking an error is most of why it is written that way.
//
//   bare scripts/preview.js            every state
//   bare scripts/preview.js feed       one of them
//   bare scripts/preview.js feed 100 30

const process = require('bare-process')

const UIState = require('../lib/ui/state.js')
const { render } = require('../lib/ui/layout.js')

const { VIEWS, NETWORK } = UIState

// Fixed so the output is stable: relative times are computed against this.
const NOW = 1740000000000

const IDENTITY = {
  publicKey: '84ac19bd7f2e4c1a9038475612ffca8d0b3e7a615c94d2380fe1b7a4c6d59e02',
  displayName: 'fabian',
  fingerprint: '84ac19',
  label: 'fabian · @84ac19'
}

const person = (displayName, fingerprint, minutes) => ({
  publicKey: fingerprint.repeat(10) + '0000',
  displayName,
  fingerprint,
  label: `${displayName} · @${fingerprint}`,
  connectedAt: NOW - minutes * 60_000
})

const post = (id, displayName, fingerprint, minutes, text, replies = []) => ({
  id,
  author: fingerprint.repeat(10) + '0000',
  displayName,
  fingerprint,
  label: `${displayName} · @${fingerprint}`,
  createdAt: NOW - minutes * 60_000,
  text,
  replies
})

const POSTS = [
  post('a1', 'fabian', '84ac19', 2, 'Anyone figured out Autobase?', [
    {
      id: 'a1r1',
      label: 'alice · @912abc',
      fingerprint: '912abc',
      text: 'yes — table 4',
      createdAt: NOW - 60_000
    }
  ]),
  post('a2', 'marco', '22df1a', 0, 'Who needs a USB-C charger?'),
  post(
    'a3',
    'priya',
    '5f0e77',
    18,
    'Demo slot moved to 16:20. If you were on the 15:40 list you are now after the break.'
  )
]

const PEOPLE = [
  person('alice', '912abc', 12),
  person('marco', '22df1a', 4),
  person('priya', '5f0e77', 30)
]

// Builds a projection. Everything a real run would have received over IPC is
// just assigned here, because that is all the renderer ever sees of it.
function base({ columns, rows }) {
  const state = new UIState({ version: '0.0.0-rc.1' })

  state.columns = columns
  state.rows = rows
  state.identity = IDENTITY
  state.currentSpace = { name: 'General', id: 'd9f1c02ab884', writerKey: 'ab3f' }
  state.view = VIEWS.FEED
  state.networkStatus = NETWORK.P2P
  state.setPeople(PEOPLE, PEOPLE.length)
  state.setPosts(POSTS)

  return state
}

const SCENES = {
  feed(size) {
    return base(size)
  },

  empty(size) {
    const state = base(size)
    state.setPosts([])
    state.setPeople([], 0)
    state.networkStatus = NETWORK.SEARCHING
    return state
  },

  composing(size) {
    const state = base(size)
    state.beginPost()
    state.inputText = 'has anyone got a spare hdmi adapter'
    return state
  },

  replying(size) {
    const state = base(size)
    state.selectedPost = 'a1'
    state.beginReply(state.selected)
    state.inputText = 'thanks, heading over'
    return state
  },

  limit(size) {
    const state = base(size)
    state.beginPost()
    state.inputText = 'x'.repeat(470)
    return state
  },

  people(size) {
    const state = base(size)
    state.view = VIEWS.PEOPLE
    return state
  },

  help(size) {
    const state = base(size)
    state.view = VIEWS.HELP
    return state
  },

  naming(size) {
    const state = base(size)
    state.identity = null
    state.currentSpace = null
    state.beginNaming(null)
    state.inputText = 'fabian'
    return state
  },

  boot(size) {
    const state = base(size)
    state.view = VIEWS.BOOT
    return state
  },

  searching(size) {
    const state = base(size)
    state.setPeople([], 0)
    state.networkStatus = NETWORK.SEARCHING
    return state
  },

  local(size) {
    const state = base(size)
    state.setPeople([], 0)
    state.networkStatus = NETWORK.LOCAL
    return state
  },

  update(size) {
    const state = base(size)
    state.updateStatus = { state: 'READY', version: '0.2.0' }
    state.notify('Pulse v0.2.0 is ready', NOW)
    return state
  },

  // Peer-controlled text carrying an escape sequence, a cursor move, an OSC
  // title change and a raw newline. Every one of them has to be gone by the time
  // it reaches the frame.
  hostile(size) {
    const state = base(size)
    const esc = String.fromCharCode(27)
    const bel = String.fromCharCode(7)

    state.setPosts([
      post(
        'h1',
        esc + '[31mMALLORY' + esc + '[0m',
        'ffffff',
        1,
        [
          esc + '[2J' + esc + '[H cleared your screen',
          esc + ']0;pwned' + bel,
          esc + '[1;1Hmoved your cursor',
          'and\na newline'
        ].join(' ')
      )
    ])

    return state
  },

  // Narrow enough that the sidebar is dropped, short enough that the shortcuts
  // strip goes with it.
  narrow(size) {
    const state = base({ columns: 44, rows: 14 })
    return state
  },

  tiny(size) {
    const state = base({ columns: 20, rows: 6 })
    return state
  }
}

const [name, columns, rows] = process.argv.slice(2)

const size = {
  columns: columns ? Number(columns) : 62,
  rows: rows ? Number(rows) : 22
}

const wanted = name ? [name] : Object.keys(SCENES)

for (const scene of wanted) {
  const build = SCENES[scene]

  if (build === undefined) {
    console.error(`unknown scene: ${scene}`)
    console.error('scenes: ' + Object.keys(SCENES).join(' '))
    Bare.exit(1)
  }

  const state = build(size)

  console.log('')
  console.log(`── ${scene} · ${state.columns}x${state.rows} ` + '─'.repeat(Math.max(0, 40)))
  console.log('')
  console.log(render(state, NOW).join('\n'))
  console.log('')
}
