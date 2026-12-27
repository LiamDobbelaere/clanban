const $ = s => document.querySelector(s)
const LANES = { new: 'New', active: 'Active', review: 'Needs review', confirmed: 'Confirmed', done: 'Done', aside: 'Set aside' }
const EMPTY = { new: 'Tickets here are picked up from the top.', active: 'No session is working.', review: 'Nothing is waiting for you.', confirmed: 'Drop a ticket here when you are happy with it. Claude then ties it up.', done: 'Nothing finished yet.', aside: 'Drop a ticket here if you do not want to do it. Its work is kept.' }
let state = null
let offline = false
let openId = null
let dragId = null
const drafts = new Map() // unsent feedback per ticket: { text, images }

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children.filter(c => c != null))
  return node
}
async function api(method, path, body) {
  const res = await fetch(path, { method, body: body && JSON.stringify(body) }).catch(() => { throw new Error('The board server is not running.') })
  const out = await res.json()
  if (!res.ok) throw new Error(out.error)
  return out
}
let flashTimer
function flash(message, bad = true) {
  notice(message, bad)
  clearTimeout(flashTimer)
  flashTimer = setTimeout(() => { flashTimer = null; renderNotice() }, bad ? 6000 : 12000)
}
const act = (...args) => api(...args).catch(e => flash(e.message))

// ---- in its own window, Clanban is the whole program: closing it stops the board
const ownWindow = matchMedia('(display-mode: standalone)').matches
addEventListener('beforeunload', e => { if (ownWindow && !offline && state?.busy) e.preventDefault() })
document.addEventListener('click', e => {
  const link = e.target.closest('a[target=_blank]')
  if (!link) return
  const picture = link.querySelector('img')
  if (!picture && !ownWindow) return
  e.preventDefault()
  if (!picture) return act('POST', '/api/link', { url: link.href }) // web pages belong in the user's normal browser
  $('#picture img').src = picture.src
  $('#picture').showModal()
})
$('#picture').onclick = () => $('#picture').close()

// ---- images: pasted, dropped or chosen; uploaded at once, sent along with the form
const imageUrl = id => '/api/images/' + id
const gallery = (ids = []) => ids.length ? el('div', { className: 'images' }, ...ids.map(id => el('a', { href: imageUrl(id), target: '_blank' }, el('img', { src: imageUrl(id), alt: 'Attached image' })))) : null

// Claude reads images up to about 2000 pixels well; larger ones only cost more, or are refused.
async function prepare(file) {
  const picture = await createImageBitmap(file).catch(() => { throw new Error('That file is not an image the board can read.') })
  const scale = Math.min(1, 2000 / Math.max(picture.width, picture.height))
  if (scale === 1 && file.size < 3_000_000 && /^image\/(png|jpeg|gif|webp)$/.test(file.type)) return file
  const canvas = el('canvas', { width: Math.round(picture.width * scale), height: Math.round(picture.height * scale) })
  const ink = canvas.getContext('2d')
  ink.fillStyle = '#fff' // JPEG has no transparency
  ink.fillRect(0, 0, canvas.width, canvas.height)
  ink.drawImage(picture, 0, 0, canvas.width, canvas.height)
  return new Promise(done => canvas.toBlob(done, 'image/jpeg', .9))
}
const base64 = blob => new Promise((done, fail) => {
  const reader = Object.assign(new FileReader(), { onload: () => done(reader.result.split(',')[1]), onerror: () => fail(reader.error) })
  reader.readAsDataURL(blob)
})
function imagePicker(box, form, fail, changed = () => {}) {
  let ids = [], set = 0 // set: which ticket or dialog the images belong to, so a slow upload cannot land in the next one
  const chooser = el('input', { type: 'file', accept: 'image/*', multiple: true, hidden: true, onchange: () => { add(chooser.files); chooser.value = '' } })
  const draw = () => { box.replaceChildren(...ids.map(id => el('span', { className: 'thumb' }, el('img', { src: imageUrl(id), alt: 'Image to send' }),
    Object.assign(el('button', { type: 'button', textContent: '✕', onclick: () => { ids = ids.filter(x => x !== id); draw() } }), { ariaLabel: 'Remove image' }))),
    el('button', { type: 'button', className: 'quiet', textContent: ids.length ? 'Add another image' : 'Add image', title: 'You can also paste or drop images', onclick: () => chooser.click() }), chooser); changed() }
  async function add(files) {
    const mine = set
    for (const file of [...files].filter(f => f.type.startsWith('image/'))) {
      try {
        const { id } = await api('POST', '/api/images', { data: await base64(await prepare(file)) })
        if (mine === set) { ids.push(id); draw() }
      } catch (e) { fail(e.message) }
    }
  }
  const hasFiles = e => !box.hidden && e.dataTransfer?.types.includes('Files')
  form.addEventListener('paste', e => { if (!box.hidden && e.clipboardData.files.length) { e.preventDefault(); add(e.clipboardData.files) } })
  form.addEventListener('dragover', e => { if (hasFiles(e)) { e.preventDefault(); form.classList.add('dropping') } })
  form.addEventListener('dragleave', () => form.classList.remove('dropping'))
  form.addEventListener('drop', e => { form.classList.remove('dropping'); if (hasFiles(e)) { e.preventDefault(); add(e.dataTransfer.files) } })
  draw()
  return { get: () => ids, set(next = []) { set++; ids = [...next]; draw() } }
}

// ---- live state
const events = new EventSource('/api/events')
events.onmessage = e => { state = JSON.parse(e.data); offline = false; render() }
events.onerror = () => { offline = true; if (state) renderNotice(); else notice('The board server is not running.', true) }

// ---- what is used of the Claude plan, shown the way Claude itself does; only asked for while this page is on screen
async function showUsage() {
  if (document.hidden) return
  const usage = await api('GET', '/api/usage').catch(() => null)
  if (!usage) return
  const { at, windows } = usage
  const box = $('#usage')
  box.hidden = !!at && !windows
  if (!at) return box.replaceChildren('Usage not known right now')
  const old = Date.now() - at > 10 * 60_000
  const checked = `Checked at ${clock(at)}. Counts everything you do with Claude, not only this board.`
  box.replaceChildren(...(windows ?? []).map(({ name, used, resetsAt }) => {
    const bar = el('i')
    bar.style.width = Math.min(100, used) + '%'
    return el('span', { className: used >= 90 ? 'out' : used >= 75 ? 'low' : '', title: resetsAt ? `Resets ${clock(resetsAt)}. ${checked}` : checked }, name, el('span', { className: 'meter' }, bar), el('b', { textContent: `${Math.round(used)}% used` }), resetsAt && el('span', { className: 'resets', textContent: `resets ${clock(resetsAt)}` }))
  }), ...(old ? [`as of ${clock(at)}`] : []))
}
function clock(at) {
  const today = new Date(at).toDateString() === new Date().toDateString()
  return new Date(at).toLocaleString([], { ...(!today && { weekday: 'short' }), hour: 'numeric', minute: '2-digit' })
}
events.onopen = showUsage // when the page opens, and when the board is back after a restart
document.addEventListener('visibilitychange', showUsage)
setInterval(showUsage, 3 * 60_000)

const projectId = () => {
  const saved = localStorage.project
  return state.projects.some(p => p.id === saved) ? saved : state.projects[0]?.id
}
const project = () => state.projects.find(p => p.id === projectId())
const ticket = id => state.tickets.find(t => t.id === id)

const needsYou = t => !t.aside && (t.status === 'review' || t.proposed)
const laneOf = t => t.aside ? 'aside' : t.status
let showAside = false // that column is hidden every time the board opens

function render() {
  const has = state.projects.length > 0
  $('#welcome').hidden = has
  $('#board').hidden = !has
  document.querySelector('header').hidden = !has
  $('#project').replaceChildren(...state.projects.map(p => {
    const waiting = p.id !== projectId() && state.tickets.filter(t => t.projectId === p.id && needsYou(t)).length
    return el('option', { value: p.id, textContent: p.name + (waiting ? ` (${waiting} for you)` : ''), selected: p.id === projectId() })
  }))
  $('#busy').textContent = `${state.busy} of ${state.limit} sessions working`
  $('#limit-down').disabled = state.limit <= 1
  $('#pause').textContent = state.paused ? 'Resume work' : 'Pause work'
  $('#pause').setAttribute('aria-pressed', state.paused)
  const waiting = state.tickets.filter(needsYou).length
  document.title = (waiting ? `(${waiting}) ` : '') + 'Clanban'
  if (!flashTimer) renderNotice()
  if (has && dragId == null) renderBoard()
  renderDrawer()
}

function notice(content, bad = false) {
  $('#notice').hidden = !content
  $('#notice').className = bad ? 'bad' : ''
  $('#notice').replaceChildren(...[content].flat().filter(Boolean))
}
function renderNotice() {
  if (offline) return notice('The board has stopped, and working sessions stopped with it. Start it again to continue them.', true)
  if (!state.projects.length) return notice(null)
  if (state.paused) return notice(state.pauseReason ? `Work is paused. ${state.pauseReason}` : 'Work is paused. Sessions finish the step they are on, then wait.')
  notice(null)
}

const isReady = t => t.badge === 'Ready to review'
const isDraft = t => isReady(t) && t.rounds === 0 // a result the user has not given feedback on
const tone = t => t.aside && !t.answering ? '' : isDraft(t) ? 'draft' : t.error || t.flag === 'interrupted' ? 'bad' : t.answering ? 'working' : needsYou(t) ? 'review' : t.running ? 'working' : t.status === 'done' ? 'done' : ''
// On a card, a finished result says how far it is: a first draft, or its rounds.
const label = t => isDraft(t) ? 'First draft' : isReady(t) && rounds(t) || t.badge
const badge = t => el('span', { className: 'badge ' + tone(t), textContent: label(t), title: isDraft(t) ? 'You have not given feedback on this result yet' : isReady(t) ? ROUNDS : '' })
function ago(at) {
  const min = Math.round((Date.now() - at) / 60000)
  return min < 1 ? 'just now' : min < 60 ? `${min} min` : min < 1440 ? `${Math.round(min / 60)} h` : `${Math.round(min / 1440)} d`
}

// The newest is on top, and a question counts too. While a ticket works, only its start does, or the cards would keep swapping places.
const rounds = t => t.rounds ? `${t.rounds} ${t.rounds === 1 ? 'round' : 'rounds'}` : ''
const ROUNDS = 'How often you sent feedback on a finished result'
let mostRounds = true // the order of Needs review and Done
const touched = t => t.status === 'active' ? t.changedAt : Math.max(t.changedAt, t.lastEventAt ?? 0)

// Columns and cards stay the same elements between updates, so scrolling, focus and pictures are left alone.
const lanes = new Map() // status -> { lane, count, box, empty }
const cards = new Map() // ticket id -> { node, ago, look }
function renderBoard() {
  if (!lanes.size) for (const [status, name] of Object.entries(LANES)) {
    const count = el('span', { className: 'count' }), box = el('div', { className: 'cards' }), empty = el('p', { className: 'empty', textContent: EMPTY[status] })
    const lane = el('section', { className: 'lane' }, el('h2', {}, name, count, status === 'new' ? el('button', { textContent: 'New ticket', onclick: () => editTicket() }) : null, ['review', 'done'].includes(status) ? orderPicker() : null), box)
    lane.dataset.status = status
    lanes.set(status, { lane, count, box, empty })
    $('#board').append(lane)
  }
  const focused = document.activeElement?.closest?.('.card')
  const mine = state.tickets.filter(t => t.projectId === projectId())
  const aside = mine.filter(t => t.aside).length
  $('#show-aside').hidden = !aside && !showAside
  $('#show-aside').textContent = `Set aside: ${aside}`
  $('#show-aside').title = (showAside ? 'Hide' : 'Show') + ' the tickets you do not want to do'
  $('#show-aside').setAttribute('aria-pressed', showAside)
  lanes.get('aside').lane.hidden = !showAside
  for (const [status, { lane, count, box, empty }] of lanes) {
    const list = mine.filter(t => laneOf(t) === status)
    if (status !== 'new') list.sort((a, b) => (mostRounds && ['review', 'done'].includes(status) && b.rounds - a.rounds) || touched(b) - touched(a))
    lane.classList.toggle('has', list.length > 0)
    count.textContent = list.length || ''
    const pick = lane.querySelector('.order')
    if (pick) { pick.hidden = !list.some(t => t.rounds); pick.value = mostRounds ? 'rounds' : '' }
    place(box, list.length ? list.map(card) : [empty])
  }
  for (const id of cards.keys()) if (!mine.some(t => t.id === id)) cards.delete(id)
  if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true }) // moving a card takes its focus away
}
function orderPicker() {
  const pick = el('select', { className: 'order', title: ROUNDS, onchange: () => { mostRounds = pick.value === 'rounds'; renderBoard(); for (const { box } of lanes.values()) box.scrollTop = 0 } },
    el('option', { value: 'rounds', textContent: 'Rounds' }), el('option', { value: '', textContent: 'Latest' }))
  pick.setAttribute('aria-label', 'Order')
  return pick
}
function place(box, nodes) {
  for (const n of [...box.children]) if (!nodes.includes(n)) n.remove()
  nodes.forEach((n, i) => { if (box.children[i] !== n) box.insertBefore(n, box.children[i] ?? null) })
}
function card(t) {
  if (!cards.has(t.id)) {
    const node = el('button', { onclick: () => openTicket(t.id) })
    node.dataset.id = t.id
    cards.set(t.id, { node, ago: el('span') })
  }
  const c = cards.get(t.id)
  c.ago.textContent = [`#${t.id}`, !isReady(t) && rounds(t), ago(touched(t))].filter(Boolean).join(' · ')
  c.ago.title = t.rounds ? ROUNDS + ': ' + t.rounds : ''
  const excerpt = t.status === 'new' ? (t.error ?? t.description) : t.status === 'review' ? (t.error ?? t.lastReply ?? t.description) : t.description
  const plain = excerpt.replace(/[*`#]+/g, '').trim(), title = t.title
  const repeats = title.endsWith('…') ? plain.startsWith(title.slice(0, -1)) : plain.split('\n')[0].trim() === title // the title is often its first line
  const preview = (repeats ? plain.slice(title.length).trim() : plain).slice(0, 400)
  const look = JSON.stringify([title, preview, t.picture, label(t), tone(t)])
  c.node.className = 'card' + (t.id === openId ? ' open' : '')
  c.node.draggable = t.status !== 'active'
  if (c.look !== look) {
    c.look = look
    c.node.replaceChildren(...[t.picture ? el('img', { src: imageUrl(t.picture), alt: '', draggable: false }) : null,
      el('strong', { textContent: title }),
      preview ? el('span', { className: 'excerpt', textContent: preview }) : null,
      el('span', { className: 'foot' }, badge(t), c.ago)].filter(Boolean))
  }
  return c.node
}

// ---- dragging. Allowed: reorder New; review, confirmed or done to Active (asks for feedback); review to Confirmed; anything that is not working to Set aside, and back to its own column.
const board = $('#board')
const canDrop = (t, to) => t.aside ? to === t.status || (to === 'active' && t.status !== 'new') : to === 'aside' ? !t.running : t.status === 'new' ? to === 'new' : to === 'active' ? t.status !== 'active' : to === 'confirmed' && t.status === 'review'
const clearDrop = () => document.querySelectorAll('.drop, .above').forEach(n => n.classList.remove('drop', 'above'))
board.addEventListener('dragstart', e => {
  dragId = Number(e.target.dataset.id)
  e.dataTransfer.setData('text/plain', '#' + dragId)
  e.target.classList.add('dragging')
})
board.addEventListener('dragover', e => {
  const lane = e.target.closest('.lane')
  clearDrop()
  if (!lane || dragId == null || !canDrop(ticket(dragId), lane.dataset.status)) return
  e.preventDefault()
  const over = lane.dataset.status === 'new' && e.target.closest('.card')
  over ? over.classList.add('above') : lane.classList.add('drop')
})
board.addEventListener('drop', e => {
  e.preventDefault()
  const id = dragId, to = e.target.closest('.lane').dataset.status, before = e.target.closest('.card')?.dataset.id
  if (to === 'aside') act('POST', `/api/tickets/${id}/aside`)
  else if (ticket(id).aside && to !== 'active') act('POST', `/api/tickets/${id}/back`, { before: before ?? null })
  else if (to === 'new') { if (Number(before) !== id) act('POST', `/api/tickets/${id}/order`, { before: before ?? null }) }
  else if (to === 'confirmed') {
    if (openId) keepDraft()
    const typed = drafts.get(id)
    typed?.text.trim() || typed?.images.length ? openTicket(id) : act('POST', `/api/tickets/${id}/confirm`) // shows what would go along
  }
  else { openTicket(id); $('#d-text').focus() }
})
board.addEventListener('dragend', e => { dragId = null; e.target.classList.remove('dragging'); clearDrop(); renderBoard() })

// ---- one ticket
let chatKey = null
// What is typed goes along when the user confirms, and the button says so.
function nameConfirm() {
  const b = $('#d-confirm')
  if (b) b.textContent = $('#d-text').value.trim() || feedbackImages.get().length ? 'Send and confirm' : 'Confirm'
}
$('#d-text').oninput = nameConfirm
const feedbackImages = imagePicker($('#d-images'), $('#d-feedback'), flash, nameConfirm)
const keepDraft = () => drafts.set(openId, { text: $('#d-text').value, images: feedbackImages.get() })
function openTicket(id) {
  if (openId) keepDraft()
  openId = id
  chatKey = null
  $('#d-text').value = drafts.get(id)?.text ?? ''
  feedbackImages.set(drafts.get(id)?.images)
  $('#d-desc').open = ticket(id).status === 'new'
  showDescription(ticket(id))
  $('#d-chat').replaceChildren()
  $('#d-model').textContent = ''
  $('#d-asks').replaceChildren()
  render()
  $('#d-close').focus({ preventScroll: true })
}
function closeTicket() {
  if (!openId) return
  keepDraft()
  const id = openId
  openId = null
  render()
  document.querySelector(`.card[data-id="${id}"]`)?.focus({ preventScroll: true })
}
const showDescription = t => $('#d-desc .md').replaceChildren(...[...markdown(t.description), gallery(t.images)].filter(Boolean))
function renderDrawer() {
  const t = openId && ticket(openId)
  $('#drawer').hidden = !t
  if (!t) { openId = null; return }
  $('#d-title').textContent = t.title
  $('#d-badge').className = 'badge ' + tone(t)
  $('#d-badge').textContent = [`#${t.id}`, isDraft(t) ? label(t) : t.badge, rounds(t)].filter(Boolean).join(' · ')
  const problem = t.aside ? t.error ?? 'You set this ticket aside. Everything is kept, and nothing happens with it until you bring it back.'
    : t.proposed ? `Claude suggested this ticket while working on #${t.from}. It starts once you approve it.`
    : t.flag === 'interrupted' ? 'This session was interrupted, probably because the board was closed while it worked.'
    : t.flag === 'stopped' ? 'You stopped this session. Send feedback to continue it.'
    : t.flag === 'answer' && !t.asks.length ? 'This session is waiting for your answer in the Claude app.' : t.error
  $('#d-problem').hidden = !problem
  $('#d-problem').className = 'problem' + ((t.aside && !t.error) || t.proposed || ['answer', 'stopped'].includes(t.flag) ? ' ask' : '')
  $('#d-problem').textContent = problem ?? ''
  if (t.status === 'new') showDescription(t)
  renderAsks(t)

  const text = $('#d-text')
  const started = t.status !== 'new'
  const canSend = started && !t.asks.length && !t.appBusy
  text.hidden = $('#d-images').hidden = !canSend
  text.placeholder = t.status === 'active' ? 'Add something while it works' : t.answering ? 'Ask more, or send feedback to have something changed' : t.aside ? 'Ask something, or send feedback to continue this ticket' : t.status === 'confirmed' ? 'Send feedback to reopen this ticket' : t.status === 'done' ? 'Ask something, or send feedback to reopen this ticket' : 'What should change? You can also just ask something'
  const button = (label, onclick, className = '') => el('button', { type: 'button', textContent: label, onclick, className })
  const post = (action, body) => act('POST', `/api/tickets/${t.id}/${action}`, body)
  const remove = async () => {
    if (!confirm(started ? 'Remove this ticket from the board? Work that is not merged yet stays in its worktree and branch.' : 'Delete this ticket?')) return
    act('DELETE', `/api/tickets/${t.id}`)
  }
  const p = state.projects.find(p => p.id === t.projectId)
  const first = state.tickets.find(x => x.projectId === t.projectId && laneOf(x) === 'new')
  const buttons = [
    !t.running && button(started ? 'Remove' : 'Delete', remove, 'quiet danger'),
    !t.running && !t.aside && Object.assign(button('Set aside', () => post('aside'), 'quiet'), { title: 'For what you do not want to do, at least not now. The chat and the work are kept.' }),
    t.hasSession && !t.running && button('Open in Claude', () => post('open'), 'quiet'),
    started && !t.running && p.tryCommand && button(trying.has(t.id) ? 'Starting…' : p.tryLabel || 'Try it', () => tryOut(t.id)),
    el('span', { className: 'spacer' }),
    !t.aside && t.status === 'new' && !t.proposed && first !== t && button('Move to top', () => post('order', { before: first.id })),
    button(t.status === 'new' ? 'Edit' : 'Rename', () => editTicket(t), t.status === 'new' ? '' : 'quiet'),
    !t.aside && t.proposed && button('Approve', () => post('approve'), 'primary'),
    t.canStop && button('Stop', () => post('stop')),
    !t.aside && t.canRetry && button(t.status === 'new' ? 'Try again' : 'Continue where it stopped', () => post('retry')),
    canSend && (t.answering || (['review', 'done'].includes(t.status) && !t.running)) && Object.assign(button('Ask', () => sendText('ask')), { title: 'Claude answers right away and changes nothing. The ticket stays where it is.' }),
    canSend && el('button', { textContent: 'Send feedback', className: t.aside || t.status === 'review' ? '' : 'primary' }),
    t.aside && !t.running && button('Bring back', () => post('back'), 'primary'),
    !t.aside && t.status === 'review' && !t.running && t.flag !== 'answer' && Object.assign(button('Confirm', () => sendText('confirm'), 'primary'), { id: 'd-confirm' }),
  ].filter(Boolean)
  const signature = JSON.stringify([p.tryCommand && p.tryLabel, trying.has(t.id), t.id, t.title, t.description, t.images, t.proposed, t.aside, t.status, t.flag, t.running, t.canStop, t.canRetry, t.hasSession, t.asks.length, t.appBusy, t.answering, first === t, first?.id])
  if ($('#d-actions').dataset.for !== signature) {
    $('#d-actions').dataset.for = signature
    $('#d-actions').replaceChildren(...buttons)
    nameConfirm()
  }
  const pause = t.waiting ? 'Claude is waiting for something it started in the background, such as a test. It goes on by itself when that is done' + (t.badge === 'Pausing' ? ', and pauses then.' : '.') + ' Press Stop if you do not want to wait.'
    : t.badge === 'Pausing' ? (t.toldPause ? 'Claude has read your pause and is finishing up.' : 'You asked for a pause. Claude reads that when the step it is on ends. That can take a few minutes, for example while it writes a large file.')
    : t.badge === 'Paused' && t.status === 'active' ? 'Paused. Press Resume work, and Claude continues where it stopped.' : ''
  if ($('#d-pause').textContent !== pause) {
    $('#d-pause').textContent = pause
    $('#d-pause').hidden = !pause
    toEnd()
  }
  loadChat(t)
}

// ---- the project's own button to try a result, such as starting the game
const trying = new Set()
async function tryOut(id) {
  if (trying.has(id)) return
  trying.add(id); renderDrawer()
  try { const { message } = await api('POST', `/api/tickets/${id}/try`); if (message) flash(message, false) } catch (e) { flash(e.message) }
  trying.delete(id); renderDrawer()
}

// ---- questions and permissions a working session is waiting on. Kept in place while they are open, so typing is not lost.
function renderAsks(t) {
  const box = $('#d-asks')
  const kept = new Map([...box.children].map(n => [n.dataset.ask, n]))
  for (const [id, node] of kept) if (!t.asks.some(a => a.id === id)) node.remove()
  for (const a of t.asks) {
    if (kept.has(a.id)) continue
    const form = a.kind === 'question' ? questionForm(t.id, a) : permissionForm(t.id, a)
    form.dataset.ask = a.id
    box.append(form)
  }
}
async function sendAnswer(form, id, body) {
  const buttons = [...form.querySelectorAll('button')]
  buttons.forEach(b => (b.disabled = true))
  try { await api('POST', `/api/tickets/${id}/answer`, body) } catch (e) { flash(e.message); buttons.forEach(b => (b.disabled = false)) }
}
function permissionForm(id, a) {
  const why = el('input', { placeholder: 'Optional: why not, or what to do instead', autocomplete: 'off' })
  why.setAttribute('aria-label', 'Reason for saying no')
  const form = el('form', { className: 'ask-form' },
    el('strong', { textContent: a.title }), a.about ? el('p', { textContent: a.about }) : null,
    el('pre', {}, el('code', { textContent: a.detail })), a.reason ? el('p', { className: 'hint', textContent: a.reason }) : null, why,
    el('div', { className: 'actions' },
      el('button', { type: 'submit', textContent: 'Say no' }),
      el('button', { type: 'button', className: 'primary', textContent: 'Allow once', onclick: () => sendAnswer(form, id, { ask: a.id, allow: true }) })))
  form.onsubmit = e => { e.preventDefault(); sendAnswer(form, id, { ask: a.id, allow: false, message: why.value }) }
  return form
}
function questionForm(id, a) {
  const form = el('form', { className: 'ask-form' })
  const fields = a.questions.map((q, n) => {
    const options = q.options.map(o => el('label', { className: 'radio' },
      el('input', { type: q.multiSelect ? 'checkbox' : 'radio', name: `q${n}`, value: o.label }),
      el('span', {}, o.label, o.description ? el('span', { className: 'hint', textContent: ' ' + o.description }) : null)))
    const other = el('input', { placeholder: 'Or type your own answer', autocomplete: 'off' })
    other.setAttribute('aria-label', 'Your own answer')
    other.oninput = () => { if (!q.multiSelect && other.value) form.querySelectorAll(`[name=q${n}]`).forEach(r => (r.checked = false)) }
    form.append(el('fieldset', {}, el('legend', { textContent: q.question }), ...options, other))
    return { q, n, other }
  })
  form.append(el('div', { className: 'actions' }, el('button', { className: 'primary', textContent: 'Send answer' })))
  form.onsubmit = e => {
    e.preventDefault()
    const answers = {}
    for (const { q, n, other } of fields) {
      const picked = [...form.querySelectorAll(`[name=q${n}]:checked`)].map(x => x.value)
      if (other.value.trim()) picked.push(other.value.trim())
      if (!picked.length) return flash(a.questions.length > 1 ? 'Answer every question first.' : 'Choose or type an answer first.')
      answers[q.question] = picked.join(', ')
    }
    sendAnswer(form, id, { ask: a.id, answers })
  }
  return form
}
$('#d-feedback').onsubmit = e => { e.preventDefault(); sendText('feedback') }
async function sendText(action) {
  const id = openId, text = $('#d-text').value, images = feedbackImages.get()
  try {
    await api('POST', `/api/tickets/${id}/${action}`, { text, images })
    drafts.delete(id)
    if (openId === id) { $('#d-text').value = ''; feedbackImages.set(); nameConfirm(); atEnd = true; toEnd() }
  } catch (err) { flash(err.message) }
}
$('#d-text').onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('#d-feedback').requestSubmit() }
$('#d-close').onclick = closeTicket
board.addEventListener('click', e => { if (!e.target.closest('button')) closeTicket() }) // beside the ticket
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !document.querySelector('dialog[open]')) closeTicket() })

// The chat stays at its newest message until the user scrolls up, also while images are still loading.
let atEnd = true
const toEnd = () => { if (atEnd) $('#d-body').scrollTop = $('#d-body').scrollHeight }
const noteEnd = () => { const b = $('#d-body'); atEnd = b.scrollHeight - b.scrollTop - b.clientHeight < 80 }
$('#d-body').addEventListener('scroll', noteEnd)
$('#d-body').addEventListener('toggle', noteEnd, true) // opening steps to read them also counts as leaving the end
$('#d-body').addEventListener('load', toEnd, true)

// ---- full screen, remembered for the next ticket
function setFull(full) {
  const body = $('#d-body'), top = () => body.getBoundingClientRect().top
  noteEnd()
  const wasAtEnd = atEnd
  // What is being read stays where it is, although every line gets another length.
  const reading = [...$('#d-chat').children].find(n => n.getBoundingClientRect().bottom > top())
  const box = reading?.getBoundingClientRect(), part = box && (top() - box.top) / box.height
  $('#drawer').classList.toggle('full', full)
  const name = full ? 'Leave full screen' : 'Full screen'
  $('#d-full').title = name
  $('#d-full').setAttribute('aria-label', name)
  if (wasAtEnd) body.scrollTop = body.scrollHeight
  else if (reading) { const now = reading.getBoundingClientRect(); body.scrollTop += now.top + part * now.height - top() }
}
setFull(localStorage.full === 'yes')
const toggleFull = () => { const full = !$('#drawer').classList.contains('full'); localStorage.full = full ? 'yes' : 'no'; setFull(full) }
$('#d-full').onclick = toggleFull
$('.drawer-head').onmousedown = e => { if (e.detail > 1 && !e.target.closest('h2')) e.preventDefault() } // or it selects text
$('.drawer-head').ondblclick = e => { if (!e.target.closest('button, h2')) toggleFull() }

async function loadChat(t, again) {
  const key = [t.id, t.lastEventAt, t.changedAt, JSON.stringify([t.pending, t.sent])].join()
  if (again ? key !== chatKey || openId !== t.id : key === chatKey) return
  if (!chatKey) atEnd = true
  chatKey = key
  if (t.status === 'new') {
    return $('#d-chat').replaceChildren(el('p', { className: 'empty', textContent: 'The chat appears here once a session picks this ticket up.' }))
  }
  let chat
  try { chat = await api('GET', `/api/tickets/${t.id}/chat`) } catch { chatKey = null; return }
  if (openId !== t.id || chatKey !== key) return
  $('#d-model').textContent = chat.model ?? ''
  const opened = new Set([...document.querySelectorAll('.tools[open]')].map(d => d.dataset.at))
  const nodes = []
  let tools = null, count = 0
  for (const m of chat.items) {
    if (m.who === 'tool' || m.who === 'thinking') {
      if (!tools) {
        tools = el('details', { className: 'tools' }, el('summary'))
        tools.dataset.at = m.at
        tools.open = opened.has(m.at)
        count = 0
        nodes.push(tools)
      }
      if (m.who === 'tool') count++
      tools.append(m.who === 'tool' ? stepRow(t.id, m) : el('div', { className: 'thought md' }, ...markdown(m.text)))
      const seen = [...tools.querySelectorAll('.call')].flatMap(row => stepRows.get(row.dataset.id).pictures)
      tools.firstChild.replaceChildren(!count ? 'Thinking' : count === 1 ? '1 step' : `${count} steps`, thumbs(seen))
      continue
    }
    tools = null
    nodes.push(message(m.who, m.text, m.images, { board: 'From the board', user: m.asked ? 'You asked' : 'You' }[m.who]))
  }
  if (chat.total > chat.items.length) nodes.unshift(el('p', { className: 'empty', textContent: 'Older messages are not shown here. Open the session in Claude to see everything.' }))
  // Sent to a working session, but not in its chat yet.
  for (const m of chat.sent ?? []) nodes.push(message('user', m.text, m.images, (m.asked ? 'You asked' : 'You') + (m.first || m.read ? '' : '. Claude reads this after the step it is on')))
  if (t.pending) nodes.push(message('user', t.pending.text, t.pending.images, t.pending.failed ? 'You. Claude has not read this' : 'You, waiting to be sent'))
  // Images that are already on screen are kept, so the chat does not jump when it updates.
  const shown = new Map([...document.querySelectorAll('#d-chat .msg img')].map(i => [i.src, i]))
  for (const n of nodes) for (const i of n.matches('.msg') ? n.querySelectorAll('img') : []) if (shown.has(i.src)) i.replaceWith(shown.get(i.src))
  const scrolled = [...document.querySelectorAll('#d-chat .call pre')].map(p => [p, p.scrollTop, p.scrollLeft])
  $('#d-chat').replaceChildren(...nodes)
  for (const [p, top, left] of scrolled) p.scrollTo(left, top)
  toEnd()
  // Claude Code writes a step down just after the board hears of it, so look once more: it may run for minutes.
  if (t.running && !again) setTimeout(loadChat, 1000, t, true)
}
// A step opens to show what Claude ran and what came back. Its row is kept between updates, so it stays open while Claude works.
const stepRows = new Map() // call id -> { row, pictures, update }
// Small pictures at the right of a step, or of a folded group of steps: what Claude looked at. They open large.
const THUMBS = 8
function picture(ticketId, m, n) {
  const href = `/api/tickets/${ticketId}/picture?call=${encodeURIComponent(m.id)}&n=${n}`
  return el('a', { href, target: '_blank', title: m.text }, el('img', { src: href, alt: 'Picture Claude looked at', loading: 'lazy' }))
}
const thumbs = links => el('span', { className: 'thumbs' }, links.length > THUMBS ? `+${links.length - THUMBS}` : null, ...links.slice(-THUMBS))
function stepRow(ticketId, m) {
  if (!m.id) return el('div', { textContent: m.name + (m.text ? ': ' + m.text : '') }) // nothing more is known about it
  if (!stepRows.has(m.id)) {
    const body = el('div', { className: 'call-body' })
    const row = el('details', { className: 'call' }, el('summary', { title: m.text }, el('span', { textContent: m.name + (m.text ? ': ' + m.text : '') })), body)
    row.dataset.id = m.id
    const pictures = [] // for the group's own line; the step has another set beside it
    let done, loaded = null // loaded: whether the step was done when its text was fetched
    const load = async () => {
      if (!row.open || loaded === done) return
      const now = loaded = done
      try {
        const { input, result } = await api('GET', `/api/tickets/${ticketId}/step?call=${encodeURIComponent(m.id)}`)
        if (loaded !== now) return
        body.replaceChildren(el('pre', { textContent: input }), result == null ? 'No result yet.' : result ? el('pre', { className: 'result', textContent: result }) : pictures.length ? '' : 'Done, without any text.',
          ...pictures.map((_, n) => picture(ticketId, m, n)))
      } catch (e) { loaded = null; body.replaceChildren(e.message) }
      noteEnd()
    }
    row.ontoggle = load
    stepRows.set(m.id, { row, pictures, update(m) {
      done = m.done
      row.classList.toggle('failed', m.failed)
      if (m.pictures > pictures.length) {
        for (let n = pictures.length; n < m.pictures; n++) pictures.push(picture(ticketId, m, n))
        row.firstChild.append(thumbs(pictures.map((_, n) => picture(ticketId, m, n))))
      }
      load()
    } })
  }
  const { row, update } = stepRows.get(m.id)
  update(m)
  return row
}
const message = (who, text, images, from) => el('div', { className: 'msg ' + who }, from ? el('div', { className: 'from', textContent: from }) : null, el('div', { className: 'md' }, ...markdown(text)), gallery(images))

// ---- a small, safe Markdown renderer: builds nodes, never HTML from text
function inline(text) {
  const out = []
  let last = 0
  for (const m of text.matchAll(/`([^`]+)`|\*\*(.+?)\*\*|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s)]+)/g)) {
    out.push(text.slice(last, m.index))
    if (m[1]) out.push(el('code', { textContent: m[1] }))
    else if (m[2]) out.push(el('strong', {}, ...inline(m[2])))
    else {
      const href = m[4] ?? m[5]
      out.push(/^https?:\/\//.test(href) ? el('a', { href, target: '_blank', rel: 'noreferrer', textContent: m[3] ?? href }) : el('code', { textContent: m[3] }))
    }
    last = m.index + m[0].length
  }
  out.push(text.slice(last))
  return out.filter(x => x !== '')
}
function markdown(src) {
  const out = []
  const lines = src.split('\n')
  const cells = l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())
  for (let i = 0; i < lines.length;) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }
    if (/^\s*```/.test(line)) {
      const code = []
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i])
      i++
      out.push(el('pre', {}, el('code', { textContent: code.join('\n') })))
    } else if (/^\s*>/.test(line)) {
      const quote = []
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) quote.push(lines[i].replace(/^\s*> ?/, ''))
      out.push(el('blockquote', {}, ...inline(quote.join(' ').trim().replace(/^\*([^*]+)\*$/, '$1'))))
    } else if (/^#{1,6} /.test(line)) {
      out.push(el('h3', {}, ...inline(line.replace(/^#+ /, '')))); i++
    } else if (line.includes('|') && /^[\s|:-]+$/.test(lines[i + 1] ?? '') && lines[i + 1].includes('-')) {
      const table = el('table', {}, el('tr', {}, ...cells(line).map(c => el('th', {}, ...inline(c)))))
      for (i += 2; i < lines.length && lines[i].includes('|'); i++) table.append(el('tr', {}, ...cells(lines[i]).map(c => el('td', {}, ...inline(c)))))
      out.push(table)
    } else if (/^\s*([-*]|\d+\.) /.test(line)) {
      const ordered = /^\s*\d/.test(line)
      const list = el(ordered ? 'ol' : 'ul')
      if (ordered) list.start = parseInt(line)
      for (; i < lines.length && /^\s*([-*]|\d+\.) /.test(lines[i]) && /^\s*\d/.test(lines[i]) === ordered; i++) list.append(el('li', {}, ...inline(lines[i].replace(/^\s*([-*]|\d+\.) /, ''))))
      out.push(list)
    } else {
      const p = el('p')
      for (; i < lines.length && lines[i].trim() && !/^\s*(```|[-*] |\d+\. |#{1,6} )/.test(lines[i]) || p.childNodes.length === 0; i++) {
        if (p.childNodes.length) p.append(el('br'))
        p.append(...inline(lines[i]))
      }
      out.push(p)
    }
  }
  return out
}

// ---- dialogs
document.querySelectorAll('[data-close]').forEach(b => (b.onclick = () => b.closest('dialog').close()))
function formDialog(dialog, submit) {
  const form = dialog.querySelector('form'), error = dialog.querySelector('.form-error'), button = form.querySelector('[type=submit]')
  form.onsubmit = async e => {
    e.preventDefault()
    button.disabled = true
    error.textContent = ''
    try { await submit(Object.fromEntries(new FormData(form))); dialog.close() } catch (err) { error.textContent = err.message }
    button.disabled = false
  }
  return prefill => {
    form.reset()
    error.textContent = ''
    for (const [k, v] of Object.entries(prefill ?? {})) form.elements[k].value = v
    dialog.showModal()
  }
}
let editing = null // the ticket being edited; once it has started, only its title can change
const ticketImages = imagePicker($('#t-images'), $('#ticket-dialog form'), message => { $('#ticket-dialog .form-error').textContent = message })
const showTicketForm = formDialog($('#ticket-dialog'), data =>
  !editing ? api('POST', '/api/tickets', { ...data, images: ticketImages.get(), projectId: projectId() })
    : editing.status === 'new' ? api('PATCH', `/api/tickets/${editing.id}`, { ...data, images: ticketImages.get() })
    : api('POST', `/api/tickets/${editing.id}/rename`, { title: data.title }))
function editTicket(t) {
  editing = t ?? null
  const renaming = !!t && t.status !== 'new'
  $('#t-heading').textContent = renaming ? 'Rename ticket' : t ? 'Edit ticket' : 'New ticket'
  $('#ticket-dialog textarea').closest('label').hidden = $('#t-images').hidden = $('#ticket-dialog .hint').hidden = renaming
  ticketImages.set(t?.images)
  $('#ticket-dialog [type=submit]').textContent = t ? 'Save' : 'Add ticket'
  const templates = t ? [] : readTemplates(project().templates)
  $('#t-templates').hidden = !templates.length
  $('#t-templates').replaceChildren(...templates.map(x => el('button', { type: 'button', textContent: x.name, onclick: () => useTemplate(x, templates) })))
  showTicketForm(t && { title: t.title, description: t.description })
}
// "# Name" starts a template; what follows, up to the next such line, is its text.
const readTemplates = src => (src ?? '').split(/^# +/m).slice(1).map(s => {
  const [name, ...text] = s.split('\n')
  return { name: name.trim(), text: text.join('\n').trim() }
}).filter(x => x.name && x.text)
function useTemplate({ text }, templates) {
  const box = $('#ticket-dialog textarea'), typed = box.value.trim()
  const kept = typed && !templates.some(x => x.text === typed) ? typed + '\n\n' : '' // never throw away what the user wrote
  box.value = kept + text
  const blank = text.match(/\[[^\]\n]*\]/)
  box.focus()
  if (blank) box.setSelectionRange(kept.length + blank.index, kept.length + blank.index + blank[0].length)
}
$('#ticket-dialog textarea').onkeydown = e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) e.target.form.requestSubmit() }
let editingProject = null
const showProjectForm = formDialog($('#project-dialog'), async data => {
  if (editingProject) await api('PATCH', `/api/projects/${editingProject}`, data)
  else localStorage.project = (await api('POST', '/api/projects', data)).id
})
function openProject(p) {
  editingProject = p?.id ?? null
  $('#p-heading').textContent = p ? 'Project settings' : 'Add project'
  $('#project-dialog [type=submit]').textContent = p ? 'Save' : 'Add project'
  $('#project-dialog [name=folder]').readOnly = !!p
  $('#p-wrapup').hidden = !!p && !p.git
  $('#p-more').hidden = !p
  $('#p-branch').hidden = !!p && !p.git
  $('#p-more-settings').open = !!p
  const models = $('#project-dialog [name=model]')
  if (p?.model && ![...models.options].some(o => o.value === p.model)) models.append(new Option(p.model, p.model)) // one that is not in the list, kept as it is
  showProjectForm(p && Object.fromEntries(['name', 'folder', 'wrapUp', 'permissionMode', 'model', 'effort', 'baseBranch', 'maxParallel', 'instructions', 'templates', 'tryLabel', 'tryCommand'].map(k => [k, p[k] ?? ''])))
}
$('#first-project').onclick = () => openProject()
$('#project').onchange = e => { localStorage.project = e.target.value; closeTicket(); render() }
$('#project-menu').onclick = () => openProject(project())
$('#p-add').onclick = () => { $('#project-dialog').close(); openProject() }
$('#p-remove').onclick = async () => {
  if (!confirm(`Remove ${project().name} and its tickets from the board? The folder and the work in it stay as they are.`)) return
  try { await api('DELETE', `/api/projects/${editingProject}`); $('#project-dialog').close() } catch (e) { $('#project-dialog .form-error').textContent = e.message }
}
$('#show-aside').onclick = () => { showAside = !showAside; renderBoard(); if (showAside) lanes.get('aside').lane.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }
$('#pause').onclick = () => act('POST', '/api/settings', { paused: !state.paused })
$('#limit-down').onclick = () => act('POST', '/api/settings', { limit: state.limit - 1 })
$('#limit-up').onclick = () => act('POST', '/api/settings', { limit: state.limit + 1 })
setInterval(() => { if (state && dragId == null && !$('#board').hidden) renderBoard() }, 60_000)
