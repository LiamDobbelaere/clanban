// The board as a web server. Everything outside it (Claude, the app) is passed in, so tests can replace it.
import http from 'node:http'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Board, UserError } from './board.mjs'
import { Runner } from './runner.mjs'
import { IMAGE_ID, Images } from './images.mjs'
import { countRounds, readChat, readPicture, readStep } from './transcript.mjs'
import { ASK } from './prompts.mjs'
import { checkBranch, inspectFolder, pushBase, removeWorktree, wrapUpProblem } from './project.mjs'

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

export function createApp({ port, dataDir, query, createSdkMcpServer, openInApp, sessionStatuses, readUsage, openLink }) {
  // ---- state on disk, and live updates to open pages
  const file = path.join(dataDir, 'board.json')
  fs.mkdirSync(dataDir, { recursive: true })
  const board = new Board(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined)
  const images = new Images(path.join(dataDir, 'images'))
  const pages = new Set()
  let lastSaved = ''
  let closing = false

  function changed() {
    if (closing) return // what is on disk says which sessions were working; the next start shows those as interrupted
    for (let job; (job = board.next());) runner.run(job)
    const data = JSON.stringify(board.data, null, 2)
    if (data === lastSaved) return
    lastSaved = data
    fs.writeFileSync(file + '.tmp', data)
    fs.renameSync(file + '.tmp', file)
    const state = `data: ${JSON.stringify(board.view())}\n\n`
    for (const res of pages) res.write(state)
  }
  async function checkWrapUp(ticket) {
    const project = board.project(ticket.projectId)
    const problem = await (ticket.sessionId ? wrapUpProblem : pushBase)(project, ticket)
    if (!board.data.tickets.includes(ticket)) return
    board.verified(ticket.id, problem)
    changed()
  }
  const runner = new Runner({ board, images, query, createSdkMcpServer, changed, onWrapUp: checkWrapUp })

  // ---- follow sessions the user opened in the Claude app
  async function followApp() {
    const open = board.data.tickets.filter(t => t.inApp && !t.running)
    if (!open.length) return
    const statuses = await sessionStatuses().catch(() => null)
    if (!statuses) return
    for (const t of open) {
      if (!board.appStatus(t.id, statuses.get(t.sessionId))) continue
      const chat = !t.appBusy && t.transcript && await readChat(t.transcript, { limit: Infinity, results: false }).catch(() => null)
      if (chat) {
        board.progress(t.id, { reply: chat.items.findLast(i => i.who === 'claude')?.text })
        board.counted(t.id, countRounds(t.history, chat.items))
      }
      changed()
    }
  }

  async function countOldRounds() {
    for (const t of board.data.tickets.filter(t => t.rounds == null)) {
      const { items } = t.transcript ? await readChat(t.transcript, { limit: Infinity, results: false }).catch(() => ({ items: [] })) : { items: [] }
      if (closing) return
      if (board.data.tickets.includes(t)) board.counted(t.id, countRounds(t.history, items))
    }
    changed()
  }

  // ---- how much of the Claude plan is used; only looked up when a page asks, and pages share one look
  let usage = { at: null, windows: null } // windows stays null for accounts without these limits
  let looking = null
  function planUsage() {
    if (Date.now() - usage.at < 60_000) return usage
    return looking ??= readUsage()
      .then(windows => (usage = { at: Date.now(), windows }), () => usage) // on failure the last known numbers, with their time
      .finally(() => { looking = null })
  }

  // ---- the project's button to try a ticket's result: runs the user's own command, and waits until it has started things
  const trying = new Map() // ticket id -> the run that is starting; pressing again joins it
  function tryOut(t) {
    if (!trying.has(t.id)) trying.set(t.id, startTry(t).finally(() => trying.delete(t.id)))
    return trying.get(t.id)
  }
  async function startTry(t) {
    const { tryCommand, folder, baseBranch } = board.project(t.projectId)
    if (!tryCommand) throw new UserError('This project has no command for that yet. Add one in its settings.')
    const cwd = t.worktree && fs.existsSync(t.worktree) ? t.worktree : folder
    return new Promise((done, fail) => {
      const child = spawn(tryCommand, { shell: true, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, CLANBAN_FOLDER: cwd, CLANBAN_TICKET: String(t.id), CLANBAN_TITLE: t.title, CLANBAN_BASE: baseBranch ?? '' } })
      let said = ''
      for (const out of [child.stdout, child.stderr]) out.setEncoding('utf8').on('data', s => { said = (said + s).slice(-4000) })
      child.on('error', e => fail(new UserError(e.message)))
      child.on('exit', code => {
        const last = said.trim().split('\n').at(-1)?.trim()
        code ? fail(new UserError(last || `The command failed (${code}).`)) : done({ message: last })
      })
    })
  }

  // ---- requests
  const imageIds = ids => {
    if (ids?.some(id => !IMAGE_ID.test(id) || !images.read(id))) throw new UserError('One of the images is gone. Remove it and add it again.')
    return ids
  }
  const routes = {
    'GET /api/state': () => board.view(),
    'GET /api/usage': () => planUsage(),
    'POST /api/projects': async (_, b) => board.addProject({ ...b, ...await inspectFolder(b.folder, b.baseBranch) }),
    'PATCH /api/projects/:id': async (id, b) => {
      const p = board.project(id)
      if (p.git && b.baseBranch?.trim()) await checkBranch(p.folder, b.baseBranch.trim())
      return board.editProject(id, b)
    },
    'DELETE /api/projects/:id': id => board.removeProject(id),
    'POST /api/tickets': (_, b) => ({ id: board.addTicket({ ...b, images: imageIds(b.images) }).id }),
    'PATCH /api/tickets/:id': (id, b) => board.editTicket(id, { ...b, images: imageIds(b.images) }),
    'POST /api/tickets/:id/rename': (id, b) => board.rename(id, b.title),
    'POST /api/tickets/:id/approve': id => board.approve(id),
    'DELETE /api/tickets/:id': async id => {
      const project = board.project(board.ticket(id).projectId)
      await removeWorktree(project, board.removeTicket(id))
    },
    'POST /api/tickets/:id/aside': id => board.setAside(id),
    'POST /api/tickets/:id/back': (id, b) => board.bringBack(id, b.before),
    'POST /api/tickets/:id/order': (id, b) => board.reorder(id, b.before),
    'POST /api/tickets/:id/feedback': (id, b) => board.feedback(id, { text: b.text, images: imageIds(b.images) }, (text, images) => runner.send(id, text, images)),
    'POST /api/tickets/:id/ask': (id, b) => board.ask(id, { text: b.text, images: imageIds(b.images) }, (text, images) => runner.send(id, text + ASK, images)),
    'POST /api/tickets/:id/answer': (id, b) => runner.answer(id, b),
    'POST /api/tickets/:id/confirm': (id, b) => { const t = board.confirm(id, { text: b.text, images: imageIds(b.images) }); if (t) checkWrapUp(t) },
    'POST /api/tickets/:id/try': id => tryOut(board.ticket(id)),
    'POST /api/tickets/:id/stop': id => { board.stop(id); runner.stop(id) },
    'POST /api/tickets/:id/retry': id => board.retry(id),
    'POST /api/tickets/:id/open': async id => {
      const t = board.openedInApp(id)
      try { await openInApp(t.sessionId, t.worktree ?? board.project(t.projectId).folder, `#${t.id} ${t.title}`) } catch (e) {
        t.inApp = false
        throw new UserError('Could not open the Claude app: ' + e.message.split('\n')[0])
      }
    },
    'GET /api/tickets/:id/chat': async id => {
      const { transcript, history = [], sent } = board.ticket(id)
      const chat = transcript && fs.existsSync(transcript) ? await readChat(transcript) : { total: 0, items: [], model: null }
      return { model: chat.model, total: chat.total + history.length, items: [...history, ...chat.items], sent: sent.filter(m => !chat.items.some(i => i.id === m.id)) }
    },
    'GET /api/tickets/:id/step': async (id, { call }) => {
      const { transcript } = board.ticket(id)
      const step = call && transcript && fs.existsSync(transcript) && await readStep(transcript, call)
      if (!step) throw new UserError('This step is no longer in the session\'s records.')
      return step
    },
    'POST /api/link': (_, b) => { if (!openLink(String(b.url))) throw new UserError('Only web pages can be opened.') },
    'POST /api/images': (_, b) => ({ id: images.add(Buffer.from(String(b.data), 'base64')) }),
    'POST /api/settings': (_, b) => {
      if ('limit' in b) board.setLimit(b.limit)
      if ('paused' in b) board.setPaused(b.paused)
    },
  }

  const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' }
  const PUBLIC = path.join(ROOT, 'public')
  function serveFile(url, res) {
    const f = path.join(PUBLIC, path.normalize(url.pathname === '/' ? 'index.html' : url.pathname))
    if (!f.startsWith(PUBLIC + path.sep) || !fs.existsSync(f)) { res.writeHead(404); return res.end('Not found') }
    res.writeHead(200, { 'content-type': (TYPES[path.extname(f)] ?? 'application/octet-stream') + '; charset=utf-8', 'cache-control': 'no-cache',
      'set-cookie': `${COOKIE}=${key}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` })
    fs.createReadStream(f).pipe(res)
  }

  // Tickets make Claude act on this computer, so no other website may reach this server through the browser.
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`])
  const allowed = req => hosts.has(req.headers.host) && (!req.headers.origin || hosts.has(req.headers.origin.replace(/^http:\/\//, '')))

  // Sessions can reach this server too, with a shell command. The page's own key keeps them from doing so by accident;
  // it cannot stop a program that is set on it, since everything here runs as the same Windows user.
  const keyFile = path.join(dataDir, 'page-key')
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, crypto.randomBytes(24).toString('hex'))
  const key = fs.readFileSync(keyFile, 'utf8')
  const COOKIE = `clanban_${port}`
  const fromPage = req => (req.headers.cookie ?? '').split('; ').includes(`${COOKIE}=${key}`)

  async function stepPicture(id, params) {
    const { transcript } = board.ticket(id), call = params.get('call')
    return call && transcript ? readPicture(transcript, call, Number(params.get('n'))) : null
  }

  const server = http.createServer(async (req, res) => {
    if (!allowed(req)) { res.writeHead(403); return res.end() }
    const url = new URL(req.url, `http://127.0.0.1:${port}`)
    if (url.pathname.startsWith('/api/') && !fromPage(req)) {
      res.writeHead(403, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: 'Only the board\'s own page can use this. If this is the page, reload it.' }))
    }
    const image = req.method === 'GET' && url.pathname.match(/^\/api\/(?:images\/([\w.]+)|tickets\/(\d+)\/picture)$/)
    if (image) {
      const found = image[1] ? images.read(image[1]) : await stepPicture(Number(image[2]), url.searchParams).catch(() => null)
      if (!found) { res.writeHead(404); return res.end() }
      res.writeHead(200, { 'content-type': found.type, 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=31536000, immutable' })
      return res.end(found.bytes)
    }
    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.write(`data: ${JSON.stringify(board.view())}\n\n`)
      pages.add(res)
      return res.on('close', () => pages.delete(res))
    }
    const [, kind, id, action] = url.pathname.match(/^\/api\/(\w+)\/([\w-]+)(?:\/(\w+))?$/) ?? []
    const name = `${req.method} ` + (kind ? `/api/${kind}/:id${action ? '/' + action : ''}` : url.pathname)
    const route = Object.hasOwn(routes, name) && routes[name]
    if (!route) return req.method === 'GET' ? serveFile(url, res) : (res.writeHead(404), res.end())
    const reply = (status, out) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(out ?? {})) }
    try {
      let body = ''
      for await (const chunk of req.setEncoding('utf8')) body += chunk
      const out = await route(id, body ? JSON.parse(body) : Object.fromEntries(url.searchParams))
      if (req.method !== 'GET') changed()
      reply(200, out)
    } catch (e) {
      if (e instanceof UserError) return reply(400, { error: e.message })
      console.error(e)
      reply(500, { error: 'Something went wrong in the board: ' + e.message })
    }
  })
  // Pick up where the board left off, but only once the address is ours: until then another board may be using this data.
  server.once('listening', () => {
    images.sweep(board.usedImages())
    const following = setInterval(followApp, 5000)
    server.on('close', () => clearInterval(following))
    for (const t of board.unverified()) checkWrapUp(t)
    changed()
    countOldRounds()
  })
  async function close() {
    closing = true
    server.close()
    server.closeAllConnections()
    await runner.stopAll()
  }
  return { server, board, followApp, changed, close }
}
