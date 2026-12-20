# HTTP API

Everything the page and `hatch` do goes through this API, so scripts and Claude can call it directly.
Authenticate with the token from `~/.hatch/config.json` (the state dir: `--state`, `HATCH_STATE`, else `~/.hatch`): header `x-token: TOKEN` (the page uses a session cookie from `/login`, see "Login" below; failed token checks are limited per client address, 429 with `Retry-After`). JSON in, JSON out
unless noted. Errors are `{ "error": "message" }` with a meaningful status (400 bad input, 401 token, 403 Host or --root,
404, 409 conflict, 413/415 size/type, 502 proxy). Source of truth: `src/server.js`; tests show every route in use.

## Events (server to page)

`GET /api/events?cid=ID` is one SSE stream. First event `snapshot` (`panels`, `progress`, `widgets`, `warnings`, `asks`,
`info`), then `panel` (`created|updated|removed`), `progress`, `widget`, `warning`, `notify`, `ask`, `ask-done`, `copy`,
`source` (widget data). `POST /api/sub {cid, widget, source, on?}` subscribes a widget source to that stream.
`POST /api/call {widget, source, arg?}` on a `proc` source writes the one-line string `arg` (up to 4 MiB) to the widget's long-lived process and answers `{value:{ok:true}}` (the process starts if needed; its stdout lines arrive as `source` events `{line}`, its end as `{exit}`). On an `exec` source it runs it once and answers `{value}` (same shape as a subscription value); `arg` becomes `$HATCH_ARG` and must be a file-name-like word (400 otherwise). Full token only, at most 4 at a time (429).

Event, terminal and run connections use the same bounded delivery: a backpressured connection queues at most 2 MiB of follow-up events. Overflow or thirty seconds without
a drain closes that stream; the browser reconnects and receives a fresh snapshot. Healthy connections continue
independently. Terminal and run streams also retry after one second; completed runs replay their retained tail
and exit status, and queued output drains before a normal exit event closes the response. This is live state delivery, so clients should reconstruct state from each new snapshot.

## Terminal

`GET /api/term` (ensure session and pty), `GET /api/term/stream` (SSE, base64 chunks, one `replay` event first),
`POST /api/term/input {data}`, `POST /api/term/resize {cols, rows}`.
Terminal windows: `POST /api/pterm/NAME {cmd?}` (create or attach), `GET .../stream`, `POST .../input|resize`, `DELETE /api/pterm/NAME` (kills the tmux session).

## Panels, widgets, progress

`GET|POST /api/panels`, `GET|PATCH|DELETE /api/panels/ID` (types: image iframe page progress widget note files editor output terminal git trash; `page` takes `props.path` of an HTML file, the server adds `props.key`, and the file with its sibling assets is served token-free from `GET /page/KEY/NAME` inside a sandbox, see README;
extra fields `placement x y w h minimized ws sticky folder folderOrder`; `folderOrder` is a whole number (>= 0) ordering a window among its folder's members, dropped when the window has no folder; `folder` is a taskbar folder name (letters, digits, - and _), `null` in a PATCH takes the window out; a folder exists while a window of the workspace names it, so there is no folder endpoint: `hatch folder ...` patches the windows). `GET|PUT /api/widgets`, `PUT|DELETE /api/widgets/NAME`,
`POST /api/widgets/NAME/reload`, `GET /api/source/WIDGET/SOURCE` (SSE). Progress: `GET /api/progress`, `GET|PUT
/api/progress/diagram` (text), `GET|PUT /api/progress/steps`, `POST /api/progress/steps {name,status?,title?,detail?,group?}`,
`PATCH /api/progress/steps/ID {status?,title?,detail?,group?}`,
`GET /api/progress/history[/NAME.mmd]` (unnamed plan only). Every `/api/progress*` route takes `?plan=NAME` for a named plan
(created on first use, with its own progress window; stored as `progress/plans/NAME.json`); `plan=default` is the unnamed plan. Without `plan` the
only existing plan is used, and with two or more plans the answer is 409 listing them. `GET /api/progress/plans` lists `{name, steps, done}`,
`DELETE /api/progress/plans/NAME` closes one. The SSE `snapshot` carries `plans` ({name: {diagram, steps}}) and a `plan` event
(`{name, diagram, steps}` or `{name, removed: true}`) follows changes. `POST /api/examples/NAME/open` for an example marked `"perWindow": true` creates a fresh copy `NAME-N` each time. Timers: `POST /api/timers` `{name, duration, combine?, ws?}` starts a named timer (`duration` like `5m`, `1h30`, `90s`, `25:00`) in its own window, or in the shared one when `combine` is true or the setting says so; `GET|PUT /api/timers/mode` `{combine}` reads or sets that setting. Static: `/widgets/NAME/*` (login; the page's own files load through the per-load `/widgets-r/SECRET/NAME/*` base), `/sdk.js` (no token), `/files/uploads/N.ext`, `/custom/custom.css|js`.

A note PATCH can include `ifMarkdown: ORIGINAL_TEXT` alongside `props.markdown`. It checks the latest disk
content before writing and returns 409 for newer or malformed note files, preserving them; missing notes return 404.
Omit the condition for an unconditional update.

Named progress updates match an exact ID first, then a title ignoring case, and return the updated step.
New titles receive an unused ID even when their simplified names collide; creating a step requires `status`.
PATCH updates only supplied fields, preserving the current status and any manual edits to other fields.
PUT replaces the whole plan after validating every step (unique non-empty IDs, valid statuses and text details).
If a hand-edited steps file is malformed, the last valid plan stays visible and individual updates return 409;
repair the file or use PUT to replace it. Removing the file clears the checklist.

## Files and images

`POST /api/host` `{file}` (absolute path; returns `{id, path, opened}`: the `/host/ID/NAME` path that `hatch host` turns into a URL after its confirmation prompt; optional `ws` (only tabs showing that workspace) and `open: false` (no event); `opened` counts the full-access event streams that got an `open-hosted` event `{path, id}` (the browser opens `location.origin + path`, one tab per browser, with a click-to-open toast when pop-ups are blocked) (the API itself does not ask). `GET|HEAD /host/ID/...` serves that file's folder read-only to a logged-in browser (session cookie or token; 401 otherwise), always with the sandbox CSP; an HTML page gets `<base href="/host-r/SECRET/ID/">` with a fresh per-load secret, and `GET|HEAD /host-r/SECRET/ID/...` serves the same folder without a cookie while the secret lives (10 minutes idle, 2 hours at most, ended by un-hosting or rotating the token; `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, CORS `*`; 404 for a wrong, expired or other page's secret), `GET /api/host` (hosted pages: `[{id, dir, entry, path}]`), `DELETE /api/host/ID` (stop hosting one; 404 for an unknown id) and `DELETE /api/host` (stop all; `{ok, stopped}`), all three full token only, `POST /api/upload` (raw image body), `GET /api/file?path=` (images only), `GET /api/fs/list|read|resolve|download`,
`PUT /api/fs/write {path,text,mtime}`, `POST /api/fs/mkdir|newfile|rename|delete|upload` (upload: raw body, `?dir=&name=`).
All confined by `hatch-server serve --root DIR` when given. File reads return a numeric `mtime`; pass it unchanged
when saving to refuse changed or deleted files (409). Omit `mtime` for an unconditional write or explicit file creation.
Other timestamp types return 400. Saving through a symbolic link updates its real target and retains the link;
a dangling link returns 404 unless a timestamp was supplied, in which case the missing target is a 409 conflict.

## Doing things

`GET /api/limits[?refresh=1]` returns the Claude plan limits `{ claude: { fiveHour, sevenDay, fetchedAt } }` (each `{ label, percent, resetsAt }`) or `{ claude: { error } }`. The server gets them from one tiny headless `claude -p` run (Haiku, no tools), cached for 10 minutes; a forced refresh is throttled to one per 30 s. The header shows `5h 42%  wk 10%` and hides itself without the Claude CLI.

AI suggestions: `POST /api/ai/TASK` (full token only, one at a time) returns a suggestion as data; nothing is applied by the server. Every call goes through `src/claude-p.js`: `claude -p` with the prompt on stdin, Haiku, `--tools ""`, `--max-budget-usd 0.05` and a timeout; `HATCH_CLAUDE` names another binary. Settings are read per call from `config.json`: `"ai": { "enabled": true, "model": "haiku", "maxBudgetUsd": 0.05 }` (`enabled: false` switches every AI feature off, 403). New calls are refused (429) while the 5-hour limit from `/api/limits` is at 95% or more. Text (diffs, cards, sentences) is sent only because a button was pressed. Task `commit-message` takes no body and returns `{ message, source: "staged"|"unstaged", truncated }`: a one-line message for the staged diff (the unstaged one when nothing is staged, cut at 40 KB) and the last 10 commit subjects of the server folder's repository. Task `board` (body `{ action: "expand"|"summarise"|"group", cards: [{id, type, text}], arrows: [{from, to}] }`, at most 30 cards, only the selection) returns a validated suggestion `{ action, cards: [{ref, type, text}], arrows: [{from, to}], title?, dropped }` (new cards are plain-text types, no positions; invalid parts are dropped and counted). The board widget shows it in a dialog and adds it as one undo step only after OK. Task `git-history` (body `{ commits: [{h, s, a, d, r, p}] }`, at most 150: hash, subject, author, date, refs, parent count; no diffs are sent) returns `{ events: [{h, kind, title, note}], examined }`, the notable commits only (kinds: milestone, release, feature, refactor, fix, breaking, docs, infra, other); the git-history widget caches them on disk. Task `palette` (body `{ text }`, at most 500 characters; only the sentence is sent) returns `{ commands: [{ argv, text }], rejected: [{ text, reason }], say }`: a plan of `hatch` commands that the page shows for confirmation (palette prefix `?`, or a row "Ask AI: ..." for 3 or more words that match no command). Besides the sentence the model gets setting names and values, the open windows (id, type, title) and known folders; never terminal contents. Only an allowlist of commands is accepted (first prototype: `set`, `fx`, `widget open|close|list|examples|boards|reload`, `term NAME`, `git`; nothing that runs code such as `run`, `every`, `--cmd`). Closing the request (the palette's Cancel button) kills the model call or stops the running batch; `POST /api/ai/palette-run` with `{ commands: [argv...], ws? }` validates every command again, runs them one after the other without a shell and stops at the first failure (`{ results: [{ text, code, out }] }`, 403 when a command is off the list). A widget calls tasks with `hatch.ai(task, payload)` and must list them in `widget.json` (`"ai": ["commit-message"]`).

`POST /api/notify {text, level}`, `POST /api/copy {text}`, `POST /api/ask {question, choices?, freeText?}` then
`GET /api/ask/ID` until `answered`, `POST /api/ask/ID/answer {answer}`. Question IDs are opaque and unique across server starts. The first answer is retained: identical retries succeed,
conflicting answers return 409, and answers arriving after cancellation return 404. Without free text, answers must
match an offered choice. Choices are at most eight distinct non-empty strings of up to 200 characters; `freeText`
must be boolean.

Runs: `POST /api/runs {cmd, cwd?}`, `GET /api/runs`,
`GET /api/runs/ID`, `GET /api/runs/ID/stream` (SSE), `GET /api/runs/ID/output?max=N` (plain text tail), `DELETE /api/runs/ID` (stop). `POST /api/desktop`.
The run output endpoint accepts a positive integer `max` (default 65536, capped at 1048576 Unicode code points);
invalid limits return 400. Its truncation marker is additional to the requested tail. Run streams send
`event: truncated` before replay when the server has already discarded earlier history.
Run metadata includes `stopping` while Stop is pending and `signal` after a signal exit. DELETE sends SIGTERM,
then SIGKILL after two seconds if the process group is still running. Signal exit codes use 128 plus the signal
number (typically 143 for SIGTERM and 137 for SIGKILL); timeout exits remain 124.
Git: `GET /api/git/status?dir=`, `POST /api/git/stage|unstage {dir?, paths}`, `POST /api/git/commit {dir?, message}`, `POST /api/git/push {dir?}` (current branch to its upstream, else `origin` with `-u`; never forces; returns the status plus `output`; status lists `remotes`).
Git commands run asynchronously, serialize mutations within each repository and have a twenty-second subprocess timeout
(504), so slow hooks leave terminal input responsive. Server shutdown stops active git process groups.
Discovery: `GET /api/tasks`, `GET /api/ports`, `GET /api/report` (markdown).

## Workspaces

A workspace is a name plus its windows (their `ws` field; absent = `main`), its own main terminal and its own background. The registry is `workspaces.json` in the state dir (hand edits work; a name seen only on a window is listed too). An entry may carry `cwd`: the directory the workspace's terminals start in. Terminals export `HATCH_WORKSPACE` with the workspace name; `hatch` uses it when `--ws` is not given.
`GET /api/workspaces` (name, id, window count, whether it has a background), `POST /api/workspaces` (`{name}`),
`POST /api/workspaces/NAME/rename` (`{to}`), `DELETE /api/workspaces/NAME` (`{confirm: "NAME"}`, the exact name is required; closes its windows, ends its terminals; `main` cannot be closed),
`PUT /api/workspaces/NAME/background` (image bytes), `DELETE` the same path (remove), `POST` the same path (`{mode}`).
`GET /background/image?ws=NAME` serves a workspace's background (`main` without the parameter).
The main terminal of a workspace other than `main` is `/api/pterm/ws-ID` (ID from the listing). `POST /api/presence` (`{cid, ws}`, the `cid` of an open events stream) says which workspace a tab shows;
the events carry `workspaces`, `presence` (`{counts}`), `activity` (`{terminal}`) and `background` (`{ws, background}`), and the snapshot has `workspaces`, `backgrounds` and `presence`.
`hatch workspace import STATE-DIR [NAME]` copies another instance's windows (new ids), background and the widgets/uploads they use into a workspace; running terminals cannot move, so they start fresh shells.

## Saved state (all plain files too)

`GET|PUT /api/commands` (saved commands and prompts), `GET|PUT /api/watches`, `GET|PUT /api/schedules`,
`GET /api/trash` (closed windows, newest first), `POST /api/trash/restore` (`{trashId}`, a short hex id (6+ chars, a hash of the trash file name) as listed by `GET /api/trash`; the old full file-name id is still accepted; latest when omitted), `DELETE /api/trash` (empty). `DELETE /api/panels/ID` moves the panel file to the trash.

`GET|PUT /api/bookmarks`.

## Proxy

`/proxy/PORT/path` forwards (HTTP and WebSocket upgrade) to `127.0.0.1:PORT` on the box; needs the token. Responses are sandboxed (CSP `sandbox`, opaque origin): HTML gets root-absolute URLs, a `<base>` and redirects pointed at `/proxy-r/SECRET/PORT/...`, a per-load secret path that needs no cookie and is bound to that port. The proxied app therefore has no cookies or storage of its own and cannot call the Hatch API. `config.json` `proxyPorts: [3000, ...]` limits the reachable ports (default: any except Hatch's own). State-changing requests from a browser must be same-origin (`Origin` / `Sec-Fetch-Site`) and send `application/json`; the CLI's `x-token` requests are not affected.


### Widget window preferences

Panel JSON also accepts `maximized: true`, `autoFocus: false` and `center: true` (a floating window opens in the middle of the visible floating area and stays there when that area changes; moving it, or giving `x`/`y`, ends it; `widget.json` may set `"center": true` too). These survive reloads.
PATCH either field to change it.
`opacity` (percent, 20 to 100) makes one window translucent (leader `o` asks for a transparency of 0-100 and stores 100 minus it); 100 keeps the window fully opaque even when a global transparency is set (a window with no `opacity` uses `windows` in `transparency.json`: 0 = opaque when absent, a number, or `"follow"` = the global one; `POST /api/panels/transparency` with `{"percent":N}` sets `opacity` on every open window; `PUT /api/transparency/windows` with `{"percent":N}`, `{"percent":"follow"}` or `{"percent":null}` (= default 0) changes it; the state snapshot and the `transparency` event carry it as `windowTransparency`). An explicit POST opening an existing singleton (progress, widget, or terminal)
restores it, applies supplied size/placement/workspace options, and raises it by default. Saved geometry stays
unless supplied. `activation` identifies a repeated open so a visible window can be raised again.
`hatch-server serve` opens the `welcome` example after it starts unless `<state>/welcome-hidden` exists (the widget writes it for "Don't show again"; `hatch welcome --reset` deletes it; `hatch welcome` is `POST /api/examples/welcome/open`). Embedders using `createHatch` get this only with `welcome: true`.

POST `/api/examples/NAME/open` accepts `w`, `h`, `maximized`, `autoFocus`, `center` and `ws` in its JSON body. For `board`, `file` (an absolute path ending in `.board.json`: an existing regular file or a new file in an existing folder; 400 otherwise) opens a board widget `board-NAME` whose `load` and `save` sources are pinned to that file; the same file reuses its widget.

Every board is a file. `hatch widget open board` (no file) opens the default board, `<state>/boards/default.board.json` (an older `widgets/board/data/board.json` and its nested boards are copied there once, never deleted), as widget `board-default`. The file lives outside the widget folder, so closing the window or `hatch widget rm` never loses the board; reopen any board with `hatch widget open board FILE`. `hatch widget boards` (or `GET /api/boards`: `[{file, name, widget, open, exists, mtime}]`, newest first) lists the default board, every file a board widget is bound to and the `*.board.json` files in `<state>/boards/`; nested boards (`NAME.ID.board.json`) are not listed on their own. The window's title-bar `path` button shows the file of the open level (with a copy action), also inside nested boards. Files are the source of truth: hand edits are picked up and a new file is created on the first save.

Board files are plain JSON (`{"version":1,"cards":[{"id":"c1","x":0,"y":0,"w":180,"h":100,"text":"..."}],"arrows":[],"view":{"x":0,"y":0,"zoom":1},"nextId":2}`; ids are `cN`, `nextId` above every used number). A card's `text` may contain checklist lines `- [ ] item` and `- [x] item` (also `*` bullets, indentation, `[X]`): the card shows them as checkboxes with a done/total count, a click toggles that line in `text` and autosaves, other lines stay plain text. An agent can present todos by writing such a file before `hatch widget open board FILE`, then read the file later to see what was ticked. Items that need discussion: leave the card text free-form and let the user add to it.

Board node types: a card may carry `"type"`: `note` (default; also used when the key is missing), `task` (first line is the title, `status` active|waiting|blocked|done), `code` (`name` = file name), `link` (first line title, second line caption, `url`), `milestone` (`state` todo|now|done), `group` (a frame; moves what is inside it), `quote` (a last line starting with an em dash or `--` is the source) and `board`. A `board` card has `childId` (letters, digits, `-`, `_`) and a cached `count` and `preview`; its inner board is a separate file next to the parent: `NAME.ID.board.json` for a board file, `data/board.ID.json` for the default board. Inner boards can nest without limit but never contain themselves. The widget's `load`, `save` and `path` sources take the child id (`load ID`, save steps `B:ID `, `A:ID `, `C:ID`).

Positions are optional when an agent writes a board file: leave `x`/`y` out (sizes too, they default to 180x100) and the board arranges the cards when it opens: layered left to right by the arrows, siblings stacked, cards without arrows in a grid below, nothing overlapping. The same happens when most cards sit on top of each other (everything at 0,0). A board whose cards are already apart is left alone, and cards that have a position are never moved when only some lack one (those are placed below the rest). The window has a `tidy` button (key `T`) to re-arrange on demand; `undo` (Ctrl+Z) takes back the last change and `redo` (Ctrl+Shift+Z or Ctrl+Y) brings it back: every edit counts (cards, text, moves, resizes, arrows, cut/paste, moving cards into a nested board, tidy), a drag or a burst of typing is one step, the last 100 steps are kept, and opening another board clears them. The layout is saved to the file like any edit. Arrows are straight lines, except that an arrow whose straight route would run through another card (a back arrow of a cycle after tidy, say) is drawn as a curve around it, and two opposite arrows between the same cards are drawn as two separate curves; this is display only, the file just holds `from` and `to`.
`editor` in config.json picks what opens text files: `"auto"` or unset (vim in a terminal window when installed, else the built-in editor), `"builtin"`, or a command name such as `"nvim"`. `POST /api/panels` applies it to `editor` requests (binary or missing files and `builtin: true` stay in the built-in editor); the window is a `terminal` panel named `vim-FILE-HASH`.
`imageSize` in config.json is a `WIDTHxHEIGHT` default for image windows (180–8192 wide, 90–8192 high).

The widget SDK forwards Ctrl+Shift+G, Ctrl+Alt+P, the leader chord (sent to the widget in `init`, default Ctrl+Space) and the key pressed after it to the host, so every leader action works with a widget focused. The host accepts shortcut messages
only from the focused widget frame, and answers with `hatch-leader` so the SDK knows whether the leader is still armed. Existing widget source subscriptions are unchanged.

## Background effect

`GET /api/warnings` lists `{source, id, message, fix, action?}` (the header bell); the outdated-widgets warning has `action: "update-widgets"`, and `POST /api/warnings/update-widgets` refreshes every outdated widget copy at once (old files are kept as `.bak`) and answers `{updated, unchanged}`; the bell's "Update all" button calls it.

Presenter mode (screenshare) is server-wide: `GET /api/presenter` answers `{on, zoom}`; `POST /api/presenter {on?: true|false|"toggle", zoom?: 1..3}` saves it to `presenter.json` in the state dir (an empty body toggles; 400 for a bad mode or a zoom outside 1..3; the zoom, default 1.25, is kept while off). It never rewrites `transparency.json`, `fx.json` or the saved font size: the page shows it as a layer on top (opaque, no effect, zoomed) and turning it off restores the saved look. The SSE `snapshot` carries `presenter: {on, zoom}` and a `presenter` event follows every change, including hand edits of the file.

Effects are per workspace: `GET /api/fx?ws=NAME` and a `ws` field in the `POST` body pick the workspace (default `main`; 404 for an unknown one); each workspace keeps its own `fx.json` (main's in the state dir). `GET /api/fx` answers `{effect, intensity, effects}` (`effect` is `null` when off; `intensity` is 0..100 for the active effect, default 50); `POST /api/fx {effect?: "matrix"|"rain"|"goo"|"snow"|"starfield"|"aurora"|"fireflies"|"embers"|"ripples"|"breathing"|"constellation"|"off", intensity?: 0..100}` saves it to that workspace's `fx.json` (main's is in the state dir, the others' in their workspace folder, which is removed with the workspace; 400 for an unknown name, an intensity outside 0..100, an intensity with no effect active, or an empty body). Intensity is kept per effect; a body with only `intensity` changes the active effect. The SSE `snapshot` carries `fx: {effect, intensity}` (main's) and `fxs` (workspace name to `{effect, intensity}`, only those with an effect), and an `fx` event `{ws, effect, intensity}` follows every change, including hand edits of the file; a changed intensity is applied by open pages without reloading the effect.

## Login

`GET /login` is the login page; `POST /login` (form field `token`) answers 303 to `/` with a `hatch_session` cookie (random 256-bit id, `HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`, plus `Secure` behind `X-Forwarded-Proto: https`), or 401 with the same message for any wrong input. A form field `code` instead logs in with a one-time code (see below); a valid code sent in the `token` field is accepted too (same rules, a failure looks like any wrong token); there is no login link with a code in the URL. `GET /?t=TOKEN` (legacy) does the same with the token and redirects to the same path without the query. A `hatch_token` cookie that holds the raw token (legacy) is accepted and replaced by a session on the next page load. Full access only (never in a view-only mirror):

- `GET /api/auth/sessions` lists `[{id, created, lastSeen, expires, hint}]` (`id` is the first 8 characters of the stored hash; ids are never returned); `DELETE /api/auth/sessions/ID` ends one (at least 4 characters of `id`; 404 unknown, 400 ambiguous or too short) and `DELETE /api/auth/sessions` ends all (`{ended}`).
- `POST /api/auth/once` makes a one-time login code: `{code, expiresInSec}` (`code` looks like `ABCD-EFGH`; typed into the login page, case, spaces and dashes ignored; 5 minutes, single use). Only one is pending: a new code replaces the old one. Five wrong attempts in total (any address) cancel it. `DELETE /api/auth/once` cancels the pending code (`{revoked: 0|1}`).
- `POST /api/auth/panic` does what rotate-token does and also removes any leftover `viewToken` (from the removed watch-only feature) from `config.json` and drops a pending one-time code; answers `{ended, links, view}` (no token in the answer).
- `POST /api/auth/rotate-token` writes a new token to `config.json` (mode 0600), ends every session, code and hosted-page secret, and answers `{token, ended}`; the new token is shown only in this response.
