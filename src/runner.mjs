// Runs one Claude Code process per working ticket, for as long as its turn lasts. Nothing runs in between.
import crypto from 'node:crypto'
import path from 'node:path'
import { ensureWorktree } from './project.mjs'
import { imageMark, messageFor, rules } from './prompts.mjs'
import { BOARD_TOOLS, boardTools } from './tools.mjs'
import { UserError } from './board.mjs'
import { describe } from './transcript.mjs'

// Claude can end its turn while a command still runs in the background, and goes on by itself when that finishes.
// Until then the session has to stay connected, or it cannot reach the board any more.
export const WAITS = {
  background: 30 * 60_000, // background work that never ends, such as a server, does not keep a ticket working forever
  wake: 30_000, // the work is over, but Claude does not go on
}

export class Runner {
  #runs = new Map() // ticket id -> { query, input, asks }
  // query and createSdkMcpServer: the Agent SDK's; changed: call after every change to the board; onWrapUp: a wrap-up turn ended
  constructor(parts) { Object.assign(this, parts) } // { board, images, query, createSdkMcpServer, changed, onWrapUp }

  async run({ ticket: t, project: p, job }) {
    const input = mailbox()
    const run = { input, asks: new Map(), query: null }
    this.#runs.set(t.id, run)
    let error, limit, result
    let idle = false, tasks = 0, timer, gaveUp = false
    const settle = () => {
      clearTimeout(timer)
      this.board.waiting(t.id, idle && tasks > 0)
      if (idle && tasks) timer = setTimeout(() => { gaveUp = true; run.query.close() }, WAITS.background)
      else if (idle) timer = setTimeout(() => input.close(), WAITS.wake)
    }
    try {
      const cwd = p.git ? await ensureWorktree(p, t) : p.folder
      if (p.git) this.board.progress(t.id, { worktree: cwd })
      if (!t.stopping) {
        const typed = ['start', 'feedback', 'ask'].includes(job.kind) || !!job.text
        input.push(this.#message(job.id, messageFor(job, t, p), job.kind === 'start' ? t.images : job.images, typed))
        run.query = this.query({ prompt: input, options: this.#options(t, p, cwd, run) })
        for await (const m of run.query) {
          if (m.user_message_uuids) this.board.read(t.id, m.user_message_uuids)
          if (idle && ((m.type === 'system' && (m.subtype === 'init' || m.state === 'running')) || (m.type === 'assistant' && !m.parent_tool_use_id))) { idle = false; settle(); this.changed() }
          if (m.type === 'system' && m.subtype === 'init') this.board.progress(t.id, { started: true })
          else if (m.type === 'system' && m.subtype === 'background_tasks_changed') {
            tasks = m.tasks.filter(x => !x.ambient).length
            if (!idle) continue
            settle()
          } else if (m.type === 'assistant' && !m.parent_tool_use_id) {
            const reply = m.message.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim()
            this.board.progress(t.id, { reply })
          } else if (m.type === 'rate_limit_event' && m.rate_limit_info.status === 'rejected') {
            const at = m.rate_limit_info.resetsAt
            limit = 'Your Claude usage limit is reached' + (at ? `. It resets around ${new Date(at * 1000).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}.` : '.')
          } else if (m.type === 'result') {
            result = m
            idle = !m.queued_turn_count && !input.size
            if (idle && !tasks) input.close()
            else settle()
          } else continue
          this.changed()
        }
        if (result?.is_error) error = result.errors?.join('\n') || result.result || 'The session stopped on an error.'
        else limit = undefined // it got through after all, for example on extra usage
      }
    } catch (e) {
      if (!gaveUp) error = e.message
    }
    clearTimeout(timer)
    this.#runs.delete(t.id)
    input.close()
    for (const settle of run.asks.values()) settle.cancel()
    if (this.board.ended(t.id, t.stopping ? {} : { error, limit })) this.onWrapUp(t)
    this.changed()
  }

  #options(t, p, cwd, run) {
    const seen = async e => { if (e.transcript_path) this.board.progress(t.id, { transcript: e.transcript_path }); return {} }
    return {
      cwd,
      ...(t.started ? { resume: t.sessionId } : { sessionId: t.sessionId, title: `#${t.id} ${t.title}` }),
      ...(p.model && { model: p.model }),
      ...(p.effort && { effort: p.effort }),
      permissionMode: p.permissionMode,
      env: { ...process.env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' }, // says when Claude goes on after background work
      extraArgs: { chrome: null }, // lets Claude browse in the user's own Chrome, when that is open
      settings: { showThinkingSummaries: true }, // Claude thinks just as much without it, but then the text is left out
      systemPrompt: { type: 'preset', preset: 'claude_code', append: rules(p, { ...t, history: t.history?.map(h => ({ ...h, folder: this.images.dir.replaceAll('\\', '/') })) }) },
      mcpServers: { board: this.createSdkMcpServer({ name: 'board', alwaysLoad: true, tools: boardTools({ board: this.board, images: this.images, ticketId: t.id, cwd, changed: this.changed }) }) },
      allowedTools: BOARD_TOOLS,
      canUseTool: (tool, toolInput, options) => this.#ask(t, run, tool, toolInput, options),
      hooks: {
        UserPromptSubmit: [{ hooks: [seen] }],
        // A question must not turn into work. Files outside the project, such as Claude's own notes, are fine.
        PreToolUse: [{ matcher: 'Edit|Write|NotebookEdit', hooks: [async ({ tool_input: i }) => {
          const inside = !path.relative(cwd, path.resolve(cwd, i?.file_path ?? i?.notebook_path ?? '')).match(/^\.\.|^\w:/)
          return t.answering && inside ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
            permissionDecisionReason: 'The user only asked a question. Answer it, and say what you would change instead of changing it.' } } : {}
        }] }],
        PostToolUse: [{ hooks: [async () => {
          const context = this.board.toolUsed(t.id)
          this.changed()
          return context ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: context } } : {}
        }] }],
      },
    }
  }

  // ---- questions and permissions, answered on the board
  #ask(t, run, tool, input, { signal, toolUseID: id, title, displayName, decisionReason }) {
    return new Promise(resolve => {
      const settle = answer => {
        if (!run.asks.delete(id)) return
        this.board.answered(t.id, id)
        resolve(answer)
        this.changed()
      }
      const cancel = () => settle({ behavior: 'deny', message: 'The session was stopped before the user answered.' })
      run.asks.set(id, { settle, cancel, input })
      this.board.asked(t.id, tool === 'AskUserQuestion'
        ? { id, kind: 'question', questions: input.questions }
        : { id, kind: 'permission', title: title ?? `Claude wants to use ${displayName ?? tool}`, about: input.description ?? null,
          detail: describe(input), reason: decisionReason ?? null })
      this.changed()
      signal.addEventListener('abort', cancel)
      if (signal.aborted) cancel()
    })
  }
  answer(id, { ask, allow, answers, message }) {
    const waiting = this.#runs.get(Number(id))?.asks.get(ask)
    if (!waiting) throw new UserError('That question is no longer open.')
    const { settle, input } = waiting
    if (answers) settle({ behavior: 'allow', updatedInput: { ...input, answers } })
    else if (allow) settle({ behavior: 'allow', updatedInput: input })
    else settle({ behavior: 'deny', message: message?.trim() ? 'The user said no, and wrote: ' + message.trim() : 'The user said no.' })
  }

  // Hands text to a working session, which reads it at its next step. Returns the message's id, or false if its turn is already ending.
  send(id, text, images) {
    const run = this.#runs.get(Number(id))
    const uuid = crypto.randomUUID()
    return !!run?.query && run.input.push(this.#message(uuid, text, images, true)) && uuid
  }
  // `typed`: the user wrote this text themself, as opposed to the board writing it for a button.
  #message(uuid, text, images = [], typed) {
    const content = text ? [{ type: 'text', text }] : []
    for (const id of images) {
      const image = this.images.read(id)
      if (image) content.push({ type: 'text', text: imageMark(id) }, { type: 'image', source: { type: 'base64', media_type: image.type, data: image.bytes.toString('base64') } })
    }
    return { type: 'user', uuid, message: { role: 'user', content }, parent_tool_use_id: null, ...(typed && { origin: { kind: 'human' } }) }
  }
  stop(id) {
    const run = this.#runs.get(Number(id))
    if (!run?.query) return
    // Messages Claude has not read yet would otherwise still run after this. The board keeps those.
    run.query.interrupt({ cancelQueued: true }).catch(() => {})
    setTimeout(() => { if (this.#runs.get(Number(id)) === run) run.query.close() }, 8000).unref()
  }
  // The board is closing: let Claude end the commands it is running, which would go on without it otherwise.
  async stopAll(ms = 8000) {
    for (const id of this.#runs.keys()) this.stop(id)
    for (const end = Date.now() + ms; this.#runs.size && Date.now() < end;) await new Promise(r => setTimeout(r, 100))
  }
}

// An input stream that stays open until it is closed, so more messages can follow while Claude works.
function mailbox() {
  const queue = []
  let closed = false
  let wake = () => {}
  return {
    get size() { return queue.length },
    push(m) { if (closed) return false; queue.push(m); wake(); return true },
    close() { closed = true; wake() },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (queue.length) yield queue.shift()
        if (closed) return
        await new Promise(r => (wake = r))
      }
    },
  }
}
