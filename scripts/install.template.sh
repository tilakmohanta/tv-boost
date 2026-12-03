#!/data/data/com.termux/files/usr/bin/bash
# TV Boost installer for Termux (Android). Paste into Termux:
#   curl -fsSL <url-of-this-file> | bash
set -e

if [[ "$PREFIX" != *com.termux* ]]; then
  echo "❌ Run this inside the Termux app on Android."; exit 1
fi

echo ""
echo "📺 Installing TV Boost… (first time takes 1-3 minutes)"
echo ""
pkg install -y nodejs-lts android-tools termux-tools </dev/null

DEST="$HOME/tv-boost"
rm -rf "$DEST" && mkdir -p "$DEST"
base64 -d <<'__TVBOOST_PAYLOAD__' | tar -xz -C "$DEST"
@@PAYLOAD@@
__TVBOOST_PAYLOAD__

# `tvboost` command
cat > "$PREFIX/bin/tvboost" <<'LAUNCH'
#!/data/data/com.termux/files/usr/bin/bash
termux-wake-lock 2>/dev/null || true
exec node "$HOME/tv-boost/bridge/server.js" "$@"
LAUNCH
chmod +x "$PREFIX/bin/tvboost"

# Optional Termux:Widget home-screen shortcut
mkdir -p "$HOME/.shortcuts" && printf '#!/data/data/com.termux/files/usr/bin/bash\ntvboost\n' > "$HOME/.shortcuts/TV Boost" && chmod +x "$HOME/.shortcuts/TV Boost"

# Start automatically whenever Termux is opened
if ! grep -q "TV_BOOST_AUTOSTART" "$HOME/.bashrc" 2>/dev/null; then
  cat >> "$HOME/.bashrc" <<'RC'
# TV_BOOST_AUTOSTART: remove these lines to stop TV Boost starting with Termux
[ -z "$TVBOOST_STARTED" ] && export TVBOOST_STARTED=1 && tvboost
RC
fi

echo ""
echo "✅ Installed (@@VERSION@@). Starting TV Boost…"
echo "   Next time: just open Termux. In Chrome, use ⋮ → 'Add to Home screen' to install the app."
echo ""
exec tvboost
