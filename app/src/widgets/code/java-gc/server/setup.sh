#!/usr/bin/env bash
# Set up the trace server without Docker or sudo (RUNNER=bwrap).
#
# Needs: Linux with bwrap, systemd (user session) and node 18+.
# Does:  downloads JDK 25 into ./.jdk, compiles the runner into ./.build,
#        and installs + starts a systemd *user* service, java-trace.
# Rerun it after `git pull` to rebuild and restart.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cd "$here"

for c in bwrap systemd-run systemctl node curl tar; do
  command -v "$c" >/dev/null || { echo "missing: $c" >&2; exit 1; }
done

# --- JDK 25 (Eclipse Temurin), once ---
if [ ! -x .jdk/bin/java ]; then
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64|arm64) arch=aarch64 ;;
    *) echo "unsupported CPU: $(uname -m)" >&2; exit 1 ;;
  esac
  echo "Downloading JDK 25 ($arch)..."
  rm -rf .jdk && mkdir .jdk
  curl -fsSL "https://api.adoptium.net/v3/binary/latest/25/ga/linux/$arch/jdk/hotspot/normal/eclipse" \
    | tar xz -C .jdk --strip-components=1
fi
# sed reads all of it: head would exit early, and with pipefail java's SIGPIPE stops the script
.jdk/bin/java -version 2>&1 | sed -n 1p

# --- runner classes ---
rm -rf .build/runner && mkdir -p .build/runner  # .build/ also holds the unit file
.jdk/bin/javac -d .build/runner runner/Tracer.java runner/JvmTraceRunner.java runner/Sandbox.java

# --- settings file (kept across reruns) ---
if [ ! -f java-trace.env ]; then
  cat > java-trace.env <<'ENV'
# Settings for the java-trace service. Restart after editing:
#   systemctl --user restart java-trace
PORT=8787
# Comma-separated site origins allowed to call the API, or * for any
ALLOWED_ORIGINS=*
RATE_PER_MIN=12
MAX_CONCURRENT=3
# 1 if a proxy in front sets X-Forwarded-For (so rate limits see real IPs)
TRUST_PROXY=0
ENV
fi

# --- systemd user service ---
# The unit file lives in .build/ and is linked into systemd, rather than
# written to ~/.config/systemd/user, which this systemd may not search.
unit="$here/.build/java-trace.service"
cat > "$unit" <<UNIT
[Unit]
Description=Java trace server for the Java Garbage Collector Visualizer

[Service]
WorkingDirectory=$here
Environment=RUNNER=bwrap
Environment=JDK_HOME=$here/.jdk
Environment=RUNNER_CLASSPATH=$here/.build/runner
EnvironmentFile=$here/java-trace.env
ExecStart=$(command -v node) $here/api/server.mjs
Restart=on-failure

[Install]
WantedBy=default.target
UNIT

# Clear out an earlier install (including the old copy in ~/.config).
systemctl --user disable --quiet java-trace 2>/dev/null || true
rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/java-trace.service"
systemctl --user daemon-reload

if ! systemctl --user link "$unit" >/dev/null; then
  echo "systemd would not take the unit. Its search path:" >&2
  systemctl --user show -p UnitPath --value | tr ' ' '\n' >&2
  exit 1
fi
systemctl --user daemon-reload
systemctl --user enable --quiet java-trace
systemctl --user restart java-trace

# Keep user services running after you log out (allowed for your own account on most systems).
if loginctl enable-linger "$USER" 2>/dev/null; then
  echo "Linger on: the service keeps running after you log out."
else
  echo "Could not turn on linger: the service stops when you log out. Ask an admin to run: sudo loginctl enable-linger $USER"
fi

sleep 1
systemctl --user --no-pager --lines=3 status java-trace || true
echo
echo "Next: ./test.sh"
