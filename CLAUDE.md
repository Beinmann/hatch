# Hatch

A small Node server (one per isolated box) that serves a browser page: a real terminal attached to tmux, plus panels
(images, progress diagram, widgets, notes) that Claude drives with the `hatch` CLI (the server is `hatch-server`; `hatch-ui` is a deprecated alias). The code is the source of truth; docs are in `docs/`.

## Public repo
This repo is published on GitHub (MIT). Everything in it, including git history and commit messages, is public. Keep private information out: no secrets, tokens, hostnames, usernames, emails, absolute home paths, private project names, ticket numbers or text from the private workspace around it. Use `~` and placeholders. If unsure whether something is private, leave it out and ask.

## Rules
- Zero npm dependencies. Node 20+ standard library, python3 standard library (pty helper only), vendored xterm and mermaid in `public/`.
- Files in the state dir (`~/.hatch/`) are the source of truth; the UI is a live projection. Hand edits must work. Malformed files give a warning, never a crash.
- Keep the repo clean: no hostnames, usernames, absolute home paths or private project names in code, tests, docs or fixtures (use `~` and placeholders). No ticket numbers or references to private workspace files in code, docs or commit messages.
- One instance per user. The state dir (server and clients alike) is `--state`, then `HATCH_STATE`, then `~/.hatch`; never the cwd, never walking up. A plain `serve|start` creates `~/.hatch` silently; an explicit `--state`/`HATCH_STATE` to a missing or invalid dir needs confirmation or `--yes`. `hatch migrate` imports an old project `.hatch` as a workspace. `hatch` picks the workspace from `--ws`, `HATCH_WORKSPACE`, then `main`.
- Tests and manual runs: `HOME` must be a temp dir (the default state dir is `~/.hatch`) and `HATCH_STATE`/`HATCH_URL`/`HATCH_WORKSPACE` of the developer's shell must not leak in. `npm test` does this for the whole suite.
- Small files, comments that say why, errors that say what went wrong and how to fix it.
- Test: `npm test` (runs `node --test` through `test/run.js`, which sets HOME to a temp dir and removes every `HATCH_*` variable, so the suite never touches `~/.hatch` or a running instance; a bare `node --test` does not isolate) (real server on an ephemeral port, `cat` instead of tmux; one gated test uses real tmux).
- Test policy (keep changes quick): for a normal change run only the related test files, `npm test -- test/foo.test.js test/bar.test.js` (same isolation, a few seconds). Do not run the full suite for a small change and never run it several times for one change. `npm run test:stamp` shows when the last full run was, on which commit, how many commits ago, and its result. Run `npm run test:full` (about 5 minutes, writes that stamp) only when the last full run is several days old or after a major functionality change (server core, storage, auth, window management, wide refactors), and run it once, in the foreground, without monitors.
- Do not claim browser behaviour works unless it was seen in a browser. A headless Chromium (Playwright) may be used OUTSIDE the repo; it is not a dependency.
- Vetting: `npm run hatch-vet` (about a second, details in `docs/VETTING.md`) checks dependencies, eval, new spawners/network users and private references, and records a stamp; `npm run hatch-vet:stamp` prints when it last ran and says "DUE" or "not due". Agents: when it says DUE (a week or more old and changes since), remind the owner to run the vetting again; do not run it unasked unless the owner agrees.
