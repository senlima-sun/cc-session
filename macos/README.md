# cc-sessions menu bar app (macOS)

A thin native "shell" around the cc-sessions web UI. It runs `node server.mjs` in the
background and lives in the menu bar — no Terminal window, no Dock icon.

Menu:

- **Open Website** — opens `http://127.0.0.1:4747` in your browser
- **Accounts' Usage** — submenu showing each account's plan + 5-hour / 7-day limit usage
  (fetched live from the server's `/api/usage`)
- **Restart Server**
- **Start at Login** — toggle (off by default; uses `SMAppService`)
- **Quit** — stops the server and exits

It's one Swift file (`menubar.swift`) compiled with `swiftc` and wrapped in a minimal
`.app` bundle by `build.sh`. No Xcode project, no Swift packages — same zero-dependency
spirit as the rest of the repo.

## Build & run

```sh
cd macos
./build.sh                 # → macos/cc-sessions.app
open cc-sessions.app       # launches it into the menu bar
```

Needs the Command Line Tools (`swiftc`) — `xcode-select --install` if missing. `build.sh`
bakes the resolved `node` path and the server path into the app's `Info.plist`, so a
GUI-launched app finds node even when it's from nvm/volta/homebrew.

Options:

```sh
PORT=5000 ./build.sh                 # bake a different default port
CC_SESSIONS_NODE=/path/to/node ./build.sh
CC_SESSIONS_SERVER=/path/to/server.mjs ./build.sh
```

Runtime env overrides (if set when the app launches): `CC_SESSIONS_PORT`,
`CC_SESSIONS_NODE`, `CC_SESSIONS_SERVER`.

## The `~/Documents` / TCC gotcha

macOS privacy protection (TCC) gates an app's access to `~/Documents`, `~/Desktop` and
`~/Downloads`. This app is ad-hoc signed and faceless, so when its `node` child tries to
read a file under one of those folders, the `open()` **hangs** (it isn't denied and no
permission prompt appears) — the server never starts.

Because this repo lives under `~/Documents`, `build.sh` detects that and installs a
runnable copy of `server.mjs` + `public/` into:

```
~/Library/Application Support/cc-sessions/
```

and points the app at that copy. **Re-run `./build.sh` to refresh the copy after editing
`server.mjs`.** If the repo is anywhere outside those protected folders, the app runs your
files in place and no copy is made. (The session transcripts in `~/.claude*/projects` are
not in a protected folder, so reading those always works.)

Alternatives if you'd rather run the live repo files: move the repo out of `~/Documents`,
or grant the built `cc-sessions.app` **Full Disk Access** in System Settings → Privacy &
Security (note: ad-hoc signatures change on every rebuild, so that grant won't persist).

## How it works (implementation notes)

- **Agent app.** `setActivationPolicy(.accessory)` + `LSUIElement` keep it out of the Dock.
- **Server supervision.** `ServerController` spawns the server, auto-restarts it up to 5×
  if it exits unexpectedly, and detects `EADDRINUSE` to adopt an already-running server
  (shown as "Running (external)") instead of crash-looping.
- **Why node is launched via `/bin/sh -c '… & wait'`.** Spawning node directly with
  Foundation's `Process` (posix_spawn) from this AppKit app hangs node's V8/ESM startup.
  Launching it backgrounded under `/bin/sh` forces a real `fork()`, which starts cleanly.
- **Why shutdown uses SIGKILL.** The app blocks `SIGTERM` and posix_spawn passes that mask
  to the child, so `SIGTERM` never reaches node. The shell writes node's PID to a pidfile
  and `stop()` sends `SIGKILL` (which can't be blocked) to it directly.
- **Logs.** node's output goes to `~/Library/Logs/cc-sessions.log` (just a startup banner
  in normal operation).

## Limitations

- If the app is force-killed (not via Quit), the `node` child can be left orphaned still
  holding the port; the next launch detects this and shows "Running (external)".
- Start-at-Login relies on `SMAppService` (macOS 13+); with an ad-hoc signature it may not
  persist across rebuilds.
