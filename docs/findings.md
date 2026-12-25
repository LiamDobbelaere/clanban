# Findings, December 2026

Why the board runs sessions itself, and what was seen while testing with real sessions.

## Sessions inside the Claude app
- The app only starts sessions from a turn the user began, so a board cannot create them by itself. An earlier version used one long-running orchestrator session (`/run-board`); it worked, but it used tokens all the time and was easy to forget.
- A sleeping app session can be woken from outside through a `Stop` hook with `asyncRewake`, within about a second and without idle tokens. A newly opened session cannot: it needs a first turn from inside the app.
- `claude --desktop --resume <id>` opens a session in the app. It needs a console, switches the app's view, and one session made in auto mode came up in manual mode.
- An app session is only listed in `claude agents --json` after its first turn there. That list is how the board follows sessions the user opened.

## The board running sessions (current design), tested with Sonnet 5.6
- Checked: start, a limit on parallel sessions, a question and a permission request, feedback, pause and resume (also halfway through a wrap-up), stop, two tickets merged and pushed one after the other, the board being killed while a session worked, and continuing after that.
- After a kill, no Claude process was left behind.
- Continuing in the app and then on the board again kept one shared conversation (tried once).
- Board tools, tried with two tickets: Claude renamed a ticket, showed its images, started one follow-up as asked and left the other for approval. It also described images sent with a ticket and with feedback.
- The plan's usage can be read without sending a message, so without tokens, by starting a query and calling the SDK's experimental usage method. It takes a few seconds. If an SDK update renames that method, the top of the page says "Usage not known right now" and the rest keeps working.
- Thinking comes back empty by default (Opus 5.6), apart from a short note now and then. With the setting `showThinkingSummaries` it is a readable summary, also in the transcript. In one small comparison the output tokens were about the same (368 with, 392 without).
- A message that arrives while Claude works is not a normal `user` line in the transcript. Claude Code writes it as an attachment of type `queued_command`, and only once Claude has read it. With a `uuid` on every message, `user_message_uuids` on what the session sends back says which ones were read. `interrupt()` still runs the unread ones afterwards, unless it gets `{ cancelQueued: true }`.
- Claude can end its turn while a command runs in the background, and goes on by itself when that finishes. If the input is closed at that first result, the session still goes on, but its board tools and permission questions can no longer reach the board. So the input stays open while `background_tasks_changed` lists work, and `session_state_changed` (switched on through `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`) says when Claude goes on.
- Chrome works for tickets by passing Claude Code's `--chrome` switch (`extraArgs`). Tried from a normal terminal: a ticket searched Google Images, downloaded two photos and showed them. Some sites refuse the download itself.

## A larger project, tried on a copy with a throwaway remote (Opus 5.6)
- Two tickets got feedback, were confirmed together, and were merged and pushed one after the other. The second one hit a conflict in a generated file and solved it by generating everything again.
- A done ticket went back to Active on feedback.
- Moving a ticket's folder to the newest branch leaves its ignored build output old. If the build depends on that, say in the project's instructions to build everything at the start of each round.

## Not tested
- A real usage limit, and sessions of many hours.
- The "Edit files freely" permission mode, and a project that pushes branches without merging.
- Merge conflicts in hand-written files (one in a generated file was resolved, see above).
