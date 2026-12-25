import path from 'node:path'
import { createSdkMcpServer, query } from '@anthropic-ai/claude-agent-sdk'
import { createApp, ROOT } from './app.mjs'
import { openInApp, readUsage, sessionStatuses } from './claude.mjs'
import { findBrowser, isBoard, openLink, say, showWindow } from './window.mjs'

// Started from inside a Claude session, the board would pass that session's own settings on to every ticket.
if (process.env.CLAUDECODE) for (const key of Object.keys(process.env)) if (/^CLAUDE(CODE$|_CODE_|_AGENT_)/.test(key)) delete process.env[key]

const port = Number(process.env.CLANBAN_PORT) || 4747
const url = `http://127.0.0.1:${port}`
const dataDir = process.env.CLANBAN_DATA || path.join(ROOT, 'data')
const own = process.argv.includes('--window') // in a window of its own: opening it starts the board, closing it stops the board
const show = () => showWindow(url, path.join(dataDir, 'window'))
const giveUp = async text => { console.error(text); if (own) await say(text); process.exit(1) }

if (own && !findBrowser()) await giveUp('Clanban needs Chrome or Edge for its window. You can also run "npm start" and open the address it prints.')
const { server, close } = createApp({ port, dataDir, query, createSdkMcpServer, openInApp, sessionStatuses, readUsage, openLink })
server.on('error', async e => {
  if (e.code !== 'EADDRINUSE') return giveUp(e.message)
  if (!await isBoard(url)) return giveUp(`Port ${port} is in use by another program. Set CLANBAN_PORT to use a different one.`)
  if (!own) return giveUp(`The board is already running: ${url}`)
  await show() // started twice: one more window on the same board
  process.exit()
})
server.listen(port, '127.0.0.1', async () => {
  console.log(`Clanban is running at ${url}\n${own ? 'Closing its window stops the board and any session that is working.' : 'Keep this window open. Closing it stops the board and any session that is working.'}`)
  if (!own) return
  await show().catch(e => giveUp('The window could not be opened: ' + e.message))
  await close()
  process.exit()
})
