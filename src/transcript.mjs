// Reads a session's transcript file into a simple chat log.
import fs from 'node:fs/promises'
import { ASK, BOARD, CONFIRMED, IMAGE_MARK } from './prompts.mjs'

const HIDDEN_TOOLS = /^(mcp__ccd_turn__|ToolSearch$|TodoWrite$|Task(Create|Update|List|Get)$)/
// What the user sees when Claude uses a board tool, once that worked.
const BOARD_TOOLS = {
  mcp__board__attach_image: (input, result) => ({ who: 'claude', text: input.caption ?? '', images: imagesIn(result) }),
  mcp__board__rename_ticket: input => ({ who: 'note', text: `Renamed this ticket to "${input.title}"` }),
  mcp__board__add_ticket: input => ({ who: 'note', text: `Added a ticket: ${input.title}` }),
}
const imagesIn = text => [...text.matchAll(IMAGE_MARK)].map(m => m[1])
const textOf = content => typeof content === 'string' ? content : (content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n')
const strip = s => s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()

// The pictures a step gave Claude to look at.
const picturesOf = result => Array.isArray(result?.content) ? result.content.filter(b => b.type === 'image' && /^image\/(png|jpeg|gif|webp)$/.test(b.source?.media_type)) : []

// "claude-haiku-5-5" becomes "Haiku 5.5". A name of another shape is shown as it is.
const EFFORT = { xhigh: 'extra high' }
function modelName(id, effort) {
  const [, name, major, minor] = id.match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?![^-[])/) ?? []
  const model = name ? name[0].toUpperCase() + name.slice(1) + ' ' + major + (minor ? '.' + minor : '') : id
  return typeof effort === 'string' ? `${model}, ${EFFORT[effort] ?? effort} effort` : model
}

// `results: false` leaves out what steps came back with. That is most of a transcript, so reading all of it is much faster.
export async function readChat(file, { limit = 400, results = true } = {}) {
  const lines = (await fs.readFile(file, 'utf8')).split('\n')
  const items = []
  const boardCalls = new Map()
  const steps = new Map()
  let model = null // what Claude's latest reply ran on, as the session wrote it down
  for (const line of lines) {
    if (!['"type":"user"', '"type":"assistant"', '"queued_command"'].some(s => line.includes(s))) continue
    if (!results && line.includes('"tool_use_id"')) continue
    let j
    try { j = JSON.parse(line) } catch { continue } // the last line may still be being written
    // What the user sent while Claude was working is not kept as a normal message.
    if (j.attachment?.type === 'queued_command' && j.attachment.commandMode === 'prompt') j = { ...j, type: 'user', uuid: j.attachment.source_uuid, message: { content: j.attachment.prompt } }
    if (j.isSidechain || j.isMeta || j.isCompactSummary || (j.type !== 'user' && j.type !== 'assistant')) continue
    const content = j.message?.content
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content ?? []
    if (j.type === 'user') {
      for (const b of blocks) {
        const step = b.type === 'tool_result' && steps.get(b.tool_use_id)
        if (step) Object.assign(step, { done: true, failed: !!b.is_error, pictures: picturesOf(b).length })
        const call = b.type === 'tool_result' && !b.is_error && boardCalls.get(b.tool_use_id)
        if (call) items.push({ ...BOARD_TOOLS[call.name](call.input, textOf(b.content)), at: j.timestamp })
      }
      const all = strip(textOf(blocks))
      const images = imagesIn(all), text = all.replace(IMAGE_MARK, '').trim()
      if ((!text && !images.length) || text.startsWith('<')) continue
      if (text.startsWith('[Request interrupted')) items.push({ who: 'note', text: 'Interrupted', at: j.timestamp })
      else if (text.includes(CONFIRMED)) {
        const at = text.indexOf(CONFIRMED)
        if (at || images.length) items.push({ who: 'user', confirmed: true, id: j.uuid, text: text.slice(0, at).trim(), images, at: j.timestamp })
        items.push({ who: 'board', text: text.slice(at + BOARD.length), at: j.timestamp })
      } else if (text.startsWith(BOARD)) items.push({ who: 'board', text: text.slice(BOARD.length), at: j.timestamp })
      else if (text.includes(ASK.trim())) items.push({ who: 'user', asked: true, id: j.uuid, text: text.replace(ASK.trim(), '').trim(), images, at: j.timestamp })
      else items.push({ who: 'user', id: j.uuid, text, images, at: j.timestamp })
    } else {
      const now = j.message.model && j.message.model !== '<synthetic>' ? modelName(j.message.model, j.effort) : model
      if (model && now !== model) items.push({ who: 'note', text: `From here on: ${now}`, at: j.timestamp })
      model = now
    }
    if (j.type === 'assistant') for (const b of blocks) {
      if (b.type === 'text' && b.text.trim()) items.push({ who: 'claude', text: b.text, at: j.timestamp, ...(j.message.stop_reason === 'end_turn' && { last: true }) })
      else if (b.type === 'tool_use' && BOARD_TOOLS[b.name]) boardCalls.set(b.id, b)
      else if (b.type === 'thinking' && b.thinking?.trim()) items.push({ who: 'thinking', text: b.thinking, at: j.timestamp })
      else if (b.type === 'tool_use' && !HIDDEN_TOOLS.test(b.name)) {
        const step = { who: 'tool', id: b.id, name: b.name.replace(/^mcp__(.+?)__/, '$1: '), text: toolDetail(b.input, j.cwd), done: false, failed: false, pictures: 0, at: j.timestamp }
        steps.set(b.id, step)
        items.push(step)
      }
    }
  }
  return { total: items.length, items: items.slice(-limit), model }
}

// How often the user sent feedback on a finished result. Questions do not count, nor does what they add while Claude works or when they confirm.
export function countRounds(history, items) {
  let rounds = 0, finished = false
  for (const i of [...(history ?? []).map(h => ({ ...h, last: h.who === 'claude' })), ...items]) {
    if (i.last) finished = true
    else if (i.who === 'tool') finished = false
    else if (i.who === 'user' && !i.asked && !i.confirmed) { if (finished) rounds++; finished = false }
  }
  return rounds
}

// One step in full: what Claude ran, and what came back once it is done. Null if the transcript does not have it.
export async function readStep(file, id) {
  const { call, result } = await findStep(file, id)
  if (!call) return null
  const said = result && strip(textOf(result.content)).replace(/<\/?tool_use_error>/g, '').replace(/\x1b\[[\d;]*m/g, '')
  return { input: describe(call.input ?? {}), result: result ? cut(said) : null }
}
// One of the pictures a step came back with.
export async function readPicture(file, id, n) {
  const source = picturesOf((await findStep(file, id)).result)[n]?.source
  return source ? { type: source.media_type, bytes: Buffer.from(source.data, 'base64') } : null
}
async function findStep(file, id) {
  let call, result
  for (const line of (await fs.readFile(file, 'utf8')).split('\n')) {
    if (!line.includes(id)) continue
    let j
    try { j = JSON.parse(line) } catch { continue }
    for (const b of Array.isArray(j.message?.content) ? j.message.content : []) {
      if (b.type === 'tool_use' && b.id === id) call = b
      else if (b.type === 'tool_result' && b.tool_use_id === id) result = b
    }
  }
  return { call, result }
}

// What the user needs to see before allowing a step, cut off visibly if it is very long.
export function describe(input) {
  const lines = (sign, text) => text.split('\n').map(l => sign + l).join('\n')
  const text = input.command ?? (input.file_path && input.content !== undefined ? `${input.file_path}\n\n${input.content}`
    : input.file_path && input.old_string !== undefined ? `${input.file_path}\n\n${lines('- ', input.old_string)}\n${lines('+ ', input.new_string ?? '')}`
    : input.url ?? (Object.keys(input).length === 1 && typeof Object.values(input)[0] === 'string' ? Object.values(input)[0] : JSON.stringify(input, null, 2)))
  return cut(text)
}

const cut = text => text.length > 20_000 ? text.slice(0, 20_000) + '\n\n(The rest is too long to show here.)' : text

function toolDetail(input = {}, cwd) {
  const v = input.description ?? input.file_path ?? input.command ?? input.pattern ?? input.query ?? input.url ?? input.prompt ?? ''
  const line = String(v).split('\n')[0]
  return (cwd && line.startsWith(cwd) ? line.slice(cwd.length).replace(/^[\\/]/, '') || '.' : line).slice(0, 200) // files in the ticket's own folder: only the part inside it
}
