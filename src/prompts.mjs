// What the board tells the sessions. Messages the board wrote itself start with BOARD, so the chat can tell them apart.
export const BOARD = 'Kanban board: '
// Follows what the user wrote when they confirmed a ticket, if anything.
export const CONFIRMED = BOARD + 'the user reviewed this ticket and confirmed it'

// Follows a question. The chat leaves it out.
export const ASK = '\n\n(The user pressed Ask on the kanban board, so only answer this. Do not change the project or go on with other work. If something should change, say what, and leave it at that.)'

// Marks where an image belongs in the chat. The board finds it back in the transcript; Claude sees it as a label.
export const imageMark = id => `[Image ${id}]`
export const IMAGE_MARK = /\s*\[Image ([0-9a-f]{16}\.\w+)\]/g

export const rules = (p, t) =>
  `This session is one ticket on the user's local kanban board (Clanban). Work on this ticket only. ` +
  `When it is ready, end your turn with a short summary; the user then reviews it on the board and sends feedback or accepts it. ` +
  `Messages, or the parts of them, that start with "${BOARD.trim()}" are sent by the board when the user presses a button there. ` +
  `The board tools let you rename this ticket, show the user images in its chat, and add tickets for work that does not belong in this one. ` +
  `Show a screenshot when the result is something to look at. Moving tickets, pausing and other settings are the user's, so never change the board in another way. ` +
  `You can browse in the user's own Chrome with the claude-in-chrome tools, for example to find pictures. Try a web search or a plain download first, because browsing uses more of the user's plan. ` +
  `Work in tabs you open yourself and close all of them afterwards. The user is signed in there, so do not send, post, buy or change anything on websites. If Chrome is not available, go on without it and mention that. ` +
  (p.git
    ? `You are in the ticket's own git worktree and branch, made from \`${p.baseBranch}\`. Do not commit, merge or push until the board says the user confirmed the ticket.`
    : `This folder is not a git repository, so there is nothing to commit.`) +
  (p.instructions ? `\n\n# The user's instructions for this project\n\n${p.instructions}` : '') +
  (t.history ? `\n\n# What came before\n\nThis ticket's work was made in an earlier session that you do not have. Its result is already in \`${p.baseBranch}\`. ` +
    `The ticket: ${t.title}. ${t.description}\n\nWhat was said about it then:\n\n` + t.history.map(said).join('\n\n') : '')

const said = h => `<${h.who}${h.at ? ` at="${h.at}"` : ''}>\n${[h.text, ...(h.images ?? []).map(id => `(picture: ${h.folder ?? 'data/images'}/${id})`)].filter(Boolean).join('\n')}\n</${h.who}>`

export function messageFor(job, t, p) {
  if (job.kind === 'feedback') return job.text
  if (job.kind === 'ask') return job.text + ASK
  // A title taken from the description's first line would only repeat it.
  if (job.kind === 'start') return (t.description.replace(/[*`#]/g, '').trim().startsWith(t.title.replace(/…$/, '')) ? '' : t.title + '\n\n') + t.description
  if (job.kind === 'resume') return BOARD + (t.wrapping
    ? 'the user resumed work. Continue tying up this ticket.'
    : 'the user resumed work. Continue where you left off. If the ticket was already finished, just say so.')
  const says = job.text || job.images?.length
  const start = (job.text ? job.text + '\n\n' : '') + CONFIRMED + (says ? ', and sent this message with it. If it asks for a change, make that first. Then' : '. Please') +
    ' tie it up, following the project\'s instructions where it has any'
  if (!p.git) return start + '. There is nothing to commit, and no other review follows.'
  const steps = ['Commit all of this ticket\'s work on your branch, with a clear message.']
  if (p.wrapUp === 'merge') steps.push(`If \`${p.baseBranch}\` has moved on, merge it into your branch and resolve any conflicts.`)
  steps.push('Run the project\'s tests, if it has any.')
  if (p.wrapUp === 'merge') steps.push(`Fast-forward \`${p.baseBranch}\` to your branch${p.remote ? ' and push it to origin' : ''}. The main checkout is \`${p.folder}\`.`)
  else steps.push(p.remote ? 'Push your branch to origin. Do not merge it.' : 'Leave the branch as it is. Do not merge it.')
  return start + ':\n' +
    steps.map((s, i) => `${i + 1}. ${s}`).join('\n') +
    '\n\nNever force-push, and never discard changes that are not yours. If something blocks you, stop and say what. ' +
    'If the result differs from what the user reviewed, for example after a conflict, say so.'
}
