// One place for the flags every read-only git call of Hatch carries. A repository's .git/config is untrusted data when the repo was
// cloned from someone else: `core.fsmonitor` names a command that git runs on status, diff and more, `core.hooksPath` points at hooks,
// and `protocol.ext.allow` can enable a transport that runs commands. Config given with `-c` wins over the repository's, so these
// flags switch all of that off for a call. Calls that intentionally run the user's hooks (commit, push) pass `{ hooks: true }`: they
// keep hooks but still get the fsmonitor and transport protection.
export const GIT_SAFE_ARGS = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.ext.allow=never'];
export const GIT_SAFE_SHELL = GIT_SAFE_ARGS.join(' '); // the same flags for shell command strings (widgets, terminal panels)
const NO_HOOKS = ['-c', 'core.fsmonitor=false', '-c', 'protocol.ext.allow=never'];
/** Safe flags followed by `args`. `hooks: true` keeps the repository's hooks (commit, push). */
export const gitSafeArgs = (args = [], { hooks = false } = {}) => [...(hooks ? NO_HOOKS : GIT_SAFE_ARGS), ...args];
