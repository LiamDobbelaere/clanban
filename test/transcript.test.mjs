import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { countRounds, readChat, readPicture, readStep } from '../src/transcript.mjs'
import { ASK, BOARD, messageFor } from '../src/prompts.mjs'

test('a transcript becomes a readable chat', async () => {
  const user = (content, more) => ({ type: 'user', message: { content }, ...more })
  const claude = (...content) => ({ type: 'assistant', message: { content } })
  const lines = [
    { type: 'mode', mode: 'auto' },
    user('<system-reminder>x</system-reminder>\nDo it\n\nwell'),
    claude({ type: 'thinking', thinking: '' }, { type: 'text', text: 'On it.' }, { type: 'tool_use', name: 'Bash', input: { command: 'ls', description: 'List files' } }),
    user([{ type: 'tool_result', content: 'a.txt' }]),
    claude({ type: 'tool_use', name: 'mcp__ccd_turn__wrap_up', input: {} }),
    user('Kanban board: the user resumed work.'),
    user('not for people', { isMeta: true }),
    user('[Request interrupted by user for tool use]'),
    user('typed in the app'),
    user([{ type: 'text', text: 'like this' }, { type: 'text', text: '[Image 0123456789abcdef.png]' }, { type: 'image', source: {} }]),
    claude({ type: 'tool_use', id: 't1', name: 'mcp__board__attach_image', input: { path: 'a.png', caption: 'Done' } }, { type: 'tool_use', id: 't2', name: 'mcp__board__rename_ticket', input: { title: 'X' } }),
    user([{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'The user can see it now. [Image fedcba9876543210.jpg]' }] }]),
    user([{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'no' }]),
    user('inside a subagent', { isSidechain: true }),
  ]
  const file = path.join(os.tmpdir(), `clanban-${process.pid}.jsonl`)
  fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n{"type":"assistant","mess')
  try {
    const { items } = await readChat(file)
    assert.deepEqual(items.map(i => [i.who, i.text]), [
      ['user', 'Do it\n\nwell'], ['claude', 'On it.'], ['tool', 'List files'], ['board', 'the user resumed work.'], ['note', 'Interrupted'], ['user', 'typed in the app'],
      ['user', 'like this'], ['claude', 'Done'],
    ])
    assert.deepEqual(items.slice(-2).map(i => i.images), [['0123456789abcdef.png'], ['fedcba9876543210.jpg']])
  } finally { fs.unlinkSync(file) }
})

test('the chat says which model Claude ran on, and where that changed', async () => {
  const claude = (model, effort, more) => JSON.stringify({ type: 'assistant', effort, message: { model, content: [{ type: 'text', text: 'Hi' }] }, ...more })
  const file = path.join(os.tmpdir(), `clanban-model-${process.pid}.jsonl`)
  const read = async (...lines) => { fs.writeFileSync(file, lines.join('\n')); return readChat(file) }
  try {
    assert.equal((await read()).model, null)
    const { model, items } = await read(claude('claude-opus-5-6', 'high'), claude('claude-opus-5-6', 'high'), claude('claude-sonnet-5-6', 'low', { isSidechain: true }),
      claude('claude-haiku-5-5', 'xhigh'), claude('<synthetic>'))
    assert.equal(model, 'Haiku 5.5, extra high effort')
    assert.deepEqual(items.map(i => i.text), ['Hi', 'Hi', 'From here on: Haiku 5.5, extra high effort', 'Hi', 'Hi'])
    for (const [id, name] of [['claude-opus-4-20250514', 'Opus 4'], ['claude-haiku-5-5-20261001', 'Haiku 5.5'], ['claude-opus-5-6[1m]', 'Opus 5.6'], ['other/model', 'other/model']]) assert.equal((await read(claude(id))).model, name)
  } finally { fs.unlinkSync(file) }
})

test('thinking is kept, and a step can be read in full', async () => {
  const line = (type, ...content) => JSON.stringify({ type, cwd: 'D:\\t', message: { content } })
  const file = path.join(os.tmpdir(), `clanban-steps-${process.pid}.jsonl`)
  fs.writeFileSync(file, [
    line('assistant', { type: 'thinking', thinking: 'Look first.' }, { type: 'thinking', thinking: '' }),
    line('assistant', { type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'ls\nls b', description: 'List' } }, { type: 'tool_use', id: 'b', name: 'Read', input: { file_path: 'D:\\t\\x.png' } }, { type: 'tool_use', id: 'c', name: 'Bash', input: { command: 'sleep' } }),
    line('user', { type: 'tool_result', tool_use_id: 'a', is_error: true, content: '<tool_use_error>\x1b[31mno b\x1b[0m</tool_use_error>' }),
    line('user', { type: 'tool_result', tool_use_id: 'b', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA' } }] }),
  ].join('\n'))
  try {
    const { items } = await readChat(file)
    assert.deepEqual(items.map(i => [i.who, i.text, i.done, i.failed]), [['thinking', 'Look first.', undefined, undefined], ['tool', 'List', true, true], ['tool', 'x.png', true, false], ['tool', 'sleep', false, false]])
    assert.deepEqual(await readStep(file, 'a'), { input: 'ls\nls b', result: 'no b' })
    assert.deepEqual(items.map(i => i.pictures), [undefined, 0, 1, 0])
    assert.deepEqual(await readPicture(file, 'b', 0), { type: 'image/png', bytes: Buffer.from('AA', 'base64') })
    for (const [id, n] of [['b', 1], ['b', NaN], ['a', 0], ['c', 0], ['z', 0]]) assert.equal(await readPicture(file, id, n), null)
    assert.equal((await readStep(file, 'c')).result, null)
    assert.equal(await readStep(file, 'z'), null)
  } finally { fs.unlinkSync(file) }
})

test('rounds of older tickets are counted from what was said', async () => {
  const user = text => ({ type: 'user', message: { content: text } })
  const claude = (text, stop_reason) => ({ type: 'assistant', message: { stop_reason, content: [{ type: 'text', text }] } })
  const step = { type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'ls' } }] } }
  const file = path.join(os.tmpdir(), `clanban-rounds-${process.pid}.jsonl`)
  fs.writeFileSync(file, [
    user('make it'), claude('On it.', 'tool_use'), step, user('also this'), claude('Done.', 'end_turn'),
    user('why?' + ASK), claude('Because.', 'end_turn'),
    user('change it'), user('and that'), claude('Done.', 'end_turn'),
    user(BOARD + 'the user resumed work.'), claude('Already done.', 'end_turn'),
  ].map(l => JSON.stringify(l)).join('\n'))
  try {
    const { items } = await readChat(file)
    assert.equal(countRounds(null, items), 1)
    const before = [{ who: 'user', text: 'make it' }, { who: 'claude', text: 'Done.' }, { who: 'user', text: 'again' }, { who: 'claude', text: 'Done.' }, { who: 'note', text: 'moved' }]
    assert.equal(countRounds(before, []), 1)
    assert.equal(countRounds(before, items), 3)
  } finally { fs.unlinkSync(file) }
})

test('what the user sent while Claude worked is in the chat, and other queued things are not', async () => {
  const queued = (commandMode, prompt, source_uuid) => ({ type: 'attachment', timestamp: 'T', attachment: { type: 'queued_command', commandMode, prompt, source_uuid }, rendered: [{ content: 'The user sent a new message' }] })
  const file = path.join(os.tmpdir(), `clanban-queued-${process.pid}.jsonl`)
  fs.writeFileSync(file, [
    { type: 'user', uuid: 'a', message: { content: 'make it' } },
    queued('prompt', [{ type: 'text', text: 'also this' }, { type: 'text', text: '[Image 0123456789abcdef.png]' }, { type: 'image', source: {} }], 'b'),
    queued('task-notification', '<task-notification>done</task-notification>', 'c'), queued('prompt', 'why?' + ASK, 'd'),
  ].map(l => JSON.stringify(l)).join('\n'))
  try {
    const { items } = await readChat(file)
    assert.deepEqual(items.map(i => [i.id, i.text, i.images, !!i.asked]), [['a', 'make it', [], false], ['b', 'also this', ['0123456789abcdef.png'], false], ['d', 'why?', [], true]])
  } finally { fs.unlinkSync(file) }
})

test('what the user wrote with Confirm is theirs in the chat, and is not a round', async () => {
  const file = path.join(os.tmpdir(), `clanban-confirm-${process.pid}.jsonl`)
  const p = { git: true, wrapUp: 'merge', baseBranch: 'main', folder: 'D:/x' }, content = job => messageFor({ kind: 'wrapup', ...job }, {}, p)
  const user = (id, text) => ({ type: 'user', uuid: id, message: { content: text } })
  fs.writeFileSync(file, [
    { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Shall I?' }] } },
    user('a', content({ text: 'No, it is fine' })), user('b', content({ images: ['x'] }) + '\n[Image 0123456789abcdef.png]'), user('c', content({})),
  ].map(l => JSON.stringify(l)).join('\n'))
  try {
    const { items } = await readChat(file)
    assert.deepEqual(items.map(i => [i.who, i.text.slice(0, 14), i.images ?? []]), [['claude', 'Shall I?', []], ['user', 'No, it is fine', []], ['board', 'the user revie', []],
      ['user', '', ['0123456789abcdef.png']], ['board', 'the user revie', []], ['board', 'the user revie', []]])
    assert.equal(countRounds([], items), 0)
  } finally { fs.unlinkSync(file) }
})
