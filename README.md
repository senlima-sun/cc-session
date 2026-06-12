# cc/sessions

Lightweight local web UI for browsing and managing Claude Code session history
across multiple accounts. Zero dependencies — just Node.

## Run

```sh
node server.mjs          # → http://127.0.0.1:4747
PORT=5000 node server.mjs
```

## What it does

- Auto-discovers every `~/.claude*` directory that contains a `projects/` folder
  (e.g. `~/.claude`, `~/.claude-side`, `~/.claude-company`) — new accounts show up
  without any configuration.
- Three panes: accounts/projects → session list → full conversation.
- Conversation view renders markdown, collapses thinking / tool calls / subagent
  sidechains, and marks compaction boundaries.
- Full-text search across all accounts (ripgrep-fast; falls back to Claude Code's
  bundled ripgrep, then grep).
- Per session: copy a ready-to-paste `claude --resume` command (including
  `CLAUDE_CONFIG_DIR` for non-default accounts), copy the session id, or move the
  transcript to the macOS Trash.
- Auto-refreshes every 15 s: new sessions appear in the nav/list, and an open
  conversation tails new messages as the session file grows.
- Right-click any session (in the list or on the conversation header) for a
  context menu: open, copy resume command / id / path, rename, delete → trash.
- Right-click a project in the sidebar to copy its dir/cwd, move it to another
  account, or trash the whole project folder (recoverable).
- Stats everywhere: each session row and the open project's header show
  duration / tokens / estimated cost, and the conversation header has a full
  labeled breakdown (input, output, cache read/write, per-model cost).

## CLI

`cli.mjs` exposes the same archive to scripts and AI agents — sessions are
addressable by id (or unique prefix) across every account:

```sh
# optional: install as a short command (the file has a node shebang)
chmod +x cli.mjs && ln -s "$PWD/cli.mjs" ~/.local/bin/ccs

node cli.mjs help                          # full command list
node cli.mjs read <session-id> [--full|--json]
node cli.mjs search "some query"
node cli.mjs empty --delete                # trash sessions with no content
node cli.mjs rename <session-id> "New title"
node cli.mjs lines / line / rm-lines / replace …   # content manipulation
```

Every mutating command backs the original file up to `~/.Trash` first and
writes atomically.

## Notes

- Binds to 127.0.0.1 only.
- In the web UI, session files are read-only except for the explicit
  "delete → trash" action, which moves the `.jsonl` into `~/.Trash`
  (recoverable). CLI writes always back up to `~/.Trash` first.
- Worktree projects are folded behind a "+ N worktrees" toggle in the sidebar.
