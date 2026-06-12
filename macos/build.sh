#!/usr/bin/env bash
# Build the cc-sessions menu bar app: compile menubar.swift with swiftc and wrap
# it in a minimal .app bundle. No Xcode project, no Swift packages.
#
#   ./build.sh                 # → macos/cc-sessions.app
#   PORT=5000 ./build.sh       # bake a different default port
#   CC_SESSIONS_NODE=/path ./build.sh   # bake a specific node binary
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"

SERVER_SRC="${CC_SESSIONS_SERVER:-$REPO/server.mjs}"
NODE_PATH="${CC_SESSIONS_NODE:-$(command -v node || true)}"
APP_PORT="${PORT:-4747}"

APP_NAME="cc-sessions"
APP="$HERE/$APP_NAME.app"
MACOS_DIR="$APP/Contents/MacOS"
BIN="$MACOS_DIR/$APP_NAME"

if ! command -v swiftc >/dev/null 2>&1; then
  echo "error: swiftc not found. Install the Command Line Tools:  xcode-select --install" >&2
  exit 1
fi
if [ ! -f "$SERVER_SRC" ]; then
  echo "error: server.mjs not found at $SERVER_SRC" >&2
  exit 1
fi
if [ -z "$NODE_PATH" ]; then
  echo "warning: 'node' not found on PATH; the app will probe common locations at runtime." >&2
fi

# macOS TCC makes file reads under ~/Documents, ~/Desktop and ~/Downloads HANG (not deny) for
# this ad-hoc-signed background app's node child — so node would block forever reading server.mjs.
# If the repo lives in one of those, install a runnable copy somewhere non-protected and run that.
SERVER_DIR="$(cd "$(dirname "$SERVER_SRC")" && pwd)"
SERVER_PATH="$SERVER_SRC"
case "$SERVER_DIR/" in
  "$HOME/Documents/"*|"$HOME/Desktop/"*|"$HOME/Downloads/"*)
    if [ ! -d "$SERVER_DIR/public" ]; then
      echo "error: $SERVER_DIR/public not found — the app can't serve the UI without it" >&2
      exit 1
    fi
    INSTALL="$HOME/Library/Application Support/cc-sessions"
    mkdir -p "$INSTALL"
    cp "$SERVER_SRC" "$INSTALL/server.mjs"
    rm -rf "$INSTALL/public"
    cp -R "$SERVER_DIR/public" "$INSTALL/public"
    SERVER_PATH="$INSTALL/server.mjs"
    ;;
esac

echo "repo:    $REPO"
echo "server:  $SERVER_PATH"
[ "$SERVER_PATH" != "$SERVER_SRC" ] && echo "         (installed copy of $SERVER_SRC — re-run build.sh to refresh after edits)"
echo "node:    ${NODE_PATH:-<runtime-probe>}"
echo "port:    $APP_PORT"

rm -rf "$APP"
mkdir -p "$MACOS_DIR"

# escape XML metacharacters so a path containing & < > can't corrupt the plist
xml_escape() { printf '%s' "$1" | sed 's/&/\&amp;/g; s/</\&lt;/g; s/>/\&gt;/g'; }
SERVER_PATH_X="$(xml_escape "$SERVER_PATH")"
NODE_PATH_X="$(xml_escape "$NODE_PATH")"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>$APP_NAME</string>
  <key>CFBundleDisplayName</key><string>cc-sessions</string>
  <key>CFBundleIdentifier</key><string>dev.ccsessions.menubar</string>
  <key>CFBundleExecutable</key><string>$APP_NAME</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>CCServerPath</key><string>$SERVER_PATH_X</string>
  <key>CCNodePath</key><string>$NODE_PATH_X</string>
  <key>CCPort</key><string>$APP_PORT</string>
</dict>
</plist>
PLIST

if command -v plutil >/dev/null 2>&1 && ! plutil -lint "$APP/Contents/Info.plist" >/dev/null 2>&1; then
  echo "error: generated Info.plist is malformed (check for unusual characters in the paths)" >&2
  exit 1
fi

echo "compiling…"
swiftc -O -framework Cocoa -o "$BIN" "$HERE/menubar.swift"

# ad-hoc sign so the menu bar app and the Start-at-Login login item behave
if ! codesign --force --sign - "$APP" >/dev/null 2>&1; then
  echo "warning: ad-hoc codesign failed (Start-at-Login may not persist)" >&2
fi

echo
echo "built:  $APP"
echo "run:    open \"$APP\""
