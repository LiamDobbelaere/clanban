// Clanban's own window: Chrome or Edge without tabs and address bar, with a profile of its own.
// That profile makes it a separate program, so the board can tell when it is closed.
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

const sleep = ms => new Promise(r => setTimeout(r, ms))

export function findBrowser(env = process.env) {
  const places = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean)
  return ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe'].flatMap(exe => places.map(p => path.join(p, exe))).find(f => fs.existsSync(f))
}

// Shows the window and waits until the user has closed it. If the browser crashes, the window comes back.
export async function showWindow(url, profile, browser = findBrowser()) {
  for (;;) {
    const at = Date.now()
    const code = await new Promise((done, fail) => spawn(browser, [`--app=${url}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-background-mode', '--hide-crash-restore-bubble'], { stdio: 'ignore' })
      .on('error', fail).on('exit', done))
    while (inUse(path.join(profile, 'lockfile'))) await sleep(1000) // the window was passed on to a browser that was still open
    if (!code || Date.now() - at < 10_000) return
  }
}
// The browser keeps this file locked for as long as it runs.
function inUse(lock) {
  try { fs.closeSync(fs.openSync(lock, 'r+')); return false } catch (e) { return e.code !== 'ENOENT' }
}

// Is it our own board that already uses this address?
export const isBoard = url => fetch(url, { signal: AbortSignal.timeout(3000) }).then(r => r.text()).then(t => t.includes('<title>Clanban</title>'), () => false)

// A web page, in the browser the user normally uses.
export function openLink(link) {
  if (!/^https?:\/\//i.test(link) || !URL.canParse(link)) return false
  spawn('rundll32', ['url.dll,FileProtocolHandler', new URL(link).href], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref()
  return true
}

// The board has no console to read when it is started from its shortcut.
export const say = text => new Promise(done => spawn('powershell', ['-NoProfile', '-Command', '(New-Object -ComObject WScript.Shell).Popup($env:CLANBAN_SAYS, 0, "Clanban", 48)'],
  { windowsHide: true, stdio: 'ignore', env: { ...process.env, CLANBAN_SAYS: text } }).on('error', done).on('exit', done))
