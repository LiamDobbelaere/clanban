// The board's rules: what state each ticket is in, and which session runs next.
// No I/O in here, so all of it can be tested directly.
import crypto from 'node:crypto'

export class UserError extends Error {}

const MAX_FROM_ONE_TICKET = 20
export const PERMISSION_MODES = ['auto', 'acceptEdits', 'default']

export const PAUSE_TEXT =
  'The user pressed Pause on the kanban board. Finish the step you are on, leave the files in a consistent state, ' +
  'then end your turn with a short note of what is done and what is left. The board will tell you when to continue.'

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

export class Board {
  constructor(data, { now = Date.now } = {}) {
    this.now = now
    this.data = { nextId: 1, paused: false, pauseReason: null, limit: 2, projects: [], tickets: [], ...data }
    // Sessions run inside the board, so none of them survived if it was restarted.
    for (const t of this.data.tickets) {
      t.asks = []
      t.sent ??= []
      if (t.running) this.ended(t.id, { interrupted: true })
    }
  }

  // ---- lookups
  ticket(id) {
    const t = this.data.tickets.find(t => t.id === Number(id))
    if (!t) throw new UserError('That ticket no longer exists.')
    return t
  }
  project(id) {
    const p = this.data.projects.find(p => p.id === id)
    if (!p) throw new UserError('That project no longer exists.')
    return p
  }
  // A session waiting for the user's answer does no work, so it does not take up a slot.
  // Neither does one that only answers a question: the user is waiting for that, and it changes nothing.
  busyCount() { return this.data.tickets.filter(t => t.running && !t.answering && !t.asks.length).length }

  // ---- projects
  addProject({ folder, git, baseBranch, remote, ...settings }) {
    if (this.data.projects.some(p => p.folder.toLowerCase() === folder.toLowerCase())) throw new UserError('There is already a project for that folder.')
    const p = { id: crypto.randomUUID(), folder, git: !!git, remote: !!remote }
    this.#configure(p, { ...settings, baseBranch })
    this.data.projects.push(p)
    return p
  }
  editProject(id, settings) { return this.#configure(this.project(id), settings) }
  #configure(p, { name, wrapUp, model, effort, permissionMode, baseBranch, maxParallel, instructions, templates, tryLabel, tryCommand }) {
    name = name?.trim()
    if (!name) throw new UserError('Give the project a name.')
    if (this.data.projects.some(x => x !== p && x.name.toLowerCase() === name.toLowerCase())) throw new UserError('There is already a project with that name.')
    return Object.assign(p, {
      name, wrapUp: wrapUp === 'branch' ? 'branch' : 'merge', model: model?.trim() || null, effort: EFFORTS.includes(effort) ? effort : null,
      permissionMode: PERMISSION_MODES.includes(permissionMode) ? permissionMode : 'auto',
      baseBranch: baseBranch?.trim() || p.baseBranch || null,
      maxParallel: Number(maxParallel) >= 1 ? Math.round(Number(maxParallel)) : null, // on top of the board's own limit
      instructions: instructions?.trim() || null, // Claude gets these with every ticket
      templates: templates?.trim() || null, // texts to start a new ticket from, each below a line like "# Bug fix"
      tryLabel: tryLabel?.trim() || null, tryCommand: tryCommand?.trim() || null, // the button to try a ticket's result
    })
  }
  removeProject(id) {
    const p = this.project(id)
    if (this.data.tickets.some(t => t.projectId === id && t.running)) throw new UserError('A session in this project is still working. Stop it first.')
    this.data.projects = this.data.projects.filter(x => x !== p)
    this.data.tickets = this.data.tickets.filter(t => t.projectId !== id)
  }

  // ---- what the user does with tickets
  addTicket({ projectId, title, description, images = [] }) {
    this.project(projectId)
    description = description?.trim()
    if (!description) throw new UserError('A ticket needs a description.')
    const t = {
      id: this.data.nextId++, projectId, title: title?.trim() || firstLine(description), description, images,
      from: null, proposed: false, // the ticket whose session added this one, and whether it still needs the user's OK
      picture: null,
      files: [...images], // every image in this ticket's chat, from either side
      status: 'new', flag: null, error: null, running: false, wrapping: false, wrapUpSent: false, stopping: false, toldPause: false,
      answering: false, // a question from the user: the ticket stays where it is meanwhile
      sessionId: null, started: false, transcript: null, worktree: null, inApp: false, appBusy: false,
      outbox: null, failed: null, sent: [], asks: [], lastReply: null,
      rounds: 0, // how often the user sent feedback on a finished result
      aside: false, // an idea the user does not want to do. It keeps its status and everything else, but nothing runs
      createdAt: this.now(), changedAt: this.now(), lastEventAt: null,
    }
    this.data.tickets.push(t)
    return t
  }
  // A session can add tickets. They wait for the user's OK, unless the user asked that session to start them.
  // A ticket that was started this way can only propose, so sessions cannot keep each other busy without the user.
  addFromSession(fromId, { title, description, start }) {
    const from = this.ticket(fromId)
    if (this.data.tickets.filter(t => t.from === from.id).length >= MAX_FROM_ONE_TICKET) throw new UserError('This ticket has added enough tickets. Tell the user about the rest instead.')
    const t = this.addTicket({ projectId: from.projectId, title, description })
    t.from = from.id
    t.proposed = !start || !!from.startedBySession
    t.startedBySession = !t.proposed
    return t
  }
  approve(id) {
    const t = this.ticket(id)
    if (!t.proposed) throw new UserError('This ticket does not need your OK.')
    t.proposed = false
    t.changedAt = this.now()
  }
  rename(id, title) {
    title = title?.replace(/\s+/g, ' ').trim()
    if (!title) throw new UserError('Give the ticket a title.')
    if (title.length > 120) throw new UserError('Keep the title under 120 characters.')
    this.ticket(id).title = title
  }
  keepImages(id, images) { // that Claude showed; the card gets the newest one
    this.ticket(id).files.push(...images)
    this.ticket(id).picture = images.at(-1)
  }
  usedImages() { return new Set(this.data.tickets.flatMap(t => t.files)) }
  // Work from before the board. It has a chat to read, but gets a session only once there is something to do.
  importTicket({ projectId, title, description, history, at = this.now() }) {
    const t = this.addTicket({ projectId, title, description })
    t.history = history // [{ who: 'user' | 'claude', text, images, at }]
    t.files.push(...history.flatMap(h => h.images ?? []))
    t.picture = history.findLast(h => h.who === 'claude' && h.images?.length)?.images[0] ?? null
    t.status = 'review'
    t.flag = 'finished'
    t.createdAt = t.changedAt = at
    return t
  }
  editTicket(id, { title, description, images }) {
    const t = this.ticket(id)
    if (t.status !== 'new') throw new UserError('This ticket has already started. Send feedback instead.')
    if (description !== undefined) {
      if (!description.trim()) throw new UserError('A ticket needs a description.')
      t.description = description.trim()
    }
    if (title !== undefined) t.title = title.trim() || firstLine(t.description)
    if (images) t.files = [...(t.images = images)]
    t.error = null
  }
  // Tickets start from the top of New, so their order is their priority.
  reorder(id, beforeId) {
    const t = this.ticket(id)
    if (t.status !== 'new') throw new UserError('Only new tickets can be reordered.')
    const rest = this.data.tickets.filter(x => x !== t)
    const at = beforeId == null ? -1 : rest.findIndex(x => x.id === Number(beforeId))
    rest.splice(at < 0 ? rest.length : at, 0, t)
    this.data.tickets = rest
  }
  removeTicket(id) {
    const t = this.ticket(id)
    if (t.running) throw new UserError('This session is still working. Stop it first.')
    this.data.tickets = this.data.tickets.filter(x => x !== t)
    return t
  }
  setAside(id) {
    const t = this.ticket(id)
    if (t.running || t.appBusy) throw new UserError('This session is still working. Stop it first.')
    if (['active', 'confirmed'].includes(t.status)) { // it was waiting for its turn, which can be taken up again later
      t.failed = t.outbox && { ...t.outbox, wrapping: t.wrapping }
      t.outbox = null
      t.wrapping = false
      this.#move(t, 'review', t.failed ? 'stopped' : 'finished')
    }
    t.aside = true
    t.changedAt = this.now()
  }
  // Back to where it was. A new ticket goes to the end of the line, unless the user dropped it before another one.
  bringBack(id, beforeId) {
    const t = this.ticket(id)
    if (!t.aside) return
    t.aside = false
    t.changedAt = this.now()
    if (t.status === 'new') this.reorder(id, beforeId)
  }
  // `deliver` hands the text to a session that is working right now. It returns the message's id, or false if that is too late.
  feedback(id, { text, images = [] }, deliver = () => false) {
    const t = this.ticket(id)
    text = text?.trim() ?? ''
    if (!text && !images.length) throw new UserError('Write some feedback first.')
    if (t.status === 'new') throw new UserError('This ticket has not started yet. Edit its description instead.')
    if (t.appBusy) throw new UserError('This session is working in the Claude app right now. Continue there, or wait until it is done.')
    if (t.asks.length) throw new UserError('This session is waiting for your answer first.')
    if (t.rounds != null && (['confirmed', 'done'].includes(t.status) || ['finished', 'wrapup'].includes(t.flag))) t.rounds++
    t.wrapping = t.answering = false
    t.files.push(...images)
    const sent = t.running && !t.stopping && deliver(text, images)
    if (sent) t.sent.push({ id: sent, text, images })
    else {
      t.outbox = joined(t.failed, joined(t.outbox, { kind: 'feedback', text, images }))
    }
    t.failed = null
    this.#move(t, 'active')
  }
  // Only a question: it runs at once, next to the limits and also while work is paused, and leaves the ticket's state alone.
  ask(id, { text, images = [] }, deliver = () => false) {
    const t = this.ticket(id)
    text = text?.trim() ?? ''
    if (!text) throw new UserError('Write your question first.')
    if (t.appBusy) throw new UserError('This session is working in the Claude app right now. Ask it there, or wait until it is done.')
    if (t.asks.length) throw new UserError('This session is waiting for your answer first.')
    if (t.answering) {
      const sent = !t.stopping && deliver(text, images)
      if (!sent) throw new UserError('Claude is just finishing its answer. Try again in a moment.')
      t.sent.push({ id: sent, text, images, asked: true })
    } else {
      if (t.running || !['review', 'done'].includes(t.status)) throw new UserError('You can ask questions once this ticket is ready to review.')
      t.answering = true
      t.outbox = { kind: 'ask', text, images }
      if (t.flag !== 'error') t.error = null
    }
    t.files.push(...images)
  }
  // The user is happy with it. A message that goes along always gets to Claude, also if nothing is left to tie up.
  // Returns the ticket when the server should check whether anything is left to tie up:
  // verified() then queues that, or moves the ticket to Done.
  confirm(id, { text, images = [] } = {}) {
    const t = this.ticket(id)
    if (t.status !== 'review') throw new UserError('Only a ticket that needs review can be confirmed.')
    if (t.answering) throw new UserError('Claude is still answering your question.')
    if (t.running || t.appBusy) throw new UserError('This session is waiting for your answer first.')
    text = text?.trim() ?? ''
    const says = text || images.length
    t.failed = null
    t.inApp = false
    if (!says && !this.project(t.projectId).git) { this.#move(t, 'done'); return null }
    this.#move(t, 'confirmed')
    t.wrapping = true
    t.wrapUpSent = false
    if (!says) return t
    t.files.push(...images)
    t.outbox = { kind: 'wrapup', text, images }
    return null
  }
  stop(id) {
    const t = this.ticket(id)
    if (!t.running) throw new UserError('This session is not working right now.')
    t.stopping = true
  }
  retry(id) {
    const t = this.ticket(id)
    if (t.status === 'new') { t.error = null; return }
    if (!t.failed) throw new UserError('There is nothing to retry.')
    t.outbox = t.failed
    t.failed = null
    t.wrapping = !!t.outbox.wrapping
    this.#move(t, t.wrapping ? 'confirmed' : 'active')
  }
  setPaused(on, reason = null) {
    this.data.paused = !!on
    this.data.pauseReason = on ? reason : null
  }
  setLimit(n) {
    n = Math.round(Number(n))
    if (!(n >= 1 && n <= 20)) throw new UserError('Choose a limit between 1 and 20.')
    this.data.limit = n
  }

  // ---- running sessions. next() picks what to run and marks it as running; the runner reports back below.
  next() {
    const asked = this.data.tickets.find(t => t.answering && t.outbox && !t.running)
    if (asked) return this.#run(asked, asked.outbox)
    if (this.data.paused || this.busyCount() >= this.data.limit) return null
    const waiting = this.data.tickets.filter(t => t.outbox && !t.running && !t.appBusy && this.#roomInProject(t))
    for (const kind of ['wrapup', 'resume', 'feedback']) {
      const t = waiting.find(t => t.outbox.kind === kind && !(t.wrapping && this.#projectIsWrapping(t)))
      if (t) return this.#run(t, t.outbox)
    }
    const fresh = this.data.tickets.find(t => t.status === 'new' && !t.aside && !t.error && !t.proposed && this.#roomInProject(t))
    if (!fresh) return null
    this.#move(fresh, 'active')
    return this.#run(fresh, { kind: 'start' })
  }
  #run(t, job) {
    t.running = true
    t.sessionId ??= crypto.randomUUID()
    t.job = { ...job, id: crypto.randomUUID() }
    t.sent = hasWords(job) || job.kind === 'ask' ? [{ id: t.job.id, text: job.text, images: job.images, asked: job.kind === 'ask', first: true }] : []
    t.stopping = t.toldPause = false
    t.outbox = null
    if (job.kind === 'wrapup') t.wrapUpSent = true
    t.lastEventAt = this.now()
    return { ticket: t, project: this.project(t.projectId), job: t.job }
  }
  // Counted from the chat: for tickets from before the board kept count, and after work in the app.
  counted(id, rounds) { this.ticket(id).rounds = rounds }
  progress(id, { started, transcript, worktree, reply } = {}) {
    const t = this.ticket(id)
    t.lastEventAt = this.now()
    if (started) t.started = true
    if (transcript) t.transcript = transcript
    if (worktree) t.worktree = worktree
    if (reply && !t.answering) t.lastReply = reply // the card keeps showing what is to be reviewed
  }
  // After each tool call: what the session should hear, if anything.
  // Claude has seen these messages.
  read(id, ids) {
    const t = this.ticket(id)
    for (const m of [t.job, ...t.sent]) if (m && ids.includes(m.id)) m.read = true
  }
  // Claude ended its turn, but something it started still runs in the background.
  waiting(id, on) { this.ticket(id).waiting = on }
  toolUsed(id) {
    this.progress(id)
    if (!this.data.paused || this.ticket(id).answering) return null
    this.ticket(id).toldPause = true
    return PAUSE_TEXT
  }
  asked(id, ask) {
    const t = this.ticket(id)
    t.asks.push(ask)
    if (!t.wrapping && !t.answering) this.#move(t, 'review', 'answer')
  }
  answered(id, askId) {
    const t = this.ticket(id)
    t.asks = t.asks.filter(a => a.id !== askId)
    if (!t.asks.length && t.running && !t.wrapping && !t.answering) this.#move(t, 'active')
  }
  // Returns the ticket when its wrap-up should be checked with git.
  ended(id, { error, interrupted, limit } = {}) {
    const t = this.ticket(id)
    const { stopping, toldPause, wrapping, job } = t
    const missed = t.sent.filter(m => !m.read && !m.first && !m.asked).reduce((a, { text, images }) => joined(a, { kind: 'feedback', text, images }), null)
    t.sent = []
    t.job = null
    t.running = t.stopping = t.toldPause = t.waiting = false
    t.asks = []
    if (limit) this.setPaused(true, limit)
    if (t.answering) {
      t.answering = false
      if (!t.started) t.sessionId = null
      if (error || interrupted) this.#move(t, t.status, t.flag, error ? 'Claude could not answer: ' + error : 'The board was closed before Claude had answered. Ask again.')
      return null
    }
    if (!t.started) { // nothing happened yet, so it can simply start again
      t.sessionId = null
      const reason = error ?? 'The session was interrupted before it started.'
      if (t.history) {
        t.failed = { ...joined(job, joined(missed, t.outbox)), wrapping }
        t.outbox = null
        t.wrapping = false
        this.#move(t, 'review', 'error', reason)
      } else this.#move(t, 'new', null, reason)
      return null
    }
    if (error || interrupted) {
      // The message it started with may or may not have been read, so the session is asked to go on instead of getting it twice.
      if (t.outbox) t.outbox = joined(missed, t.outbox)
      else t.failed = missed ?? { kind: 'resume', wrapping }
      t.wrapping = false
      if (!t.outbox) this.#move(t, 'review', error ? 'error' : 'interrupted', error)
      return null
    }
    if (stopping) {
      t.wrapping = false
      if (t.outbox) t.outbox = joined(missed, t.outbox)
      else if (missed) t.failed = missed
      if (!t.outbox) this.#move(t, 'review', 'stopped')
      return null
    }
    if (missed && job?.read) t.outbox = joined(missed, t.outbox) // it came too late for this turn. Without job.read there is no telling, and it must not be sent over and over
    if (toldPause) { t.outbox ??= { kind: 'resume' }; return null }
    if (t.outbox) return null
    if (wrapping) return t
    this.#move(t, 'review', 'finished')
    return null
  }
  // The server looked at git, before or after the wrap-up. unverified() lists what it still has to look at after a restart.
  unverified() { return this.data.tickets.filter(t => t.wrapping && !t.running && !t.outbox) }
  verified(id, problem) {
    const t = this.ticket(id)
    if (!this.unverified().includes(t)) return
    if (problem && !t.wrapUpSent) { t.outbox = { kind: 'wrapup' }; return }
    if (!problem) { t.wrapping = false; this.#move(t, 'done'); return }
    t.wrapping = false
    this.#move(t, 'review', 'wrapup', problem)
  }

  // ---- sessions the user opened in the Claude app. The board follows those until the ticket is done.
  openedInApp(id) {
    const t = this.ticket(id)
    if (!t.started) throw new UserError('This ticket has no session yet.')
    if (t.running) throw new UserError('This session is working. Pause or stop it before you open it in the app.')
    t.inApp = true
    return t
  }
  // `status` is what Claude Code reports for that session: busy, waiting, idle, or nothing. True if the ticket changed.
  appStatus(id, status) {
    const t = this.ticket(id)
    if (!t.inApp || t.running) return false
    const busy = status === 'busy' || status === 'waiting'
    if (busy) {
      if (t.appBusy && (t.flag === 'answer') === (status === 'waiting')) return false
      t.appBusy = true
      t.aside = false
      t.outbox = t.failed = null
      t.wrapping = false
      this.#move(t, status === 'waiting' ? 'review' : 'active', status === 'waiting' ? 'answer' : null)
      return true
    }
    if (!t.appBusy) return false
    t.appBusy = false
    this.#move(t, 'review', 'finished')
    return true
  }

  // ---- internals
  #move(t, status, flag = null, error = null) {
    if (t.status !== status || t.flag !== flag) t.changedAt = this.now()
    if (t.status !== status) t.aside = false // the user picked it up again
    t.status = status
    t.flag = flag
    t.error = error
  }
  #projectIsWrapping(t) { return this.data.tickets.some(x => x !== t && x.projectId === t.projectId && x.wrapping && x.running) }
  // Without git there are no worktrees, so tickets share one folder and take turns.
  #roomInProject(t) {
    const p = this.project(t.projectId)
    const others = this.data.tickets.filter(x => x !== t && x.projectId === p.id && !x.answering && (x.running || x.appBusy)).length
    return others < (p.git ? p.maxParallel ?? Infinity : 1)
  }

  // ---- what the web page shows
  view() {
    const { paused, pauseReason, limit, projects, tickets } = this.data
    const wait = paused ? 'Paused' : this.busyCount() < limit ? 'Up next' : 'Waiting for a free slot'
    const badge = t => {
      if (t.aside && !t.answering) return 'Set aside'
      if (t.proposed) return 'Needs your OK'
      if (t.status === 'new') return t.error ? 'Could not start' : wait
      if (t.stopping) return 'Stopping'
      if (t.asks.length || t.flag === 'answer') return t.appBusy ? 'Needs your answer in the app' : 'Needs your answer'
      if (t.status === 'review' && !t.answering) return { error: 'Hit a problem', wrapup: 'Not tied up yet', stopped: 'Stopped', interrupted: 'Interrupted' }[t.flag] ?? 'Ready to review'
      if (t.appBusy) return 'Working in the app'
      if (t.answering) return 'Answering'
      if (t.running) return paused ? 'Pausing' : t.waiting ? 'Background work' : t.wrapping ? 'Wrapping up' : 'Working'
      if (t.status === 'confirmed') return t.outbox ? 'Wrap-up: ' + wait.toLowerCase() : 'Checking'
      if (t.status === 'done') return 'Done'
      return wait
    }
    return {
      paused, pauseReason, limit, busy: this.busyCount(), projects,
      tickets: tickets.map(t => ({
        id: t.id, projectId: t.projectId, title: t.title, description: t.description, images: t.images, picture: t.picture, from: t.from, proposed: t.proposed, aside: !!t.aside, status: t.status, flag: t.flag, error: t.error,
        badge: badge(t), running: t.running || t.appBusy, canStop: t.running && !t.stopping, toldPause: t.toldPause, waiting: !!t.waiting, answering: !!t.answering, asks: t.asks, appBusy: t.appBusy,
        canRetry: t.status === 'new' ? !!t.error : !!t.failed, hasSession: t.started, sent: t.sent,
        pending: [t.outbox, t.failed].filter(hasWords).map(m => ({ text: m.text, images: m.images, failed: m === t.failed }))[0] ?? null,
        lastReply: t.lastReply, rounds: t.rounds ?? 0, changedAt: t.changedAt, lastEventAt: t.lastEventAt,
      })),
    }
  }
}

// Two messages that were both not sent yet become one. Anything without words from the user gives way to it.
const hasWords = m => ['feedback', 'wrapup'].includes(m?.kind) && !!(m.text || m.images?.length)
function joined(a, b) {
  if (!hasWords(a)) return b ?? a
  if (!hasWords(b)) return a
  return { kind: 'feedback', text: [a.text, b.text].filter(Boolean).join('\n\n'), images: [...a.images, ...b.images] }
}

function firstLine(s) {
  const line = s.split('\n').find(l => l.trim()).trim().replace(/^[#\-\s]+|[*`]+/g, '').trim() || 'Untitled'
  return line.length > 70 ? line.slice(0, 67).trimEnd() + '…' : line
}
