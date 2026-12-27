# Clanban

A kanban board where every ticket is a Claude Code session. You write tickets and review the work; the board starts, pauses and continues the sessions. Claude only runs while a ticket is being worked on, so an idle board uses no tokens.

## Install

You need Windows, [Node.js](https://nodejs.org) 20 or newer, [git](https://git-scm.com), Chrome or Edge, and [Claude Code](https://code.claude.com/docs/en/overview), signed in on this computer. Tickets use your own Claude plan.

```
git clone https://github.com/LiamDobbelaere/clanban.git
```

Then double-click `Clanban.cmd` in that folder. The first time, it installs what it needs (about 375 MB, mostly Claude Code itself) and makes a `Clanban` shortcut beside it.

From then on, start it with the shortcut, which you can copy to your desktop or pin to the taskbar. If something does not start, `Clanban.cmd` shows the messages. If you move the folder, run `powershell -ExecutionPolicy Bypass -File src/shortcut.ps1` in it to make the shortcut again.

## Use it

1. Start Clanban. Its window is the whole program: closing it stops the board and any session that is working, and it warns you first if Claude is busy. Interrupted tickets can be continued after the next start. To use a normal browser tab instead, run `npm start` and open http://127.0.0.1:4747; the board then runs until you close that console.
2. Add a project, which is one folder.
3. Add tickets.

| Column | Meaning |
|---|---|
| New | Picked up from the top, as soon as a slot is free |
| Active | A session is working, or waits for a slot or for you to resume work |
| Needs review | Your turn: answer a question, send feedback, or confirm it |
| Confirmed | You are happy with it. Claude commits, merges and pushes. The board checks this with git, and moves the ticket back to Needs review if something is missing |
| Done | Finished and pushed. Feedback still works here, and makes the ticket Active again |

**Set aside**, in every ticket that is not working, is for what you do not want to do, at least not now. The chat, the images and the work are kept, but nothing happens with the ticket. These tickets have a column of their own, which is hidden until you press "Set aside" at the top of the board. **Bring back** returns a ticket to the column it came from; a new one goes to the end of the line.

New tickets are picked up from the top, and you can drag them into another order. In Active and Confirmed, the ticket that changed last is on top.

A result you have not given feedback on yet says **First draft**. After that, the card shows its **rounds**: how often you sent feedback after Claude had finished. Questions do not count, nor does what you add while Claude is working. Needs review and Done put the tickets with the most rounds first, and then the ones that changed last. A menu at the top of the column switches to only the latest.

Open a ticket to read its chat, send feedback, rename it, and answer Claude's questions and permission requests. A session that waits for your answer does not take up a slot. Paste, drop or choose images in a ticket or in feedback, and Claude sees them too. The button beside the ✕, or a double-click on the top bar, switches between the middle of the window and full screen.

**Steps** in the chat fold out to show what Claude thought and did in between its messages. Click a step to see the command and its result; a red one failed. Pictures Claude looked at are shown small at the right; click one to see it large. The thinking is a summary Claude Code provides, and asking for it does not make Claude think more.

**What Claude can do on the board:** rename its own ticket, show you images in the chat, and add tickets for work that does not belong in its own. Added tickets say "Needs your OK" and wait until you approve them, unless you asked Claude to start them. A ticket that was started that way can only suggest further ones. Claude cannot confirm tickets, pause, or change settings. These tools work while the board runs the session, not when you continue it in the Claude app.

**Chrome:** tickets can browse in your own Chrome, in tabs of their own, while it is open and has the Claude extension. They try a web search first. You are signed in there, so they are told not to send, post, buy or change anything.

**While Claude works** you can send more feedback. It shows in the chat right away, and Claude reads it after the step it is on. If you stop the session before that, the message is kept: **Continue where it stopped** sends it again.

**Ask**, next to "Send feedback", is for a question only: Claude answers right away, also while work is paused or other tickets are being worked on, changes nothing in the project, and the ticket stays where it is. "Send feedback" has Claude do something about it. If you type something and then press **Send and confirm**, Claude reads that first and ties the ticket up in the same go.

A ticket that says **Background work** is waiting for something Claude started, such as a long test. Claude goes on by itself when that is done, and the ticket keeps its slot. After 30 minutes the board stops waiting.

**Pause work** asks sessions to stop after the step they are on (the ticket shows whether Claude has read that yet), and **Resume work** lets them continue. **Stop**, on a ticket, interrupts one session at once.

**Open in Claude** opens a ticket's session in the Claude app. You can continue there; the board follows along within a few seconds. Sessions do not show up in the app before you do this. Work on a ticket in one place at a time: do not type in the app while the board runs that same session.

**How much of your Claude plan is used** is at the top of the page: the 5-hour limit and the weekly one, with when they reset. The numbers cover all your use of Claude, not only the board. They refresh every three minutes while the page is on screen, and looking them up uses no tokens.

## Project settings

**Model** and **Effort** apply to all tickets of the project, from their next turn on. Left at the default, a ticket follows your own Claude Code settings; the effort you set there can be for one model only. An open ticket shows, at the top, the model and effort Claude's latest reply really ran on; its chat says so where that changed.

Under "Project settings", then "More settings":

- **Branch:** tickets start from it and merge into it. It is the branch checked out in the project folder, unless you name another.
- **Tickets at the same time:** a limit for this project, next to the board's own.
- **Instructions for Claude:** given with every ticket, such as how to build and test.
- **Templates for new tickets:** each becomes a button in the New ticket window that fills in its text. Start one with a line like `# Bug fix`; the first `[part in brackets]` is selected, so you can type over it or leave it.
- **Button to try a result** and **what that button runs:** adds a button to every ticket that starts its version, for example "Open it". The command gets the ticket's folder in `CLANBAN_FOLDER`, its number in `CLANBAN_TICKET`, its title in `CLANBAN_TITLE` and the project's branch in `CLANBAN_BASE`. The last line it prints is shown on the board.

Uncommitted changes in the project folder can stop a confirmed ticket from being merged there, so keep that folder clean.

## Your data

Tickets, pictures and settings are in the `data` folder, which is not in git. Back it up if you want to keep them. Sessions themselves are kept by Claude Code, in your user folder.

## When something is off

- **"Could not start"** or **"Hit a problem"**: open the ticket to see why, then try again or continue.
- **"Interrupted"**: the board was closed while the session worked. Press "Continue where it stopped".
- **Usage limit reached**: the board pauses itself and says when the limit resets. Press "Resume work" after that.

## How it works

- `src/board.mjs` holds all the rules, without I/O. `src/app.mjs` is the web server around it; its state is in `data/board.json`.
- `src/runner.mjs` runs one Claude Code process per working ticket through the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview), and ends it with the turn. Later feedback resumes the same session.
- Each ticket gets its own git worktree and branch in `.claude/worktrees` inside the project, made from the local main branch. That folder is excluded through `.git/info/exclude`, and ignored files listed in `.worktreeinclude` (such as `.env`) are copied along. Without git, tickets share the folder and take turns.
- Removing a ticket removes its worktree only when nothing would be lost.
- `src/window.mjs` opens the board's own window in Chrome or Edge, with a separate browser profile in `data/window`, so the board can tell when it is closed.
- `src/tools.mjs` holds the board tools that sessions get. Images are kept in `data/images`, and removed some time after their ticket is.
- The server only listens on this computer, and refuses requests from other websites and from anything but its own page. That last part prevents accidents; it is not a lock, since sessions run as the same Windows user.

Run the tests with `npm test`. `CLANBAN_PORT` and `CLANBAN_DATA` change the port and the data folder.

## License

[MIT](LICENSE)
