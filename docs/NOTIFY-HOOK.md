# Notify when an AI turn finishes

`hatch turn-done` raises a Hatch notification (toast, and a desktop notification when you allowed those) that says an AI
agent finished its turn and, when run inside tmux, in which `session:window`. It is the same notification as
`hatch notify`, with the text filled in. There is no idle guessing: the agent has to tell Hatch, through a hook, so
ordinary quiet output never notifies.

```
hatch turn-done [--agent NAME]      e.g. "Claude finished in main:2"
```

It exits 0 even when the server cannot be reached (the error goes to stderr), so a hook never blocks or fails the agent.

## Claude Code

Add a `Stop` hook to `~/.claude/settings.json` (all projects) or `.claude/settings.json` (one project):

```json
{
  "hooks": {
    "Stop": [
      { "hooks": [ { "type": "command", "command": "hatch turn-done --agent Claude" } ] }
    ]
  }
}
```

`hatch` must be on the PATH of the box the agent runs on and must reach the Hatch server (same box, `HATCH_STATE` or
`~/.hatch`). Tip: a `Notification` hook with the same command also fires when the agent waits for permission.

## Other agents

Any tool that can run a command when it finishes works the same way: call `hatch turn-done --agent NAME` from its
"on finish" hook or wrapper, e.g. `my-agent "$@"; hatch turn-done --agent my-agent`.
