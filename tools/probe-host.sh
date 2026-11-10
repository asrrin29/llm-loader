#!/usr/bin/env bash
# probe-host.sh - collect the facts about this host that llm-loader needs.
# It changes nothing. Run it on the host that runs the engines:
#   bash tools/probe-host.sh | tee llm-loader-host-probe.txt
# It prints no secrets. Keep the output out of git; it describes one machine.
set -u

sec() { printf '\n===== %s =====\n' "$1"; }
have() { command -v "$1" >/dev/null 2>&1; }
run() {  # run a command, print it, keep output short
  printf '$ %s\n' "$*"
  "$@" 2>&1 | head -40 || printf '(command failed)\n'
}

sec "os"
uname -a
[ -r /etc/os-release ] && sed -n '1,8p' /etc/os-release
printf 'systemd: '; (systemctl --version 2>/dev/null | head -1) || echo "(absent)"
printf 'running as: %s (uid %s)\n' "$(id -un)" "$(id -u)"
printf 'systemd running: '; (systemctl is-system-running 2>&1 | head -1) || true

sec "node"
# Whether a .ts file can be run here is the most important fact this script collects,
# because the entrypoint is TypeScript and a wrong assumption appears in the journal as
# ERR_UNKNOWN_FILE_EXTENSION.
#
# Do not reason from `node -v`. Whether type stripping is enabled by default is a property
# of the build, not of the version, so two nearby versions can behave differently. The test
# below is the only reliable signal, and it runs against every Node binary found, not only
# the one this shell resolves.
#
# A shell resolves `node` through PATH (nvm, asdf, apt, ~/.local/bin). A service receives a
# short restricted PATH. The binary in your terminal and the one a service runs can be
# different builds.
ts_support() {  # $1 = node binary; report how it can run a .ts file
  # MUST end in .ts: Node picks the loader from the extension, so a name like
  # .probe-ts-check.12345 is read as extension ".12345" and always fails, which
  # made this probe report a good Node as unable to load .ts at all.
  local f=/tmp/.probe-ts-check-$$.ts
  printf 'const n: number = 1\n' > "$f"
  if "$1" "$f" >/dev/null 2>&1; then echo "yes (no flag)"
  elif "$1" --experimental-strip-types "$f" >/dev/null 2>&1; then echo "only with --experimental-strip-types"
  else echo "NO - cannot load .ts at all"; fi
  rm -f "$f"
}

seen=""
for p in $(type -aP node 2>/dev/null) /usr/bin/node /usr/local/bin/node; do
  [ -x "$p" ] || continue
  case " $seen " in *" $p "*) continue ;; esac
  seen="$seen $p"
  printf 'node: %-34s %s\n' "$p" "$([ -n "${p:-}" ] && "$p" -p 'process.versions.node' 2>/dev/null || echo '(not runnable)')"
  printf '  can run .ts: %s\n' "$(ts_support "$p")"
done
[ -n "$seen" ] || echo "node: ABSENT - install Node 22.6+ before deploying"

printf '\nservice PATH systemd will use: %s\n' \
  "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
printf 'your shell PATH: %s\n' "$PATH"
# An nvm/asdf install is invisible to a service unless the unit names it absolutely.
for m in "$HOME/.nvm" "$HOME/.asdf" /opt/n; do
  [ -d "$m" ] && printf 'NOTE: %s exists - version-manager installs are NOT on the service PATH\n' "$m"
done

sec "gpu / rocm"
[ -e /dev/kfd ] && echo "/dev/kfd present (amdgpu)" || echo "/dev/kfd absent"
[ -d /dev/dri ] && ls /dev/dri 2>/dev/null | head -10 || echo "/dev/dri absent"
if have lspci; then run lspci -d 1002:  # AMD vendor id
else echo "lspci absent"; fi
for t in rocm-smi rocminfo nvidia-smi radeontop; do
  if have "$t"; then printf '\n--- %s ---\n' "$t"; "$t" 2>&1 | head -25; fi
done
for d in /opt/rocm /opt/rocm-*; do [ -d "$d" ] && echo "found $d"; done
[ -r /opt/rocm/.info/version ] && printf 'ROCm version: %s\n' "$(cat /opt/rocm/.info/version)"

sec "memory"
grep -E '^(MemTotal|MemAvailable|SwapTotal|HugePages_Total|Hugepagesize)' /proc/meminfo
printf 'cgroup memory limit: '; (cat /sys/fs/cgroup/memory.max 2>/dev/null || cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || echo "(none)")

sec "disks holding models"
df -h 2>/dev/null | awk 'NR==1 || /nvme|sd[a-z]|vd[a-z]|mnt|data/' | head -15

sec "listening ports of interest"
if have ss; then run ss -ltnp
elif have netstat; then run netstat -ltnp
else echo "no ss/netstat"; fi

sec "engine installs"
# Deliberately bounded searches; a broad find over / can take minutes.
roots=(/opt /srv /home /usr/local /data /mnt)
names=(-iname 'maya.sh' -o -iname 'maya.py' -o -iname 'strata' -o -iname 'strata.py'
       -o -iname 'strata-*.json' -o -iname 'maya-*.json' -o -iname 'project-maya' -o -iname 'Strata')
for r in "${roots[@]}"; do
  [ -d "$r" ] || continue
  find "$r" -maxdepth 5 \( "${names[@]}" \) -printf '%y %p\n' 2>/dev/null | head -20
done

sec "engine config: port / host / api-key lines"
for f in $(find /opt /srv /home /usr/local /data /mnt -maxdepth 6 \
             \( -iname 'strata-*.json' -o -iname 'maya-*.json' \) 2>/dev/null | head -8); do
  printf '\n--- %s ---\n' "$f"
  grep -nE '"?(port|host|api_key|lazy_load|idle_unload_s|min_free_vram_mib|before_load|aliases)"?' "$f" 2>/dev/null | head -20
done

sec "existing systemd units mentioning the engines"
sysstate="$(systemctl is-system-running 2>&1 | head -1 || true)"
printf 'systemd state: %s\n' "$sysstate"
# 'degraded' exits non-zero but is still a usable manager - only offline/unknown is not.
if have systemctl && ! printf '%s' "$sysstate" | grep -qiE 'offline|unknown|could not'; then
  systemctl list-unit-files --no-pager 2>/dev/null | grep -iE 'strata|maya|llm' || echo "(no matching units)"
  systemctl list-units --no-pager --all 2>/dev/null | grep -iE 'strata|maya|llm' || echo "(no loaded units)"
else
  echo "systemd not usable here"
fi

sec "live control endpoints (only for ports actually listening)"
ports=$( (ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null) | grep -oE '[:.](8123|8124|8125|8126|8080)\b' | tr -d '.:' | sort -u)
[ -z "$ports" ] && echo "(none of 8080/8123-8126 are listening - engines are not running)"
have curl || { echo "curl absent; skipping endpoint probes"; exit 0; }
for p in ${ports:-}; do
  for ep in /health /v1/models /props /status; do
    printf '\n$ curl -sS http://127.0.0.1:%s%s\n' "$p" "$ep"
    curl -sS --max-time 5 "http://127.0.0.1:$p$ep" 2>&1 | head -c 900; echo
  done
done

sec "web UI: what a browser would load, and whether a base path is configurable"
# Root passthrough works only if the UI uses root-relative assets and does not pin its own Origin.
# A base-path option in an engine config would make prefix mounting viable instead.
for p in ${ports:-}; do
  for ep in / /dashboard /ui /static /index.html; do
    printf '\n$ curl -sS -D- -o /dev/null http://127.0.0.1:%s%s\n' "$p" "$ep"
    curl -sS --max-time 5 -D- -o /dev/null "http://127.0.0.1:$p$ep" 2>&1 | head -12
  done
  # Whether the loader can add its controls to this page. The loader edits an HTML
  # body that is a document and is decodable; these are the same three facts it
  # checks, so a "no" here explains missing buttons without reading the source.
  printf '\n--- can the loader edit the page served at / on %s? ---\n' "$p"
  hdrs=$(curl -sS --max-time 5 -o /dev/null -D- "http://127.0.0.1:$p/" 2>/dev/null)
  ctype=$(printf '%s' "$hdrs" | tr -d '\r' | awk 'BEGIN{IGNORECASE=1}/^content-type:/{sub(/^[^:]*: /,"");print;exit}')
  cenc=$(printf '%s' "$hdrs" | tr -d '\r' | awk 'BEGIN{IGNORECASE=1}/^content-encoding:/{sub(/^[^:]*: /,"");print;exit}')
  status=$(printf '%s' "$hdrs" | awk 'NR==1{print $2}')
  printf 'status=%s content-type=%s content-encoding=%s\n' "${status:-none}" "${ctype:-none}" "${cenc:-none}"
  case " $cenc " in
    *" "*|*" gzip "*|*" x-gzip "*|*" deflate "*|*" br "*) enc_ok="yes" ;;
    *) enc_ok="no (loader cannot decode this encoding)" ;;
  esac
  # The closing tag is looked for in the decoded body. A compressed page's raw
  # bytes contain no tags at all, so checking them unanswered would report "no"
  # for every page that is actually editable.
  body=$(curl -sS --max-time 5 --compressed "http://127.0.0.1:$p/" 2>/dev/null)
  case "$body" in *"</body"*|*"</BODY"*|*"</html"*|*"</HTML"*) end_ok="yes" ;; *) end_ok="no (no closing body or html tag)" ;; esac
  printf 'html=%s decodable=%s has-closing-tag=%s\n' "$(case "$ctype" in text/html*) echo yes ;; *) echo no ;; esac)" "$enc_ok" "$end_ok"
  # Absolute asset references in the served HTML are the thing that breaks prefix mounting.
  printf '\n--- root-relative refs in HTML served at / on %s ---\n' "$p"
  curl -sS --max-time 5 "http://127.0.0.1:$p/" 2>/dev/null \
    | grep -oE '(src|href)="[^"]*"' | grep -E '="/' | head -15
  # WebSocket upgrade support: 101 = yes, 400/404 = the dashboard probably polls instead.
  printf '\n--- WS upgrade probe on %s ---\n' "$p"
  curl -sS --max-time 5 -o /dev/null -D- -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
    -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
    "http://127.0.0.1:$p/ws" 2>&1 | head -4
  curl -sS --max-time 5 -o /dev/null -D- -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
    -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
    "http://127.0.0.1:$p/" 2>&1 | head -4
done
printf '\n--- base-path / mount-prefix keys in engine configs ---\n'
for f in $(find /home /opt /srv /mnt -maxdepth 6 \( -iname 'strata-*.json' -o -iname 'maya-*.json' \) 2>/dev/null | head -8); do
  printf '%s: ' "$f"
  grep -oE '"(base_path|base_path_url|root_path|mount_path|prefix|url_prefix|static_path|webui|dashboard)"' "$f" 2>/dev/null | sort -u | tr '\n' ' '
  echo '(none found = no base-path option in this file)'
done

sec "how the engines are actually launched today"
# The real launch command line is the single most useful fact here.
for pid in $(pgrep -f 'strata|maya' 2>/dev/null | head -6); do
  printf '\n--- pid %s ---\n' "$pid"
  tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null; echo
  printf 'cwd: %s\n' "$(readlink "/proc/$pid/cwd" 2>/dev/null || echo unknown)"
done
[ -z "$(pgrep -f 'strata|maya' 2>/dev/null)" ] && echo "(no strata/maya processes running)"

sec "done"
echo "paste this whole output back into the chat"
