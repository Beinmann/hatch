# Vetting Hatch's code

Hatch gives a shell to whoever is logged in, so it is worth checking now and then that nothing unexpected crept in
(an odd import, a new network call, a leaked private detail). The script does the mechanical part in about a second; the
checklist is the part that needs a person.

```
npm run hatch-vet          run the checks and record the result (exit 1 on FAIL)
npm run hatch-vet:stamp    show when the last vetting ran, on which commit, and whether another one is due
```

The record is `hatch-vet.json` in the git directory (shared by all worktrees, never committed). "Due" means the last
vetting is 7 or more days old and the code changed since.

## What the script checks

1. **No dependencies**: `package.json` lists none, and no source file imports a module that is neither built into Node nor a
   relative file.
2. **No `eval` / `new Function`** in server, CLI or page code (vendored files are skipped; the page also has a
   Content-Security-Policy that forbids them).
3. **Reviewed list of spawners and network users**: the files that import `child_process` or use `http`, `net`, `fetch` and
   the like are listed in `scripts/hatch-vet-baseline.json`. A new file fails until a person has read it and re-run
   `node scripts/hatch-vet.js --update-baseline`; review the diff of that file in the commit.
4. **Private references** in every tracked file: absolute home paths, email addresses, tailscale names, workspace ticket
   and project ids, token-looking strings, private keys, and the user and host name of the machine running the check.
   Placeholders (`/home/u`, `example.invalid`) pass.

## Checklist for a person (before publishing, or when the script flags something)

- Read the diff since the last vetting (`git log` and `git diff` from the commit the stamp shows), especially changes written by an AI.
- Every file the script lists as new in the baseline: what does it run or contact, and who can trigger it?
- Outbound requests: the only intended ones are the Wallpaper shuffle widget (user-started downloads). Anything else is new.
- Vendored files (`public/vendor/`, `public/xterm.*`): unchanged unless an update was intended; compare with the upstream release.
- `git log` messages and file names: no private names, hosts or ticket ids either.
- Run `npm run test:stamp` too: is the last full test run recent?
