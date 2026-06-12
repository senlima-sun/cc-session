# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`cc/sessions` — a local web UI for browsing and managing Claude Code session history across multiple accounts. **Zero runtime dependencies** (Node built-ins only) and no build step. The core app is three files: `server.mjs` (backend + shared library), `public/index.html` (frontend, including all CSS and JS inline), and `cli.mjs` (command-line interface importing server.mjs's exports).

`macos/` holds an optional native menu bar shell (`menubar.swift` + `build.sh`, no Swift packages/Xcode) that supervises `node server.mjs` in the background and offers Open Website / Accounts' Usage / Restart / Start-at-Login / Quit. It's self-contained and additive — it doesn't change the core app. See `macos/README.md` (notably the `~/Documents`/TCC workaround: the build installs a runnable copy to `~/Library/Application Support/cc-sessions` because the app's node child hangs reading TCC-protected folders).

## Run

```sh
node server.mjs            # → http://127.0.0.1:4747
PORT=5000 node server.mjs
node cli.mjs help          # CLI: read/search/rename/edit sessions cross-account
```

There are no tests, no linter, and no package.json — keep it that way unless asked. The constraint "zero dependencies, no build step" is a core design property; do not introduce npm packages or a bundler.

## Architecture

**Multi-account discovery (`discoverAccounts`).** The app auto-discovers every `~/.claude*` directory containing a `projects/` folder (`~/.claude` = "default", `~/.claude-side`, etc.). Accounts are re-scanned on each request, so new accounts appear without restart. An "account" maps to a config dir; its `projects/` subdirs each hold `.jsonl` session transcripts.

**Path safety.** All file access from API params funnels through `assertSessionPath` / `accountForPath`, which resolve the path and confirm it lives inside a discovered account's `projects/` dir and ends in `.jsonl`. Any new endpoint touching the filesystem must go through these — this is the only thing preventing path traversal.

**Session parsing — two tiers:**
- `sessionMeta` reads only the first `HEAD_BYTES` (1 MB) of a file to extract title/firstPrompt/cwd/branch for list views. Cached in `metaCache` keyed by `(mtimeMs, size)`.
- `parseSession` streams the whole file line-by-line for the full conversation view. It reassembles the JSONL transcript into renderable messages: pairs `tool_use` blocks with their later `tool_result` (via `tool_use_id`), coalesces consecutive assistant entries sharing a message id, marks `compact_boundary` as dividers, and tracks `isSidechain` (subagent) flags. `isNoise` filters out command/system-reminder/caveat wrapper messages. It also returns `stats`: token totals + estimated cost (usage deduped per `requestId` since streamed blocks repeat the same usage object; prices in `PRICING` are $/MTok from the official pricing docs) and start/end/duration timestamps.

**Search (`search`).** Shells out for full-text search with a fallback chain: standalone `rg` → Claude Code's bundled ripgrep (invoked via `ARGV0=rg` on the `claude` binary) → `grep`. First pass lists matching files; a second pass extracts a ±90-char snippet around the first match per file. `execFileP` treats exit code 1 as "no matches", not an error.

**Mutations = trash-backed only.** Mutating endpoints: `/api/delete` (`trashSession` moves the `.jsonl` into `~/.Trash`, never deletes), `/api/rename` (`renameSession`, backs up to `~/.Trash` first via `writeSessionFile`'s atomic tmp+rename), `/api/delete-project` (`trashProject` moves the whole project dir to `~/.Trash`), `/api/move-project` (`moveProject` renames the dir into another account's `projects/`), and `/api/move-session` (`moveSession` renames a single `.jsonl` into the *same-named* project dir under another account, creating it if absent and refusing to overwrite an existing id). Project ops validate via `assertProjectDir` — the dir must be a *direct child* of an account's `projects/` dir. Everything else served over HTTP is read-only. `/api/stats?dir=` returns per-file full-parse stats, cached in `statsCache` keyed by `(mtimeMs, size)`.

**CLI (`cli.mjs`).** Imports `server.mjs`'s exported helpers (`server.mjs` only calls `listen` when run directly; mutation helpers `backupToTrash`/`writeSessionFile`/`renameSession` live there too, shared with `/api/rename`). Resolves sessions by id or unique id-prefix across every account. Read-only commands: `accounts`, `projects`, `sessions`, `search`, `read`, `lines`, `line`. Mutating commands (`rename`, `empty --delete`, `rm-lines`, `replace`) back the original file up to `~/.Trash` first and write atomically (tmp file + rename); `mv <session>... <account>` moves one or more sessions cross-account (resolves every ref before moving any, then best-effort per session). `rename` rewrites/inserts `{"type":"summary"}` lines, which is also where `sessionMeta` gets titles. `empty` = no summary, no real user prompt, and a full parse yields no renderable messages. Typically installed as `~/.local/bin/ccs` (symlink).

**Frontend (`public/index.html`).** Vanilla JS, no framework. Three-pane layout: accounts/projects nav → session list → conversation view. Talks to the `/api/*` JSON endpoints (`/api/accounts`, `/api/sessions`, `/api/session`, `/api/search`, `/api/delete`). Renders a minimal markdown subset, collapses thinking/tool-call/subagent blocks into `<details>`, and builds the `claude --resume` command (prefixing `CLAUDE_CONFIG_DIR` for non-default accounts). Worktree projects (name matches `/worktree/i`) are folded behind a toggle. A 15 s `refreshTick` poll re-renders nav/list only when the fetched JSON differs (preserving scroll and worktree-toggle state) and re-fetches the open conversation when its mtime grows, sticking to the bottom if the user was already there. Right-clicking a session row or the conversation header opens a custom context menu (`showCtx`/`sessionMenu`: open, copy resume/id/path, move to another account, rename, delete); projects in the sidebar get `projMenu` (copy dir/cwd, move to another account, delete project). Stats render in three places, all from `/api/stats` (fetched async after the list paints, cached client-side in `statsMap`): a per-row line, project totals in the list header, and the labeled `v-stats` grid in the conversation header.

## Conventions

- Server binds to `127.0.0.1` only — keep it local-only.
- Truncation limits (`TOOL_RESULT_MAX`, `TOOL_INPUT_MAX`, `HEAD_BYTES`) bound memory on large transcripts; preserve this when touching parsing.
- The code style is terse, comment-light, and uses two-space indent with no semicolons-required ASI style (no trailing semicolons). Match it.
