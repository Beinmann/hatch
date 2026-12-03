# Git history

A commit graph for one repository, with optional AI annotations. Open it with `hatch widget open git-history`
(`--dir PATH` for another repository; each directory gets its own copy and its own cache).

- **Graph.** All branches, newest first: one lane per line of development, hollow dots for merges, a diamond on tagged
  commits, pills for branches and tags, a colored dot per author (when there is more than one), and the age of each commit
  (hover for the date). The latest 300 commits are shown.
- **Details.** Click a commit (or one of its parents in the detail pane) for the full message, author, date, parents and a
  diff stat per file. Click it again or press Escape to close the pane. A merge is compared with its first parent.
- **Annotate events.** Sends the commits Claude has not seen yet (subject, author, date, refs, merge flag; never diffs) to
  the `git-history` AI task, in batches of 100, oldest first. Notable commits come back with a kind (milestone, release,
  feature, refactor, fix, breaking, docs, infra), a short title and a note. They show as a colored chip and a tinted row;
  the note is in the tooltip and the detail pane. "events only" dims everything else.
- **Cache.** `<state dir>/widgets/<widget>/data/annotations.json`:
  `{"v": 1, "done": [hash, ...], "events": {"<full hash>": {"kind", "title", "note"}}}`. `done` lists every commit Claude has
  looked at, including those it left out, so only commits added since the last run are sent. Delete the file to start over;
  hand edits work (bad entries are dropped on load).
- **Without Claude.** If the `claude` command is missing, AI is switched off in `config.json`, or the 5-hour limit is nearly
  used, the button shows the reason in the status line and the graph keeps working. Batches finished before an error are kept.

Git is only read (`log`, `show`, `rev-parse` with `core.fsmonitor=false` and no optional locks). The graph is drawn with
inline SVG, no libraries. Parsing, layout and the cache logic are in `model.js` (tested in `test/git-history.test.js`).
