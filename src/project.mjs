// Everything the board does with a project's folder and git.
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { UserError } from './board.mjs'

const run = promisify(execFile)
const git = async (cwd, ...args) => (await run('git', ['-C', cwd, ...args], { windowsHide: true, timeout: 60_000, maxBuffer: 1 << 26 })).stdout.trim()
const tryGit = (...a) => git(...a).catch(() => null)

export async function inspectFolder(folder, baseBranch) {
  folder = folder?.trim().replace(/^"|"$/g, '')
  if (!folder || !path.isAbsolute(folder)) throw new UserError('Enter the full path of the project folder.')
  folder = path.resolve(folder)
  if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new UserError('That folder does not exist.')
  const top = await tryGit(folder, 'rev-parse', '--show-toplevel')
  if (!top) return { folder, git: false }
  if (path.resolve(top).toLowerCase() !== folder.toLowerCase()) throw new UserError(`That folder is inside a git repository. Use its top folder: ${path.resolve(top)}`)
  if (!(await tryGit(folder, 'rev-parse', 'HEAD'))) throw new UserError('That repository has no commits yet. Make a first commit, so tickets have something to branch from.')
  baseBranch = baseBranch?.trim() || await tryGit(folder, 'symbolic-ref', '--short', 'HEAD')
  if (!baseBranch) throw new UserError('No branch is checked out in that folder. Check one out, or enter the branch to use.')
  await checkBranch(folder, baseBranch)
  return { folder, git: true, baseBranch, remote: !!(await tryGit(folder, 'remote', 'get-url', 'origin')) }
}

export async function checkBranch(folder, branch) {
  if (!(await tryGit(folder, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`))) throw new UserError(`There is no local branch called ${branch} in that folder.`)
}

// Each ticket works in its own copy of the repository, so parallel tickets do not get in each other's way.
export async function ensureWorktree(project, ticket) {
  if (ticket.worktree) {
    if (fs.existsSync(ticket.worktree)) {
      // A ticket that comes back after it was merged starts from what is there now. Git refuses this if there is newer work here.
      if (!(await git(ticket.worktree, 'status', '--porcelain'))) await tryGit(ticket.worktree, 'merge', '--ff-only', project.baseBranch)
      return ticket.worktree
    }
    throw new Error(`This ticket's worktree is gone: ${ticket.worktree}`)
  }
  const { folder, baseBranch } = project
  const exclude = path.resolve(folder, await git(folder, 'rev-parse', '--git-path', 'info/exclude'))
  const listed = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : ''
  if (!listed.split(/\r?\n/).includes('.claude/worktrees/')) {
    fs.mkdirSync(path.dirname(exclude), { recursive: true })
    fs.writeFileSync(exclude, listed + (listed && !listed.endsWith('\n') ? '\n' : '') + '.claude/worktrees/\n')
  }
  const name = `ticket-${ticket.id}-${ticket.sessionId.slice(0, 6)}`
  // Next to the repository's other worktrees, also when the project's folder is one of those itself.
  const shared = path.resolve(folder, await git(folder, 'rev-parse', '--git-common-dir'))
  const root = path.basename(shared) === '.git' ? path.dirname(shared) : folder
  const dir = path.join(root, '.claude', 'worktrees', name)
  await git(folder, 'worktree', 'add', '-b', `clanban/${name}`, dir, baseBranch)
  await copyIncluded(folder, dir)
  return dir
}

// Like Claude Code itself: ignored files that .worktreeinclude lists, such as .env, are copied along.
async function copyIncluded(folder, dir) {
  if (!fs.existsSync(path.join(folder, '.worktreeinclude'))) return
  const list = async (...args) => (await git(folder, 'ls-files', '-z', '--others', '--ignored', ...args)).split('\0').filter(Boolean)
  const ignored = new Set(await list('--exclude-standard'))
  for (const file of await list('--exclude-from=.worktreeinclude')) {
    if (!ignored.has(file) || file.startsWith('.claude/worktrees/')) continue
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.copyFileSync(path.join(folder, file), path.join(dir, file))
  }
}

// Git itself refuses both steps when there is work in the worktree or branch that would be lost.
export async function removeWorktree(project, ticket) {
  if (!ticket.worktree || !fs.existsSync(ticket.worktree)) return
  const branch = await tryGit(ticket.worktree, 'symbolic-ref', '--short', 'HEAD')
  if ((await tryGit(project.folder, 'worktree', 'remove', ticket.worktree)) !== null && branch) await tryGit(project.folder, 'branch', '-d', branch)
}

// For work that was committed before the board had it: there is nothing left to do but push. Returns what went wrong, or null.
export async function pushBase({ folder, baseBranch, remote }) {
  if (!remote) return null
  const isIn = () => tryGit(folder, 'merge-base', '--is-ancestor', baseBranch, `origin/${baseBranch}`)
  if ((await isIn()) !== null) return null
  try { await git(folder, 'push', 'origin', `refs/heads/${baseBranch}:refs/heads/${baseBranch}`) } catch (e) { return `${baseBranch} could not be pushed: ${(e.stderr || e.message).trim().split('\n').at(-1)}` }
  return (await isIn()) !== null ? null : `${baseBranch} is not on the remote yet.`
}

// Is a ticket's work really tied up? Returns what is missing, or null.
export async function wrapUpProblem(project, ticket) {
  const cwd = ticket.worktree
  if (!cwd || !fs.existsSync(cwd)) return null // the worktree is gone, so there is nothing left to tie up
  try {
    if (await git(cwd, 'status', '--porcelain')) return 'There are still uncommitted changes in the worktree.'
    const isIn = branch => tryGit(cwd, 'merge-base', '--is-ancestor', 'HEAD', branch).then(r => r !== null)
    const { baseBranch: base, remote } = project
    if (project.wrapUp === 'merge') {
      if (remote) return (await isIn(`origin/${base}`)) ? null : `The work is not in ${base} on the remote yet.`
      return (await isIn(base)) ? null : `The work is not merged into ${base} yet.`
    }
    if (!remote || (await isIn(`origin/${base}`))) return null
    const branch = await git(cwd, 'symbolic-ref', '--short', 'HEAD')
    return (await isIn(`origin/${branch}`)) ? null : `The branch ${branch} is not pushed yet.`
  } catch (e) {
    return 'Could not check the work with git: ' + (e.stderr || e.message).trim().split('\n')[0]
  }
}
