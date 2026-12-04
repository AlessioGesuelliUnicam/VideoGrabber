#!/bin/bash
# Video Grabber — installazione del Native Messaging Host su macOS
# Uso:  cd VideoGrabber && ./install.sh
set -euo pipefail

HOST_NAME="com.alessio.videograbber"
EXT_ID="iehdlajlnmbecoocpoidjghbdmdngmbc"   # fisso grazie alla "key" nel manifest dell'estensione
SRC_DIR="$(cd "$(dirname "$0")" && pwd)"
INSTALL_DIR="$HOME/.local/share/videograbber"  # percorso senza spazi, più sicuro per Chrome

bold() { printf "\033[1m%s\033[0m\n" "$*"; }
ok()   { printf "  \033[32m✓\033[0m %s\n" "$*"; }
warn() { printf "  \033[33m!\033[0m %s\n" "$*"; }
fail() { printf "  \033[31m✗\033[0m %s\n" "$*"; exit 1; }

[[ "$(uname)" == "Darwin" ]] || fail "Questo script è pensato per macOS."

bold "1/4  Dipendenze (Homebrew, ffmpeg, yt-dlp)"
BREW=""
for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do [[ -x "$b" ]] && BREW="$b" && break; done
if [[ -z "$BREW" ]]; then
  warn "Homebrew non trovato. Installalo con:"
  echo '     /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"'
  fail "poi rilancia ./install.sh"
fi
ok "Homebrew: $BREW"

for pkg in ffmpeg yt-dlp; do
  if "$BREW" list --formula "$pkg" >/dev/null 2>&1; then
    ok "$pkg già installato"
  else
    echo "  → installo $pkg…"
    "$BREW" install "$pkg"
    ok "$pkg installato"
  fi
done

bold "2/4  Python"
PYTHON=""
for p in "$(dirname "$BREW")/python3" /usr/local/bin/python3 /usr/bin/python3; do
  if [[ -x "$p" ]] && "$p" -c 'import sys; assert sys.version_info >= (3, 8)' >/dev/null 2>&1; then
    PYTHON="$p"; break
  fi
done
if [[ -z "$PYTHON" ]]; then
  echo "  → installo python…"
  "$BREW" install python
  PYTHON="$(dirname "$BREW")/python3"
fi
ok "Python: $PYTHON ($("$PYTHON" --version 2>&1))"

bold "3/4  Native Messaging Host"
mkdir -p "$INSTALL_DIR"
cp "$SRC_DIR/host/videograbber_host.py" "$INSTALL_DIR/videograbber_host.py"
cat > "$INSTALL_DIR/run_host.sh" <<EOF
#!/bin/bash
# avviato da Chrome: usa sempre lo stesso Python trovato all'installazione
exec "$PYTHON" "$INSTALL_DIR/videograbber_host.py" "\$@"
EOF
chmod 755 "$INSTALL_DIR/run_host.sh" "$INSTALL_DIR/videograbber_host.py"
xattr -dr com.apple.quarantine "$INSTALL_DIR" 2>/dev/null || true
ok "Host copiato in $INSTALL_DIR"

MANIFEST=$(cat <<EOF
{
  "name": "$HOST_NAME",
  "description": "Video Grabber native host (ffmpeg / yt-dlp)",
  "path": "$INSTALL_DIR/run_host.sh",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXT_ID/"]
}
EOF
)

AS="$HOME/Library/Application Support"
# Chrome sempre; gli altri browser Chromium solo se presenti
TARGETS=("$AS/Google/Chrome")
for d in "$AS/Google/Chrome Beta" "$AS/Google/Chrome Canary" "$AS/Chromium" \
         "$AS/BraveSoftware/Brave-Browser" "$AS/Microsoft Edge" "$AS/Vivaldi" "$AS/Arc/User Data"; do
  [[ -d "$d" ]] && TARGETS+=("$d")
done
for t in "${TARGETS[@]}"; do
  mkdir -p "$t/NativeMessagingHosts"
  printf '%s\n' "$MANIFEST" > "$t/NativeMessagingHosts/$HOST_NAME.json"
  ok "Registrato per: ${t#$AS/}"
done

bold "4/4  Test dell'host"
RESULT=$("$PYTHON" - "$INSTALL_DIR/run_host.sh" <<'PY'
import json, struct, subprocess, sys
p = subprocess.Popen([sys.argv[1]], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
d = json.dumps({"cmd": "ping"}).encode()
p.stdin.write(struct.pack("<I", len(d)) + d); p.stdin.flush()
n = struct.unpack("<I", p.stdout.read(4))[0]
r = json.loads(p.stdout.read(n))
p.stdin.close(); p.wait(timeout=5)
print("ffmpeg:", r.get("ffmpeg") or "NON TROVATO")
print("yt-dlp:", r.get("ytdlp") or "NON TROVATO", r.get("ytdlpVersion", ""))
PY
) || fail "L'host non risponde. Guarda ~/Library/Logs/VideoGrabber/host.log"
echo "$RESULT" | sed 's/^/  /'
ok "Host funzionante"

echo
bold "Fatto. Ultimo passo, in Chrome:"
echo "  1. Apri chrome://extensions"
echo "  2. Attiva 'Modalità sviluppatore' (in alto a destra)"
echo "  3. 'Carica estensione non pacchettizzata' → scegli la cartella:"
echo "       $SRC_DIR/extension"
echo "  4. Fissa l'icona di Video Grabber nella barra (icona del puzzle → spillo)"
echo
echo "  Non spostare né cancellare la cartella VideoGrabber dopo averla caricata in Chrome."
echo "  ID atteso dell'estensione: $EXT_ID"
