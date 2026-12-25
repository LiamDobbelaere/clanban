// What Claude can do to the board from inside a ticket's session. Everything else on the board is the user's.
import path from 'node:path'
import { z } from 'zod'
import { tool } from '@anthropic-ai/claude-agent-sdk'
import { UserError } from './board.mjs'
import { imageMark } from './prompts.mjs'

export const BOARD_TOOLS = ['rename_ticket', 'attach_image', 'add_ticket'].map(n => 'mcp__board__' + n)

export function boardTools({ board, images, ticketId, cwd, changed }) {
  const safely = fn => async args => {
    try {
      const text = fn(args)
      changed()
      return { content: [{ type: 'text', text }] }
    } catch (e) {
      if (!(e instanceof UserError)) throw e
      return { isError: true, content: [{ type: 'text', text: e.message }] }
    }
  }
  return [
    tool('rename_ticket', 'Changes the title of this ticket on the kanban board. Use it when the title no longer says what the ticket is about, or when the user asks.',
      { title: z.string().describe('Short and specific, without markup') },
      safely(({ title }) => { board.rename(ticketId, title); return 'Renamed.' })),
    tool('attach_image', 'Shows an image from disk to the user in this ticket\'s chat, for example a screenshot of the result. The board keeps its own copy.',
      { path: z.string().describe('A PNG, JPEG, GIF or WebP file'), caption: z.string().optional().describe('One line on what it shows') },
      safely(({ path: file }) => {
        const id = images.addFile(path.resolve(cwd, file))
        board.keepImages(ticketId, [id])
        return `The user can see it now. ${imageMark(id)}`
      })),
    tool('add_ticket', 'Adds a new ticket to this project\'s board, for work that does not belong in this ticket. A new session with no knowledge of this conversation picks it up. It waits for the user\'s OK, unless start is true.',
      {
        title: z.string(),
        description: z.string().describe('Everything a new session needs to know: what to do, where, and how to tell it is good'),
        start: z.boolean().optional().describe('True only if the user asked in this conversation for the new ticket to be started'),
      },
      safely(({ title, description, start }) => {
        const t = board.addFromSession(ticketId, { title, description, start })
        return `Added as ticket #${t.id}. ` + (t.proposed ? 'It waits for the user\'s OK on the board.' : 'It starts as soon as there is room.')
      })),
  ]
}
