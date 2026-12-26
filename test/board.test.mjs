import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Board, UserError } from '../src/board.mjs'

function setup({ git = true, limit = 2, tickets = 1 } = {}) {
  const b = new Board({ limit })
  const p = b.addProject({ name: 'Demo', folder: 'D:\\demo', git, baseBranch: 'main' })
  const ts = Array.from({ length: tickets }, (_, i) => b.addTicket({ projectId: p.id, description: `Do thing ${i + 1}` }))
  const run = (t, kind) => {
    const c = b.next()
    assert.equal(c?.ticket, t); assert.equal(c.job.kind, kind)
    b.progress(t.id, { started: true })
    return c
  }
  const done = t => { b.confirm(t.id); b.verified(t.id, 'uncommitted changes') }
  const badge = t => b.view().tickets.find(x => x.id === t.id).badge
  return { b, p, ts, t: ts[0], run, badge, done }
}

test('a ticket needs a description, and gets its title from it', () => {
  const { b, p } = setup()
  assert.throws(() => b.addTicket({ projectId: p.id, title: 'x', description: '  ' }), UserError)
  assert.equal(b.addTicket({ projectId: p.id, description: '# Fix it\nmore' }).title, 'Fix it')
})

test('full loop: new, active, review, feedback, review, done', () => {
  const { b, t, run } = setup()
  run(t, 'start')
  assert.equal(t.status, 'active'); assert.ok(t.sessionId)
  b.progress(1, { reply: 'ready' }); b.ended(1)
  assert.equal(t.status, 'review'); assert.equal(t.lastReply, 'ready')
  b.feedback(1, { text: 'add tests' })
  assert.equal(t.status, 'active')
  assert.equal(run(t, 'feedback').job.text, 'add tests')
  b.ended(1)
  assert.equal(b.confirm(1), t)
  assert.equal(b.next(), null, 'git is checked first')
  assert.deepEqual(b.unverified(), [t])
  b.verified(1, 'uncommitted changes')
  assert.equal(t.status, 'confirmed')
  run(t, 'wrapup')
  assert.equal(b.ended(1), t)
  b.verified(1, null)
  assert.equal(t.wrapping, false); assert.equal(t.status, 'done')
})

test('started tickets never go back to new, and only reviewed ones can be done', () => {
  const { b, t, run } = setup()
  assert.throws(() => b.confirm(1), UserError)
  run(t, 'start')
  assert.throws(() => b.confirm(1), UserError)
  assert.throws(() => b.editTicket(1, { description: 'x' }), UserError)
  assert.throws(() => b.reorder(1, null), UserError)
  assert.throws(() => b.removeTicket(1), UserError)
})

test('a failed wrap-up sends the ticket back to review with the reason', () => {
  const { b, t, run, done } = setup()
  run(t, 'start'); b.ended(1); done(t); run(t, 'wrapup'); b.ended(1)
  b.verified(1, 'not pushed')
  assert.equal(t.status, 'review'); assert.equal(t.flag, 'wrapup'); assert.equal(t.error, 'not pushed')
})

test('nothing left to tie up: no session runs for it', () => {
  const { b, t, run } = setup()
  run(t, 'start'); b.ended(1); b.confirm(1); b.verified(1, null)
  assert.equal(b.next(), null); assert.equal(t.status, 'done')
})

test('the limit holds back new tickets until a slot frees up', () => {
  const { b, ts, run } = setup({ tickets: 3 })
  run(ts[0], 'start'); run(ts[1], 'start')
  assert.equal(b.next(), null)
  b.ended(1)
  run(ts[2], 'start')
})

test('feedback goes before new tickets', () => {
  const { b, ts, run } = setup({ limit: 1, tickets: 2 })
  run(ts[0], 'start'); b.ended(1)
  b.feedback(1, { text: 'and this' })
  run(ts[0], 'feedback')
})

test('feedback reaches a working session directly, or waits if it is too late', () => {
  const { b, t, run } = setup()
  run(t, 'start')
  let got
  b.feedback(1, { text: 'also this' }, text => { got = text; return true })
  assert.equal(got, 'also this'); assert.equal(t.outbox, null)
  b.feedback(1, { text: 'one' }, () => false); b.feedback(1, { text: 'two' }, () => false)
  b.ended(1)
  assert.equal(t.status, 'active')
  assert.equal(run(t, 'feedback').job.text, 'one\n\ntwo')
})

test('new tickets start in board order', () => {
  const { b, ts, run } = setup({ tickets: 3 })
  b.reorder(3, 1)
  run(ts[2], 'start')
})

test('pause: working sessions are told, wait as paused, and resume later', () => {
  const { b, ts, t, run, badge } = setup({ tickets: 2 })
  run(t, 'start')
  assert.equal(b.toolUsed(1), null)
  b.setPaused(true)
  assert.equal(b.next(), null, 'nothing new starts')
  assert.equal(b.view().tickets[0].toldPause, false)
  assert.match(b.toolUsed(1), /pressed Pause/)
  assert.equal(b.view().tickets[0].toldPause, true)
  assert.equal(badge(t), 'Pausing')
  b.ended(1)
  assert.equal(t.status, 'active'); assert.equal(badge(t), 'Paused')
  b.setPaused(false)
  run(t, 'resume'); run(ts[1], 'start')
})

test('a session that finishes on its own during a pause goes to review', () => {
  const { b, t, run } = setup()
  run(t, 'start'); b.setPaused(true); b.ended(1)
  assert.equal(t.status, 'review')
})

test('pausing during a wrap-up resumes the wrap-up', () => {
  const { b, t, run, done } = setup()
  run(t, 'start'); b.ended(1); done(t); run(t, 'wrapup')
  b.setPaused(true); b.toolUsed(1); b.ended(1)
  assert.equal(t.status, 'confirmed')
  b.setPaused(false); run(t, 'resume')
  assert.equal(b.ended(1), t)
})

test('a question asks for the user, frees its slot, and the answer resumes it', () => {
  const { b, ts, t, run, badge } = setup({ limit: 1, tickets: 2 })
  run(t, 'start')
  b.asked(1, { id: 'a' }); b.asked(1, { id: 'b' })
  assert.equal(t.status, 'review'); assert.equal(badge(t), 'Needs your answer')
  assert.throws(() => b.confirm(1), UserError)
  assert.throws(() => b.feedback(1, { text: 'x' }), UserError)
  run(ts[1], 'start')
  b.answered(1, 'a')
  assert.equal(t.status, 'review')
  b.answered(1, 'b')
  assert.equal(t.status, 'active')
})

test('a question during a wrap-up keeps the ticket in confirmed', () => {
  const { b, t, run, badge, done } = setup()
  run(t, 'start'); b.ended(1); done(t); run(t, 'wrapup')
  b.asked(1, { id: 'a' })
  assert.equal(t.status, 'confirmed'); assert.equal(badge(t), 'Needs your answer')
  b.answered(1, 'a')
  assert.equal(b.ended(1), t)
})

test('stop, then continue with feedback', () => {
  const { b, t, run } = setup()
  run(t, 'start'); b.stop(1)
  b.ended(1)
  assert.equal(t.status, 'review'); assert.equal(t.flag, 'stopped')
  b.feedback(1, { text: 'do it differently' })
  run(t, 'feedback')
})

test('a session that could not start goes back to new with the reason, and retries as a new session', () => {
  const { b, t, run, badge } = setup()
  const { sessionId } = b.next().ticket
  b.ended(1, { error: 'no login' })
  assert.equal(t.status, 'new'); assert.equal(t.error, 'no login'); assert.equal(badge(t), 'Could not start')
  assert.equal(b.next(), null)
  b.retry(1)
  run(t, 'start')
  assert.notEqual(t.sessionId, sessionId)
})

test('an error can be continued, also during a wrap-up', () => {
  const { b, t, run, done } = setup()
  run(t, 'start'); b.ended(1, { error: 'network' })
  assert.equal(t.flag, 'error'); assert.equal(t.error, 'network')
  b.retry(1); run(t, 'resume'); b.ended(1)
  done(t); run(t, 'wrapup'); b.ended(1, { error: 'network' })
  assert.equal(t.status, 'review')
  b.retry(1)
  assert.equal(t.status, 'confirmed')
  run(t, 'resume')
  assert.equal(b.ended(1), t)
})

test('a usage limit pauses the board', () => {
  const { b, t, run } = setup()
  run(t, 'start'); b.ended(1, { error: 'limit', limit: 'Usage limit reached.' })
  assert.equal(b.data.paused, true); assert.equal(b.data.pauseReason, 'Usage limit reached.')
})

test('after a restart, running tickets are interrupted and can continue', () => {
  const { b, ts, run } = setup({ tickets: 2 })
  run(ts[0], 'start'); b.next()
  const after = new Board(JSON.parse(JSON.stringify(b.data)))
  assert.equal(after.ticket(1).flag, 'interrupted'); assert.equal(after.ticket(1).running, false)
  assert.equal(after.ticket(2).status, 'new')
  after.retry(1)
  assert.equal(after.next().job.kind, 'resume')
})

test('one wrap-up at a time per project', () => {
  const { b, ts, run, done } = setup({ limit: 3, tickets: 2 })
  for (const t of ts) { run(t, 'start'); b.ended(t.id) }
  done(ts[0]); done(ts[1])
  run(ts[0], 'wrapup')
  assert.equal(b.next(), null)
  b.ended(1); b.verified(1, null)
  run(ts[1], 'wrapup')
})

test('without git, tickets take turns and confirming is enough', () => {
  const { b, ts, run } = setup({ git: false, tickets: 2 })
  run(ts[0], 'start')
  assert.equal(b.next(), null)
  b.ended(1)
  assert.equal(b.confirm(1), null)
  run(ts[1], 'start')
})

test('working in the app moves the ticket along', () => {
  const { b, t, run, badge } = setup()
  run(t, 'start')
  assert.throws(() => b.openedInApp(1), UserError)
  b.ended(1); b.openedInApp(1)
  assert.equal(b.appStatus(1, 'idle'), false)
  assert.equal(b.appStatus(1, 'busy'), true)
  assert.equal(t.status, 'active'); assert.equal(badge(t), 'Working in the app')
  assert.equal(b.appStatus(1, 'busy'), false)
  assert.throws(() => b.feedback(1, { text: 'x' }), UserError)
  b.appStatus(1, 'waiting')
  assert.equal(badge(t), 'Needs your answer in the app')
  b.appStatus(1, undefined)
  assert.equal(t.status, 'review'); assert.equal(t.flag, 'finished')
  b.feedback(1, { text: 'back to the board' })
  run(t, 'feedback')
  assert.equal(b.appStatus(1, 'busy'), false, 'the board is running it itself')
  b.ended(1)
  assert.equal(b.appStatus(1, 'busy'), true, 'still followed after that')
  b.appStatus(1, 'idle'); b.confirm(1)
  assert.equal(b.appStatus(1, 'busy'), false)
})

test('tickets added by a session wait for the user, unless the user asked to start them', () => {
  const { b, t, run, badge } = setup({ limit: 3 })
  run(t, 'start')
  const proposed = b.addFromSession(1, { title: 'Later', description: 'x' })
  assert.equal(b.next(), null); assert.equal(badge(proposed), 'Needs your OK')
  const started = b.addFromSession(1, { title: 'Now', description: 'x', start: true })
  run(started, 'start')
  assert.equal(b.addFromSession(started.id, { title: 'Again', description: 'x', start: true }).proposed, true, 'no chains without the user')
  b.approve(proposed.id)
  run(proposed, 'start')
  assert.throws(() => b.approve(proposed.id), UserError)
  for (let i = 0; i < 18; i++) b.addFromSession(1, { title: 'n', description: 'x' })
  assert.throws(() => b.addFromSession(1, { title: 'n', description: 'x' }), UserError)
})

test('images travel with a ticket and its feedback', () => {
  const { b, p } = setup({ tickets: 0 })
  const t = b.addTicket({ projectId: p.id, description: 'x', images: ['a.png'] })
  b.next(); b.progress(t.id, { started: true })
  b.feedback(t.id, { images: ['b.png'] }); b.feedback(t.id, { text: 'see', images: ['c.png'] })
  b.keepImages(t.id, ['d.png'])
  assert.deepEqual([...b.usedImages()], ['a.png', 'b.png', 'c.png', 'd.png'])
  b.ended(t.id)
  const { id, ...job } = b.next().job
  assert.deepEqual(job, { kind: 'feedback', text: 'see', images: ['b.png', 'c.png'] })
})

test('a ticket can be renamed at any time', () => {
  const { b, t, run } = setup()
  run(t, 'start'); b.rename(1, ' New \n name ')
  assert.equal(t.title, 'New name')
  assert.throws(() => b.rename(1, ' '), UserError)
})

test('a done ticket takes feedback and goes round again', () => {
  const { b, t, run, done } = setup()
  run(t, 'start'); b.ended(1); done(t); run(t, 'wrapup'); b.ended(1); b.verified(1, null)
  assert.equal(t.status, 'done')
  b.feedback(1, { text: 'found something' })
  assert.equal(t.status, 'active')
  run(t, 'feedback'); b.ended(1)
  assert.equal(t.status, 'review')
})

test('earlier work comes in for review, and gets a session with the first feedback', () => {
  const { b, p, run } = setup({ tickets: 0 })
  const history = [{ who: 'user', text: 'make a page' }, { who: 'claude', text: 'made it', images: ['a.png'] }]
  const t = b.importTicket({ projectId: p.id, title: 'Page', description: 'A page', history, at: 5 })
  assert.equal(b.next(), null); assert.equal(t.status, 'review'); assert.equal(t.picture, 'a.png')
  b.feedback(t.id, { text: 'text overlaps' })
  b.next(); b.ended(t.id, { error: 'no login' })
  assert.equal(t.status, 'review'); assert.equal(t.error, 'no login')
  b.feedback(t.id, { text: 'and the footer' })
  assert.equal(run(t, 'feedback').job.text, 'text overlaps\n\nand the footer')
  b.ended(t.id)
  assert.equal(t.status, 'review'); assert.ok(t.sessionId)
})

test('earlier work can be confirmed without a session', () => {
  const { b, p } = setup({ tickets: 0 })
  const t = b.importTicket({ projectId: p.id, description: 'A page', history: [] })
  assert.equal(b.confirm(t.id), t)
  b.verified(t.id, null)
  assert.equal(t.status, 'done'); assert.equal(b.next(), null)
})

test('a project can have a lower limit of its own', () => {
  const { b, p, ts, run } = setup({ limit: 5, tickets: 2 })
  b.editProject(p.id, { ...p, maxParallel: '1' })
  run(ts[0], 'start')
  assert.equal(b.next(), null)
  b.ended(1)
  run(ts[1], 'start')
})

test('a question is answered at once and leaves the ticket where it is', () => {
  const { b, t, ts, run, badge } = setup({ tickets: 3, limit: 1 })
  run(t, 'start'); b.progress(1, { reply: 'ready' }); b.ended(1)
  run(ts[1], 'start')
  assert.throws(() => b.ask(2, { text: 'how far?' }), UserError)
  assert.throws(() => b.ask(1, { text: ' ' }), UserError)
  b.setPaused(true)
  b.ask(1, { text: 'why red?' })
  assert.equal(run(t, 'ask').job.text, 'why red?')
  assert.equal(t.status, 'review'); assert.equal(badge(t), 'Answering')
  assert.equal(b.busyCount(), 1, 'it takes up no slot')
  assert.equal(b.toolUsed(1), null, 'the pause is not for a question')
  assert.throws(() => b.confirm(1), /still answering/)
  b.asked(1, { id: 'q' }); b.answered(1, 'q')
  assert.equal(t.status, 'review')
  b.progress(1, { reply: 'because' }); b.ended(1)
  assert.equal(badge(t), 'Ready to review'); assert.equal(t.lastReply, 'ready')

  b.ask(1, { text: 'x' }); run(t, 'ask'); b.ended(1, { error: 'offline' })
  assert.equal(t.status, 'review'); assert.match(t.error, /offline/)
  b.ask(1, { text: 'x' }); run(t, 'ask')
  const again = new Board(JSON.parse(JSON.stringify(b.data)))
  assert.equal(again.ticket(1).status, 'review'); assert.equal(again.ticket(1).answering, false); assert.match(again.ticket(1).error, /Ask again/)

  b.feedback(1, { text: 'make it blue' }, () => true) // the question turns into work
  assert.equal(t.status, 'active'); assert.equal(badge(t), 'Pausing')
  b.ended(1); assert.equal(t.status, 'review')
})

test('a done ticket, and earlier work without a session, can be asked too', () => {
  const { b, p } = setup({ tickets: 0 })
  const t = b.importTicket({ projectId: p.id, title: 'Old', description: 'Old', history: [] })
  b.ask(t.id, { text: 'why?' })
  assert.equal(b.next().job.kind, 'ask')
  b.ended(t.id, { error: 'no' }) // it never started
  assert.equal(t.sessionId, null); assert.equal(t.status, 'review')
  b.confirm(t.id); b.verified(t.id, null)
  b.ask(t.id, { text: 'why?' }); b.next(); b.progress(t.id, { started: true }); b.ended(t.id)
  assert.equal(t.status, 'done')
})

test('a round is feedback on a finished result, and nothing else', () => {
  const { b, t, run } = setup()
  const rounds = () => b.view().tickets[0].rounds
  run(t, 'start'); b.feedback(1, { text: 'while it works' }, () => true); b.ended(1)
  assert.equal(rounds(), 0)
  b.ask(1, { text: 'why?' }); run(t, 'ask'); b.ended(1)
  assert.equal(rounds(), 0)
  b.feedback(1, { text: 'one' }); b.feedback(1, { text: 'one, continued' }); run(t, 'feedback')
  assert.equal(rounds(), 1)
  b.stop(1); b.ended(1); b.feedback(1, { text: 'go on, but differently' }); run(t, 'feedback'); b.ended(1)
  assert.equal(rounds(), 1)
  b.confirm(1); b.feedback(1, { text: 'two' })
  assert.equal(rounds(), 2)
})

test('a message sent during work shows until the chat has it, and is not lost if Claude never reads it', () => {
  const { b, t, run } = setup()
  let n = 0
  const send = text => b.feedback(1, { text }, () => 'm' + ++n)
  const view = () => b.view().tickets[0]
  const { job } = run(t, 'start')
  send('one'); send('two')
  assert.deepEqual(view().sent.map(m => m.text), ['one', 'two']); assert.equal(view().pending, null)
  b.read(1, [job.id, 'm1'])
  assert.deepEqual(view().sent.map(m => !!m.read), [true, false])
  b.ended(1) // the turn was over just before "two" arrived
  assert.equal(t.status, 'active'); assert.equal(view().pending.text, 'two')

  const second = run(t, 'feedback').job
  assert.equal(second.text, 'two'); assert.deepEqual(view().sent.map(m => [m.text, m.first]), [['two', true]])
  b.read(1, [second.id]); send('three'); b.stop(1); b.ended(1)
  assert.equal(view().badge, 'Stopped'); assert.deepEqual(view().pending, { text: 'three', images: [], failed: true }); assert.deepEqual(view().sent, [])
  b.retry(1); assert.equal(run(t, 'feedback').job.text, 'three')

  send('four'); b.ended(1, { error: 'broke' }); b.feedback(1, { text: 'five' })
  assert.equal(run(t, 'feedback').job.text, 'four\n\nfive')
  send('six'); b.ended(1)
  assert.equal(t.status, 'review', 'without word on what was read, nothing is sent twice')
})

test('a ticket that is set aside keeps everything, does not run, and comes back as it was', () => {
  const { b, t, run } = setup({ tickets: 2 })
  const view = id => b.view().tickets.find(x => x.id === id)
  b.setAside(1)
  assert.equal(view(1).badge, 'Set aside'); assert.equal(view(1).status, 'new')
  assert.equal(b.next().ticket.id, 2, 'a new ticket that is set aside does not start')
  assert.throws(() => b.setAside(2), /Stop it first/)
  assert.equal(b.next(), null)
  b.progress(2, { started: true, reply: 'made it' }); b.ended(2)
  assert.equal(b.next(), null)

  b.setAside(2)
  assert.equal(view(2).lastReply, 'made it'); assert.equal(view(2).hasSession, true)
  b.ask(2, { text: 'why?' }); assert.equal(b.next().ticket.id, 2); b.ended(2)
  assert.equal(view(2).badge, 'Set aside', 'a question does not bring it back')
  b.bringBack(2); assert.equal(view(2).badge, 'Ready to review')
  b.setAside(2); b.feedback(2, { text: 'after all' })
  assert.equal(view(2).aside, false, 'feedback does'); assert.equal(view(2).status, 'active')

  b.setAside(2) // while its feedback waits for a free slot
  assert.equal(b.next(), null); assert.equal(view(2).pending.text, 'after all')
  b.bringBack(2); b.retry(2)
  assert.equal(b.next().job.text, 'after all')
  b.bringBack(1); assert.equal(b.next().ticket.id, 1)
})

test('a ticket set aside while it waits to be tied up is not tied up', () => {
  const { b, run, t } = setup()
  run(t, 'start'); b.ended(1); b.confirm(1); b.setAside(1)
  b.verified(1, 'not merged'); assert.equal(b.next(), null); assert.deepEqual(b.unverified(), [])
  b.bringBack(1); assert.equal(b.view().tickets[0].badge, 'Ready to review')
})

test('a new ticket comes back at the end of the line, or where it is dropped', () => {
  const { b } = setup({ tickets: 3 })
  const order = () => b.data.tickets.map(t => t.id)
  b.setAside(1); b.bringBack(1); assert.deepEqual(order(), [2, 3, 1])
  b.setAside(1); b.bringBack(1, 3); assert.deepEqual(order(), [2, 1, 3])
})

test('a message sent with Confirm reaches Claude, and the ticket is then tied up', () => {
  const { b, t, run } = setup()
  const view = () => b.view().tickets[0]
  run(t, 'start'); b.ended(1)
  assert.equal(b.confirm(1, { text: ' no ', images: ['a.png'] }), null, 'it runs, whatever git says')
  assert.equal(view().status, 'confirmed'); assert.deepEqual(view().pending, { text: 'no', images: ['a.png'], failed: false })
  assert.ok(b.usedImages().has('a.png'))
  const { job } = run(t, 'wrapup')
  assert.equal(job.text, 'no'); assert.equal(view().sent[0].text, 'no')
  assert.equal(b.ended(1), t); b.verified(1, null)
  assert.equal(view().status, 'done'); assert.equal(view().rounds, 0)

  const second = setup()
  second.run(second.t, 'start'); second.b.ended(1); second.b.confirm(1, { text: 'one' }); second.b.feedback(1, { text: 'wait' })
  assert.equal(second.run(second.t, 'feedback').job.text, 'one\n\nwait', 'feedback before it ran takes the message along')
})

test('without git, a message with Confirm still gets to Claude first', () => {
  const { b, t, run } = setup({ git: false })
  run(t, 'start'); b.ended(1); b.confirm(1, { text: 'no' })
  run(t, 'wrapup'); assert.equal(b.ended(1), t); b.verified(1, null)
  assert.equal(t.status, 'done')
})
