#!/usr/bin/env bash
# Run muse2gate (github.com/h4rcakedv/muse2gate) on this server, so the agent can use your own Muse account
# as one of its AI models. It listens on 127.0.0.1:8080 only: nothing is opened to the internet.
#   bash deploy/setup-muse.sh            install or update, then print the API key
#   bash deploy/setup-muse.sh key        print the API key and admin token again
#   bash deploy/setup-muse.sh status     is it running?
#   bash deploy/setup-muse.sh logs       its recent log
#   bash deploy/setup-muse.sh stop       stop it (the agent then uses your other models)
#   bash deploy/setup-muse.sh rotate     new admin token and API key (keeps the Muse sign-in)
#   bash deploy/setup-muse.sh console-on   open the sign-in page on https://muse.<your address> for a while
#   bash deploy/setup-muse.sh console-off  close it again
#   bash deploy/setup-muse.sh cookie     sign in by pasting the hatch_sess cookie from muse.ai (no server browser)
#   bash deploy/setup-muse.sh test       ask Muse one short question
#   bash deploy/setup-muse.sh diagnose   why Muse refuses a cookie (the cookie is not shown)
# muse2gate is unofficial: it can stop working when Muse changes. Keep at least one other model in the agent.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

DIR="${MUSE_DIR:-/opt/muse2gate}"
step() { printf '\n==> %s\n' "$*"; }
compose() { (cd "$DIR" && sudo docker compose "$@"); }
show_key() {
  local key admin
  key="$(sudo grep -E '^API_KEYS=' "$DIR/.env" | cut -d= -f2-)"
  admin="$(sudo grep -E '^ADMIN_TOKEN=' "$DIR/.env" | cut -d= -f2-)"
  cat <<EOF

------------------------------------------------------------------
 In the agent: AI models -> Add a model -> "Muse (muse2gate)"
   API key:  $key
   Model:    muse-ephemeral   (base URL is filled in: http://127.0.0.1:8080/v1)

 Sign in to Muse once (from your own computer):
   1. ssh -L 8080:127.0.0.1:8080 $(id -un)@<this server's IP>
   2. Open http://localhost:8080/cookie in your browser
   3. Admin token: $admin
   4. Connect your Muse account in the window that opens there.
 Keep both values secret. Full guide: deploy/MUSE.md
------------------------------------------------------------------
EOF
}

case "${1:-install}" in
  key) show_key; exit 0 ;;
  status) compose ps; curl -s -o /dev/null -w 'API answers with HTTP %{http_code}\n' http://127.0.0.1:8080/v1/models || echo 'API not reachable'; exit 0 ;;
  logs) compose logs --tail 80 muse-connect; exit 0 ;;
  stop) compose stop; echo 'Stopped. The agent now uses your other models.'; exit 0 ;;
  rotate)
    # New admin token and API key (for example after they were shown to someone). The Muse sign-in is kept.
    sudo sed -i "s|^ADMIN_TOKEN=.*|ADMIN_TOKEN=$(openssl rand -hex 24)|; s|^API_KEYS=.*|API_KEYS=m2g-$(openssl rand -hex 20)|" "$DIR/.env"
    compose up -d --no-build --force-recreate muse-connect
    echo 'New token and key made. Put the new API key in the agent: AI models -> Muse -> Edit.'
    show_key; exit 0 ;;
  console-on)
    # The sign-in page on https://muse.<your agent's address>, for a few minutes, when an SSH tunnel is not possible.
    # Two locks: a browser password (asked by Caddy) and muse2gate's admin token.
    domain="$(awk '/^[^ \t#{}][^ \t]* *\{/ && $1 !~ /^muse\./ {print $1; exit}' /etc/caddy/Caddyfile 2>/dev/null)"
    [[ -n "$domain" ]] || { echo "No HTTPS address found in /etc/caddy/Caddyfile. Run deploy/setup-server.sh first."; exit 1; }
    pass="$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-20)"
    hash="$(caddy hash-password --plaintext "$pass")"
    auth="basic_auth"; caddy version | grep -Eq '^v2\.[0-7]\.' && auth="basicauth"
    sudo sed -i '/# muse-console start/,/# muse-console end/d' /etc/caddy/Caddyfile
    printf '\n# muse-console start\nmuse.%s {\n\t%s {\n\t\tmuse %s\n\t}\n\treverse_proxy 127.0.0.1:8080\n}\n# muse-console end\n' "$domain" "$auth" "$hash" | sudo tee -a /etc/caddy/Caddyfile >/dev/null
    sudo sed -i 's|^MUSE_BROWSER_ALLOW_REMOTE_HTTP=.*|MUSE_BROWSER_ALLOW_REMOTE_HTTP=true|' "$DIR/.env"
    sudo grep -q '^FORWARDED_ALLOW_IPS=' "$DIR/.env" || echo 'FORWARDED_ALLOW_IPS=*' | sudo tee -a "$DIR/.env" >/dev/null
    sudo systemctl reload caddy
    compose up -d --no-build muse-browser
    compose up -d --no-build --force-recreate muse-connect
    admin="$(sudo grep -E '^ADMIN_TOKEN=' "$DIR/.env" | cut -d= -f2-)"
    printf '\n------------------------------------------------------------------\n'
    printf ' Open:  https://muse.%s/cookie\n        (the first visit can take a minute: its certificate is being made)\n' "$domain"
    printf ' Browser login:  user  muse   password  %s\n' "$pass"
    printf ' Then the admin token:  %s\n' "$admin"
    printf ' Sign in to Muse there. When done, close it again:\n   bash deploy/setup-muse.sh console-off\n'
    printf '------------------------------------------------------------------\n'
    exit 0 ;;
  console-off)
    sudo sed -i '/# muse-console start/,/# muse-console end/d' /etc/caddy/Caddyfile
    sudo systemctl reload caddy
    sudo sed -i 's|^MUSE_BROWSER_ALLOW_REMOTE_HTTP=.*|MUSE_BROWSER_ALLOW_REMOTE_HTTP=false|' "$DIR/.env"
    compose up -d --no-build --force-recreate muse-connect
    compose stop muse-browser
    echo 'Sign-in page closed and the sign-in browser stopped (memory freed). The agent keeps using Muse.'
    exit 0 ;;
  cookie)
    # Sign in without the server browser: sign in to muse.ai in your own browser, copy its "hatch_sess" cookie,
    # and paste it here. It is not shown on screen and not stored anywhere but muse2gate's own data.
    echo "Paste the value of the hatch_sess cookie from muse.ai (nothing shows while you paste), then press Enter:"
    IFS= read -rs val; echo
    [[ -n "$val" ]] || { echo "Nothing pasted."; exit 1; }
    admin="$(sudo grep -E '^ADMIN_TOKEN=' "$DIR/.env" | cut -d= -f2-)"
    printf '%s' "$val" | python3 -c 'import json,sys
v=sys.stdin.read().strip()
if not (v.startswith("{") or v.lower().startswith("cookie:") or "hatch_sess=" in v): v="hatch_sess="+v
print(json.dumps({"cookie": v}))' | curl -s -m 60 -X POST http://127.0.0.1:8080/api/cookie \
      -H "Authorization: Bearer $admin" -H 'Content-Type: application/json' --data-binary @- | head -c 300; echo
    unset val
    exec bash "$0" test ;;
  test)
    key="$(sudo grep -E '^API_KEYS=' "$DIR/.env" | cut -d= -f2- | cut -d, -f1)"
    echo "Asking Muse one short question (can take up to a minute)…"
    out="$(curl -s -m 90 http://127.0.0.1:8080/v1/chat/completions -H "Authorization: Bearer $key" -H 'Content-Type: application/json' \
      -d '{"model":"muse-ephemeral","messages":[{"role":"user","content":"Reply with one word: hello"}]}')"
    if printf '%s' "$out" | grep -q '"content"'; then echo "Muse works. Its answer: $(printf '%s' "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["choices"][0]["message"]["content"][:200])' 2>/dev/null)"
    else echo "Not working yet: $(printf '%s' "$out" | head -c 300)"; fi
    exit 0 ;;
  diagnose)
    # Why does Muse refuse the cookie? Opens the Muse connection directly and prints the real reason (cookie hidden).
    echo "Paste the hatch_sess cookie value again (nothing shows), then press Enter:"
    IFS= read -rs val; echo
    [[ -n "$val" ]] || { echo "Nothing pasted."; exit 1; }
    printf '%s' "$val" | sudo docker exec -i muse2gate-muse-connect-1 python -c '
import re, sys
from muse_cli import gateway as sdk
c = sys.stdin.read().strip()
if c.lower().startswith("cookie:"): c = c[7:].strip()
if "hatch_sess=" not in c: c = "hatch_sess=" + c
print("Cookie length:", len(c), "characters")
try:
    gw = sdk.Gateway(c)
    print("OK: Muse accepted it. Workspace:", gw.vm_id)
    gw.close()
except Exception as e:
    msg = re.sub(r"(hatch_sess=|token=|Bearer )[^;&\s\"]+", r"\1***", str(e))
    print("Refused:", type(e).__name__, "|", msg[:600])
'
    unset val
    exit 0 ;;
  wake)
    # Muse says "VM unavailable": the cookie is fine but your Muse workspace is asleep. Muse hides the
    # workspace id while it sleeps, so open muse.ai and send Muse one message; this waits until the workspace
    # answers (up to about 3 minutes), then saves the cookie in muse2gate and tests it.
    echo "First open muse.ai in your browser and send Muse any message (for example: hi). Keep that tab open."
    echo "Paste the hatch_sess cookie value again (nothing shows), then press Enter:"
    IFS= read -rs val; echo
    [[ -n "$val" ]] || { echo "Nothing pasted."; exit 1; }
    if printf '%s' "$val" | sudo docker exec -i -e MUSE_VM_ID="${MUSE_VM_ID:-}" muse2gate-muse-connect-1 python -c '
import re, sys, time
from muse_cli import gateway as sdk
c = sys.stdin.read().strip()
if c.lower().startswith("cookie:"): c = c[7:].strip()
if "hatch_sess=" not in c: c = "hatch_sess=" + c
hide = lambda e: re.sub(r"(hatch_sess=|token=|Bearer )[^;&\s\"]+", r"\1***", str(e))[:400]
import os
vm = os.environ.get("MUSE_VM_ID") or None
for n in range(12):
    try:
        gw = sdk.Gateway(c); print("Workspace is awake:", gw.vm_id); gw.close(); sys.exit(0)
    except sdk.AuthError as e:
        print("Cookie refused:", hide(e)); sys.exit(2)
    except Exception as e:
        print("Try", n + 1, "of 12: still asleep,", type(e).__name__)
    if vm:   # only when the workspace id is known (Muse hides it while the workspace is down)
        try:
            status, body = sdk.wake_vm(c, sdk.fetch_access_token(c), vm, retry_count=n)
            print("  Wake request sent, Muse answered", status)
        except Exception as e:
            print("  Wake request failed:", type(e).__name__, hide(e))
    time.sleep(15)
print("Still asleep after about 3 minutes. Open muse.ai in your browser, send Muse one message, then run this again.")
sys.exit(1)
'; then
      admin="$(sudo grep -E '^ADMIN_TOKEN=' "$DIR/.env" | cut -d= -f2-)"
      echo "Saving the cookie in muse2gate…"
      printf '%s' "$val" | python3 -c 'import json,sys
v=sys.stdin.read().strip()
if not (v.startswith("{") or v.lower().startswith("cookie:") or "hatch_sess=" in v): v="hatch_sess="+v
print(json.dumps({"cookie": v}))' | curl -s -m 60 -X POST http://127.0.0.1:8080/api/cookie \
        -H "Authorization: Bearer $admin" -H 'Content-Type: application/json' --data-binary @- | head -c 300; echo
      unset val
      exec bash "$0" test
    fi
    unset val
    exit 1 ;;
  uninstall)
    # Removes muse2gate completely: its containers, images, data, the sign-in page and Docker itself
    # (the agent does not use Docker). The swap file stays: it only uses disk and helps a small server.
    echo "This removes Muse (muse2gate), its saved login and Docker from this server. The agent is not touched."
    read -rp "Type haan to continue: " ok
    [[ "$ok" == "haan" ]] || { echo "Nothing removed."; exit 1; }
    if [[ -d "$DIR" ]] && command -v docker >/dev/null; then
      step "Removing the Muse containers and images"
      compose down --rmi all -v --remove-orphans || true
    fi
    if [[ -f /etc/caddy/Caddyfile ]] && grep -q '# muse-console start' /etc/caddy/Caddyfile; then
      sudo sed -i '/# muse-console start/,/# muse-console end/d' /etc/caddy/Caddyfile
      sudo systemctl reload caddy
    fi
    step "Removing the muse2gate folder"
    sudo rm -rf "$DIR"
    if command -v docker >/dev/null; then
      step "Removing Docker"
      sudo docker system prune -af --volumes >/dev/null 2>&1 || true
      sudo systemctl disable --now docker.socket docker containerd >/dev/null 2>&1 || true
      sudo apt-get purge -y -qq docker.io docker-compose-v2 docker-compose-plugin containerd runc >/dev/null 2>&1 || true
      sudo apt-get autoremove -y -qq >/dev/null 2>&1 || true
      sudo rm -rf /var/lib/docker /var/lib/containerd
    fi
    step "Done. Memory now"
    free -h
    echo "Muse is removed. If you added \"Muse (muse2gate)\" in AI models, delete it there too."
    exit 0 ;;
  install) ;;
  *) echo "Unknown command: $1 (use: install, key, status, logs, stop, rotate, console-on, console-off, cookie, test, diagnose, wake, uninstall)"; exit 1 ;;
esac

step "Swap: the sign-in browser needs memory"
ram_mb="$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)"
if [[ "$ram_mb" -lt 4000 ]] && ! swapon --show | grep -q .; then
  sudo fallocate -l 3G /swapfile-muse || sudo dd if=/dev/zero of=/swapfile-muse bs=1M count=3072
  sudo chmod 600 /swapfile-muse && sudo mkswap /swapfile-muse >/dev/null && sudo swapon /swapfile-muse
  grep -q '^/swapfile-muse ' /etc/fstab || echo '/swapfile-muse none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
  echo "Added 3 GB swap (RAM is ${ram_mb} MB)."
else
  echo "RAM ${ram_mb} MB; swap already on or not needed."
fi
if [[ "$ram_mb" -lt 1500 ]]; then
  echo "Note: this server has ${ram_mb} MB RAM. Signing in starts a browser that needs about 1.5 GB; it may be slow."
  echo "After signing in, 'sudo docker compose -f $DIR/docker-compose.yml stop muse-browser' frees that memory."
fi

step "Docker"
if ! command -v docker >/dev/null; then
  sudo apt-get update -qq
  sudo apt-get install -y -qq docker.io
fi
if ! sudo docker compose version >/dev/null 2>&1; then
  sudo apt-get install -y -qq docker-compose-v2 2>/dev/null || sudo apt-get install -y -qq docker-compose-plugin
fi
sudo systemctl enable --now docker >/dev/null

step "muse2gate code"
if [[ -d "$DIR/.git" ]]; then
  sudo git -C "$DIR" checkout -q -- Dockerfile   # undo our one-word change before updating
  sudo git -C "$DIR" pull -q --ff-only
else
  sudo git clone -q https://github.com/h4rcakedv/muse2gate.git "$DIR"
fi
# Their ready-made image is not public, so it is built here. Their lock file can lag behind their code
# ("Missing workspace member"), which stops a --frozen install: install from pyproject.toml instead.
sudo sed -i 's/uv sync --frozen /uv sync /g' "$DIR/Dockerfile"

step "Settings (.env)"
if [[ ! -f "$DIR/.env" ]]; then
  sudo cp "$DIR/.env.example" "$DIR/.env"
  set_env() { sudo sed -i "s|^$1=.*|$1=$2|" "$DIR/.env"; sudo grep -q "^$1=" "$DIR/.env" || echo "$1=$2" | sudo tee -a "$DIR/.env" >/dev/null; }
  set_env ADMIN_TOKEN "$(openssl rand -hex 24)"
  set_env API_KEYS "m2g-$(openssl rand -hex 20)"
  # Only this server can reach it; the agent calls it on 127.0.0.1.
  set_env MUSE_CONNECT_HOST_PORT "127.0.0.1:8080"
  # Each request stands alone: customer chats never pile up in your Muse account and never mix.
  set_env API_DEFAULT_MODE ephemeral
  set_env API_MAX_CONCURRENCY 4
  set_env API_RATE_LIMIT_PER_MIN 60
  set_env MUSE2GATE_LANGUAGE en
  sudo chmod 600 "$DIR/.env"
  echo "Made $DIR/.env with a new admin token and API key."
else
  echo "Keeping the existing $DIR/.env."
fi

step "Build and start (the first build takes 10-30 minutes)"
# The sign-in browser comes ready-made; muse2gate itself is built here (10-30 minutes on a small server, once).
compose pull -q muse-browser || true
compose build muse-connect
# The program runs as user 10001 inside its container: its data folder must belong to that user.
sudo mkdir -p "$DIR/data" && sudo chown -R 10001:10001 "$DIR/data"
compose up -d --no-build
for _ in $(seq 1 30); do curl -s -o /dev/null http://127.0.0.1:8080/v1/models && break; sleep 2; done
compose ps
show_key
