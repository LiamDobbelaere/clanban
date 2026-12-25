// The whole board with a real git repository, but with a stand-in for Claude.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { openLink } from '../src/window.mjs'
import { WAITS } from '../src/runner.mjs'
import { execFileSync } from 'node:child_process'
import { createApp } from '../src/app.mjs'

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'clanban-')))
const repo = path.join(tmp, 'repo')
const port = 4800 + Math.floor(Math.random() * 900)
const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

const statuses = new Map()
const opened = []
const calls = [] // every query() the board made
let readUsage = async () => null
let script // async (text, tools) => reply; what the stand-in does for each message it receives

function query({ prompt, options }) {
  const abort = new AbortController()
  const call = { options, texts: [] }
  calls.push(call)
  async function* messages() {
    yield { type: 'system', subtype: 'init' }
    await options.hooks.UserPromptSubmit[0].hooks[0]({ transcript_path: path.join(tmp, 'none.jsonl') })
    for await (const m of prompt) {
      const content = m.message.content.filter(c => c.type === 'text').map(c => c.text).join('\n')
      call.texts.push(content)
      call.images = m.message.content.filter(c => c.type === 'image')
      const tools = {
        cwd: options.cwd,
        board: async (name, args) => (await options.mcpServers.board.tools.find(t => t.name === name).handler(args)),
        ask: (tool, input, id = 'ask1') => options.canUseTool(tool, input, { signal: abort.signal, toolUseID: id }),
        used: async () => (await options.hooks.PostToolUse[0].hooks[0]({})).hookSpecificOutput?.additionalContext,
        stopped: new Promise(r => abort.signal.addEventListener('abort', r)),
      }
      const text = await script(content, tools)
      yield { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: text ?? 'ok' }] } }
      yield { type: 'result', subtype: 'success', is_error: false, result: text }
    }
  }
  return Object.assign(messages(), { interrupt: async () => abort.abort(), close: () => abort.abort() })
}

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
let app, project, cookie
async function api(method, url, body) {
  const res = await fetch(`http://127.0.0.1:${port}/api${url}`, { method, headers: { cookie }, body: body && JSON.stringify(body) })
  return { status: res.status, ...(await res.json()) }
}
const get = async id => (await api('GET', '/state')).tickets.find(t => t.id === id)
async function until(id, check) {
  for (let i = 0; i < 200; i++) {
    const t = await get(id)
    if (check(t)) return t
    await new Promise(r => setTimeout(r, 25))
  }
  assert.fail('Timed out. Ticket: ' + JSON.stringify(await get(id)))
}
const add = async description => (await api('POST', '/tickets', { projectId: project.id, description })).id

before(async () => {
  fs.mkdirSync(repo)
  git(repo, 'init', '-q', '-b', 'main')
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n')
  fs.writeFileSync(path.join(repo, '.worktreeinclude'), '.env\n')
  fs.writeFileSync(path.join(repo, '.env'), 'KEY=1\n')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'first')
  app = createApp({ port, dataDir: path.join(tmp, 'data'), query, createSdkMcpServer: o => o, openInApp: async id => opened.push(id), sessionStatuses: async () => statuses, readUsage: () => readUsage() })
  await new Promise(r => app.server.listen(port, '127.0.0.1', r))
  cookie = (await fetch(`http://127.0.0.1:${port}/`)).headers.get('set-cookie').split(';')[0]
  project = await api('POST', '/projects', { name: 'Demo', folder: repo })
})
after(async () => {
  app.server.closeAllConnections()
  await new Promise(r => app.server.close(r))
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('plan usage is looked up once for all pages, and a failed look keeps the last numbers', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  let looks = 0
  const windows = [{ name: '5 hours', used: 18, resetsAt: 1 }]
  const look = () => api('GET', '/usage')
  readUsage = async () => { throw new Error('no') }
  assert.deepEqual(await look(), { status: 200, at: null, windows: null })
  readUsage = async () => { looks++; await new Promise(r => setTimeout(r, 50)); return windows }
  const [a, b] = await Promise.all([look(), look()])
  assert.deepEqual(a.windows, windows); assert.deepEqual(b, a)
  await look()
  assert.equal(looks, 1)
  t.mock.timers.tick(61_000)
  readUsage = async () => { looks++; throw new Error('no') }
  assert.deepEqual(await look(), a)
  assert.equal(looks, 2)
})

test('a ticket works in its own worktree, takes feedback, and is tied up when done', async () => {
  script = async (text, { cwd }) => {
    if (text.includes('confirmed it')) {
      git(cwd, 'add', '.'); git(cwd, 'commit', '-qm', 'ticket')
      git(repo, 'merge', '-q', '--ff-only', git(cwd, 'symbolic-ref', '--short', 'HEAD'))
    } else fs.writeFileSync(path.join(cwd, 'a.txt'), text)
    return 'did: ' + text
  }
  const id = await add('write a file')
  let t = await until(id, t => t.status === 'review')
  assert.equal(t.lastReply, 'did: write a file')
  const { options } = calls.at(-1)
  assert.ok(options.sessionId); assert.equal(options.permissionMode, 'auto')
  assert.equal(fs.readFileSync(path.join(options.cwd, '.env'), 'utf8'), 'KEY=1\n')
  assert.equal(git(repo, 'status', '--porcelain'), '', 'the main checkout stays clean')

  await api('POST', `/tickets/${id}/ask`, { text: 'why?' })
  await until(id, t => t.badge === 'Ready to review')
  assert.match(calls.at(-1).texts[0], /^why\?\n\n\(The user pressed Ask/)
  const edit = (file, answering) => { app.board.ticket(id).answering = answering; return calls.at(-1).options.hooks.PreToolUse[0].hooks[0]({ tool_input: { file_path: file } }) }
  assert.ok((await edit(path.join(options.cwd, 'a.txt'), true)).hookSpecificOutput)
  assert.deepEqual(await edit(path.join(tmp, 'note.md'), true), {})
  assert.deepEqual(await edit(path.join(options.cwd, 'a.txt'), false), {})

  await api('POST', `/tickets/${id}/feedback`, { text: 'better' })
  await until(id, t => t.lastReply === 'did: better' && t.status === 'review')
  assert.equal(calls.at(-1).options.resume, options.sessionId)

  await api('POST', `/tickets/${id}/confirm`)
  await until(id, t => t.badge === 'Done')
  assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'better')

  await api('DELETE', `/tickets/${id}`)
  assert.ok(!fs.existsSync(options.cwd), 'a tied-up worktree is removed with its ticket')
})

test('a wrap-up that did not happen comes back for review, and its work is kept', async () => {
  script = async (_, { cwd }) => { fs.writeFileSync(path.join(cwd, 'b.txt'), 'b') }
  const id = await add('leave it')
  await until(id, t => t.status === 'review')
  const { cwd } = calls.at(-1).options
  await api('POST', `/tickets/${id}/confirm`)
  const t = await until(id, t => t.flag === 'wrapup')
  assert.match(t.error, /uncommitted/)
  await api('DELETE', `/tickets/${id}`)
  assert.ok(fs.existsSync(path.join(cwd, 'b.txt')))
})

test('questions and permissions are answered on the board', async () => {
  const got = []
  script = async (_, { ask }) => {
    got.push(await ask('AskUserQuestion', { questions: [{ question: 'Color?', options: [] }] }, 'q'))
    got.push(await ask('Bash', { command: 'rm x' }, 'p'))
    got.push(await ask('Bash', { command: 'rm y' }, 'r'))
  }
  const id = await add('ask me')
  let t = await until(id, t => t.asks[0]?.id === 'q')
  assert.equal(t.status, 'review'); assert.equal(t.badge, 'Needs your answer')
  await api('POST', `/tickets/${id}/answer`, { ask: 'q', answers: { 'Color?': 'Red' } })
  t = await until(id, t => t.asks[0]?.id === 'p')
  assert.equal(t.asks[0].detail, 'rm x')
  await api('POST', `/tickets/${id}/answer`, { ask: 'p', allow: true })
  await until(id, t => t.asks[0]?.id === 'r')
  await api('POST', `/tickets/${id}/answer`, { ask: 'r', allow: false, message: 'keep it' })
  await until(id, t => t.flag === 'finished')
  assert.deepEqual(got[0].updatedInput.answers, { 'Color?': 'Red' })
  assert.equal(got[1].behavior, 'allow')
  assert.match(got[2].message, /keep it/)
  assert.equal((await api('POST', `/tickets/${id}/answer`, { ask: 'r', allow: true })).status, 400)
})

test('feedback reaches a session while it works', async () => {
  let release
  script = text => text === 'long job' ? new Promise(r => (release = () => r('first'))) : 'heard ' + text
  const id = await add('long job')
  await until(id, t => t.running && release)
  await api('POST', `/tickets/${id}/feedback`, { text: 'one more thing' })
  release()
  await until(id, t => t.status === 'review' && t.lastReply === 'heard one more thing')
  assert.deepEqual(calls.at(-1).texts, ['long job', 'one more thing'])
})

test('pause is passed on at the next step, and resuming continues the session', async () => {
  let step
  script = (text, { used }) => text.includes('resumed work') ? 'finished' : new Promise(r => (step = async () => { const c = await used(); if (c) r('halfway'); return c }))
  const id = await add('pausable')
  await until(id, () => step)
  assert.equal(await step(), undefined)
  await api('POST', '/settings', { paused: true })
  assert.match(await step(), /pressed Pause/)
  await until(id, t => t.badge === 'Paused')
  await api('POST', '/settings', { paused: false })
  await until(id, t => t.status === 'review' && t.lastReply === 'finished')
})

test('stop interrupts the session', async () => {
  script = (_, { stopped }) => stopped
  const id = await add('endless')
  await until(id, t => t.running && t.hasSession)
  await api('POST', `/tickets/${id}/stop`)
  await until(id, t => t.flag === 'stopped' && !t.running)
})

test('a crash keeps the reason, and can be continued', async () => {
  script = async text => { if (!text.includes('resumed')) throw new Error('it broke'); return 'fine now' }
  const id = await add('crash')
  const t = await until(id, t => t.flag === 'error')
  assert.equal(t.error, 'it broke')
  await api('POST', `/tickets/${id}/retry`)
  await until(id, t => t.lastReply === 'fine now' && t.status === 'review')
})

test('a session opened in the app is followed', async () => {
  script = async () => 'ok'
  const id = await add('open me')
  await until(id, t => t.status === 'review')
  await api('POST', `/tickets/${id}/open`)
  const { sessionId } = calls.at(-1).options
  assert.equal(opened.at(-1), sessionId)
  statuses.set(sessionId, 'busy')
  await app.followApp()
  assert.equal((await get(id)).badge, 'Working in the app')
  assert.equal((await api('POST', `/tickets/${id}/feedback`, { text: 'x' })).status, 400)
  statuses.delete(sessionId)
  await app.followApp()
  assert.equal((await get(id)).status, 'review')
})

test('other websites cannot reach the board', async () => {
  const status = headers => new Promise(r => http.get({ port, host: '127.0.0.1', path: '/api/state', headers }, res => { res.resume(); r(res.statusCode) }))
  assert.equal(await status({ cookie }), 200)
  assert.equal(await status({ cookie, origin: 'https://evil.example' }), 403)
  assert.equal(await status({ cookie, host: 'evil.example' }), 403)
  assert.equal(await status({}), 403, 'nor does a plain request from a program')
})

test('a session can rename its ticket, show an image and add tickets', async () => {
  const results = []
  script = async (text, { cwd, board }) => {
    if (text !== 'use the board') return 'ok'
    fs.writeFileSync(path.join(cwd, 'shot.png'), Buffer.from(PNG, 'base64'))
    fs.writeFileSync(path.join(cwd, 'fake.png'), 'not an image')
    results.push(await board('rename_ticket', { title: 'Better name' }))
    results.push(await board('attach_image', { path: 'shot.png', caption: 'The result' }))
    results.push(await board('attach_image', { path: 'fake.png' }))
    results.push(await board('add_ticket', { title: 'Follow-up', description: 'later' }))
  }
  const id = await add('use the board')
  const t = await until(id, t => t.status === 'review')
  assert.equal(t.title, 'Better name')
  assert.ok(calls.at(-1).options.allowedTools.includes('mcp__board__attach_image'))
  assert.ok('chrome' in calls.at(-1).options.extraArgs)
  const image = results[1].content[0].text.match(/\[Image (.+?)\]/)[1]
  const res = await fetch(`http://127.0.0.1:${port}/api/images/${image}`, { headers: { cookie } })
  assert.equal(res.headers.get('content-type'), 'image/png')
  assert.equal(Buffer.from(await res.arrayBuffer()).toString('base64'), PNG)
  assert.equal(results[2].isError, true)
  const added = (await api('GET', '/state')).tickets.find(t => t.title === 'Follow-up')
  assert.equal(added.proposed, true); assert.equal(added.from, id)
  await api('POST', `/tickets/${added.id}/approve`)
  await until(added.id, t => t.status === 'review')
})

test('images from the user reach Claude', async () => {
  script = async () => 'ok'
  const { id: image } = await api('POST', '/images', { data: PNG })
  const { id } = await api('POST', '/tickets', { projectId: project.id, description: 'look', images: [image] })
  await until(id, t => t.status === 'review')
  assert.equal(calls.at(-1).images[0].source.data, PNG)
  assert.equal((await api('POST', '/images', { data: 'bm9wZQ==' })).status, 400)
  assert.equal((await api('POST', `/tickets/${id}/feedback`, { images: ['../../board.json'] })).status, 400)
})

test('work from before the board is pushed when confirmed, and can be tried', async () => {
  script = async () => 'ok'
  const remote = path.join(tmp, 'origin.git'), other = path.join(tmp, 'other')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote])
  fs.cpSync(path.join(repo, '.git'), path.join(other, '.git'), { recursive: true })
  git(other, 'worktree', 'prune'); git(other, 'checkout', '-q', '-f', '-b', 'develop'); git(other, 'remote', 'add', 'origin', remote)
  const tryCommand = `node -e "console.log(process.env.CLANBAN_TITLE + ' in ' + process.cwd()); process.exit(process.env.CLANBAN_TITLE === 'Bad' ? 1 : 0)"`
  const p = await api('POST', '/projects', { name: 'Other', folder: other, tryCommand, instructions: 'Always test.', templates: ' # Bug fix\nFix a bug. ' })
  assert.equal((await api('GET', '/state')).projects.find(x => x.id === p.id).templates, '# Bug fix\nFix a bug.')
  assert.equal(p.baseBranch, 'develop', 'the branch that is checked out')
  assert.equal((await api('PATCH', `/projects/${p.id}`, { ...p, baseBranch: 'nope' })).status, 400)
  const t = app.board.importTicket({ projectId: p.id, title: 'Page', description: 'A page', history: [{ who: 'claude', text: 'made it' }] })
  assert.equal((await api('GET', `/tickets/${t.id}/chat`)).items[0].text, 'made it')
  assert.equal((await api('POST', `/tickets/${t.id}/try`)).message, 'Page in ' + other)
  const marks = path.join(tmp, 'marks')
  await api('PATCH', `/projects/${p.id}`, { ...p, tryCommand: `node -e "require('fs').appendFileSync(process.argv[1], 'x'); setTimeout(() => {}, 300)" "${marks}"` })
  await Promise.all([api('POST', `/tickets/${t.id}/try`), api('POST', `/tickets/${t.id}/try`)])
  assert.equal(fs.readFileSync(marks, 'utf8'), 'x', 'pressing twice starts it once')
  await api('PATCH', `/projects/${p.id}`, { ...p, tryCommand })
  await api('POST', `/tickets/${t.id}/rename`, { title: 'Bad' })
  assert.equal((await api('POST', `/tickets/${t.id}/try`)).status, 400)
  await api('POST', `/tickets/${t.id}/confirm`)
  await until(t.id, t => t.status === 'done')
  assert.equal(git(remote, 'rev-parse', 'develop'), git(other, 'rev-parse', 'develop'))
  await api('POST', `/tickets/${t.id}/feedback`, { text: 'one thing' })
  await until(t.id, t => t.status === 'review')
  const { append } = calls.at(-1).options.systemPrompt
  assert.match(append, /Always test/); assert.match(append, /made it/)
  assert.deepEqual(calls.at(-1).texts, ['one thing'])
})

test('a second start on the same data waits for the address before it touches anything', async () => {
  const dataDir = path.join(tmp, 'second'), file = path.join(dataDir, 'board.json')
  fs.mkdirSync(dataDir)
  const folder = path.join(tmp, 'second-project'); fs.mkdirSync(folder)
  const saved = JSON.stringify({ projects: [{ id: 'p', name: 'P', folder, git: false }], nextId: 3, tickets: [
    { id: 1, projectId: 'p', title: 'Busy', description: 'x', status: 'active', running: true, asks: [], changedAt: 1 },
    { id: 2, projectId: 'p', title: 'Next', description: 'y', status: 'new', running: false, asks: [], changedAt: 1 }] })
  fs.writeFileSync(file, saved)
  const before = calls.length
  const second = createApp({ port, dataDir, query, createSdkMcpServer: o => o, sessionStatuses: async () => new Map(), readUsage: async () => null, openLink })
  const e = await new Promise(r => { second.server.on('error', r); second.server.listen(port, '127.0.0.1') })
  assert.equal(e.code, 'EADDRINUSE')
  await new Promise(r => setTimeout(r, 100))
  assert.equal(fs.readFileSync(file, 'utf8'), saved)
  assert.equal(calls.length, before)
})

test('closing the board stops its sessions, and leaves them marked as working for the next start', async () => {
  const dataDir = path.join(tmp, 'closing'), folder = path.join(tmp, 'closing-project')
  fs.mkdirSync(folder)
  let stopped = false
  script = async (_, tools) => { await tools.stopped; stopped = true }
  const other = createApp({ port: 0, dataDir, query, createSdkMcpServer: o => o, sessionStatuses: async () => new Map(), readUsage: async () => null, openLink })
  await new Promise(r => other.server.listen(0, '127.0.0.1', r))
  const p = other.board.addProject({ folder, name: 'Closing', git: false })
  const before = calls.length
  other.board.addTicket({ projectId: p.id, description: 'long work' })
  other.board.addTicket({ projectId: p.id, description: 'long work too' })
  other.changed()
  for (let i = 0; i < 100 && calls.length < before + 1; i++) await new Promise(r => setTimeout(r, 20))
  await new Promise(r => setTimeout(r, 50))
  await other.close()
  assert.equal(stopped, true)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'board.json'), 'utf8')).tickets.map(t => t.running), [true, false])
  assert.equal(calls.length, before + 1) // the one that was waiting does not start on the way out
  script = async () => 'ok'
})

test('only web pages open in the browser', () => {
  for (const bad of ['file:///C:/Windows/notepad.exe', 'C:\\Windows\\notepad.exe', 'javascript:alert(1)', 'ms-settings:', 'https://', '']) assert.equal(openLink(bad), false)
})

test('the effort chosen for a project is used from the next turn on', async () => {
  const folder = path.join(tmp, 'effort'); fs.mkdirSync(folder)
  script = async () => 'ok'
  const p = await api('POST', '/projects', { name: 'Effort', folder })
  assert.equal(p.effort, null)
  const { id } = await api('POST', '/tickets', { projectId: p.id, description: 'first' })
  await until(id, t => t.status === 'review')
  assert.ok(!('effort' in calls.at(-1).options))
  assert.equal((await api('PATCH', `/projects/${p.id}`, { ...p, effort: 'xhigh' })).effort, 'xhigh')
  await api('POST', `/tickets/${id}/feedback`, { text: 'more' })
  await until(id, t => t.status === 'review' && !t.running && calls.at(-1).options.effort)
  assert.equal(calls.at(-1).options.effort, 'xhigh')
  assert.equal((await api('PATCH', `/projects/${p.id}`, { ...p, effort: 'huge' })).effort, null)
})

test('a picture from a step is served to the page only', async () => {
  const file = path.join(tmp, 'pictures.jsonl')
  fs.writeFileSync(file, [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'look', name: 'Read', input: { file_path: 'x.png' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'look', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }] }] } },
  ].map(l => JSON.stringify(l)).join('\n'))
  const t = app.board.importTicket({ projectId: project.id, title: 'Pictures', description: 'look at these', history: [] })
  t.transcript = file
  const at = (query, headers = { cookie }, id = t.id) => fetch(`http://127.0.0.1:${port}/api/tickets/${id}/picture?${query}`, { headers })
  const res = await at('call=look&n=0')
  assert.equal(res.headers.get('content-type'), 'image/png')
  assert.equal(Buffer.from(await res.arrayBuffer()).toString('base64'), PNG)
  for (const query of ['call=look&n=1', 'call=other&n=0', 'n=0']) assert.equal((await at(query)).status, 404)
  assert.equal((await at('call=look&n=0', { cookie }, 99999)).status, 404)
  assert.equal((await at('call=look&n=0', {})).status, 403)
})

test('a session stays connected while its background work runs, and ends after that', async () => {
  const folder = path.join(tmp, 'background'); fs.mkdirSync(folder)
  const signal = () => { let go; const p = new Promise(r => (go = r)); return Object.assign(p, { go }) }
  const start = name => {
    const s = { workOver: signal(), closed: false, killed: signal() }
    s.app = createApp({ port: 0, dataDir: path.join(tmp, name), createSdkMcpServer: o => o, sessionStatuses: async () => new Map(), readUsage: async () => null, openLink,
      query: ({ prompt, options }) => {
        const input = prompt[Symbol.asyncIterator](), sys = (subtype, more) => ({ type: 'system', subtype, ...more })
        const says = text => ({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text }] } })
        const result = { type: 'result', subtype: 'success', is_error: false, queued_turn_count: 0 }
        async function* messages() {
          yield sys('init'); await input.next()
          input.next().then(() => { s.closed = true })
          yield sys('background_tasks_changed', { tasks: [{ task_id: 'a' }, { task_id: 'b', ambient: true }] })
          yield says('waiting'); yield result
          if (await Promise.race([s.workOver, s.killed]) === 'killed') return
          yield sys('background_tasks_changed', { tasks: [] })
          if (name !== 'bg-silent') {
            yield sys('session_state_changed', { state: 'running' })
            await new Promise(r => setTimeout(r, 120)) // longer than WAITS.wake below
            s.closedEarly = s.closed
            await options.mcpServers.board.tools.find(t => t.name === 'rename_ticket').handler({ title: 'Reached the board' })
            yield says('finished'); yield result
          }
          while (!s.closed) await new Promise(r => setTimeout(r, 5))
        }
        return Object.assign(messages(), { interrupt: async () => {}, close: () => s.killed.go('killed') })
      } })
    const p = s.app.board.addProject({ folder, name: 'Background', git: false })
    s.t = s.app.board.addTicket({ projectId: p.id, description: 'test in the background' })
    s.app.changed()
    return s
  }
  const until = async check => { for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 10)); assert.ok(check()) }
  const badge = s => s.app.board.view().tickets[0].badge
  const kept = { ...WAITS }
  WAITS.wake = 60
  try {
    const goesOn = start('bg-on')
    await until(() => badge(goesOn) === 'Background work')
    assert.equal(goesOn.closed, false)
    goesOn.workOver.go()
    await until(() => goesOn.t.status === 'review')
    assert.equal(goesOn.closedEarly, false); assert.equal(goesOn.t.title, 'Reached the board'); assert.equal(goesOn.t.lastReply, 'finished'); assert.equal(goesOn.t.waiting, false)

    const silent = start('bg-silent') // the work ends, but Claude has nothing to add
    await until(() => badge(silent) === 'Background work')
    silent.workOver.go()
    await until(() => silent.t.status === 'review')
    assert.equal(silent.t.error, null)

    WAITS.background = 60
    const endless = start('bg-endless')
    await until(() => endless.t.status === 'review')
    assert.equal(endless.t.error, null); assert.equal(endless.t.lastReply, 'waiting')
  } finally { Object.assign(WAITS, kept) }
})
