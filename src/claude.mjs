// What the board asks of Claude Code besides running tickets.
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { query, renameSession } from '@anthropic-ai/claude-agent-sdk'
import { ROOT } from './app.mjs'

const run = promisify(execFile)
const exe = path.join(ROOT, 'node_modules', '@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`, process.platform === 'win32' ? 'claude.exe' : 'claude')

// Opens a session in the Claude app. Claude Code only does this from a console, so it gets a hidden one of its own.
export async function openInApp(sessionId, cwd, title) {
  if (process.platform !== 'win32') throw new Error('Opening sessions in the app only works on Windows for now.')
  await renameSession(sessionId, title, { dir: cwd }).catch(() => {}) // the ticket may have been renamed; an old title is no reason to stop
  const script = `$p = Start-Process -FilePath $env:CLANBAN_EXE -ArgumentList '--desktop','--resume',$env:CLANBAN_SESSION -WorkingDirectory $env:CLANBAN_CWD -WindowStyle Hidden -PassThru
if (-not $p.WaitForExit(20000)) { $p.Kill(); exit 1 }
exit $p.ExitCode`
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, env: { ...process.env, CLANBAN_EXE: exe, CLANBAN_SESSION: sessionId, CLANBAN_CWD: cwd },
  })
}

// What is used of the Claude plan's 5-hour and weekly limits, or null if the account has no such limits.
// This starts Claude Code for a few seconds but sends it no message, so it uses no tokens.
export async function readUsage() {
  const session = query({ prompt: silence(), options: { cwd: ROOT, persistSession: false, settingSources: [], tools: [], strictMcpConfig: true } })
  let timer
  try {
    // The SDK calls this method experimental: an update may rename it. The board then only loses these numbers.
    const { rate_limits_available, rate_limits: limits } = await Promise.race([
      session.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
      new Promise((_, fail) => { timer = setTimeout(() => fail(new Error('Claude Code did not answer in time.')), 30_000) }),
    ])
    if (!rate_limits_available) return null
    const windows = [['5 hours', limits?.five_hour], ['Week', limits?.seven_day]].filter(([, w]) => w?.utilization != null)
    if (!windows.length) throw new Error('The usage is not known right now.')
    return windows.map(([name, w]) => ({ name, used: w.utilization, resetsAt: w.resets_at && Date.parse(w.resets_at) }))
  } finally {
    clearTimeout(timer)
    session.close()
  }
}
async function* silence() { await new Promise(() => {}) }

// Which sessions are open right now: session id -> busy, waiting or idle.
export async function sessionStatuses() {
  const { stdout } = await run(exe, ['agents', '--json'], { windowsHide: true, timeout: 10_000 })
  return new Map(JSON.parse(stdout).map(s => [s.sessionId, s.status]))
}
