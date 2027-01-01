#!/usr/bin/env bash
# 컨테이너 안에서만 쓴다. 화면과 창 관리자를 띄우고 받은 인수로 드라이버 시험을 실행한다.
# 첫 인수가 --이면 그 뒤의 명령을 같은 화면에서 실행한다.
# DESKTOP이 있으면 Xvfb와 openbox 대신 Xorg와 XFCE 세션을 쓴다.
set -euo pipefail
[ -f /.dockerenv ] || { echo '컨테이너 안에서만 실행합니다.' >&2; exit 2; }

export DISPLAY=:99 XDG_SESSION_TYPE=x11
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export XAUTHORITY="$XDG_RUNTIME_DIR/xauthority"
touch "$XAUTHORITY"
xauth -q add "$DISPLAY" . "$(mcookie)"
if [ -n "${DESKTOP:-}" ]; then
  export XDG_CURRENT_DESKTOP=XFCE GTK_MODULES=gail:atk-bridge
  /usr/lib/xorg/Xorg "$DISPLAY" -config /etc/X11/trial.conf -noreset -nolisten tcp -auth "$XAUTHORITY" \
    -logfile /tmp/xorg.log >/dev/null 2>&1 &
else
  Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp -auth "$XAUTHORITY" >/dev/null 2>&1 &
fi
for _ in $(seq 100); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.1; done
xdpyinfo >/dev/null

if [ "${1:-}" = '--' ]; then
  shift
else
  set -- npm run --silent spike:driver -- --virtual "$@"
fi
if [ -z "${DESKTOP:-}" ]; then
  exec dbus-run-session -- bash -c 'openbox >/dev/null 2>&1 & sleep 1; "$@"' bash "$@"
fi
exec dbus-run-session -- bash -c '
  xfce4-session >/dev/null 2>&1 &
  for _ in $(seq 100); do wmctrl -m >/dev/null 2>&1 && pgrep xfce4-panel >/dev/null && break; sleep 0.1; done
  wmctrl -m >/dev/null && sleep 2
  "$@"' bash "$@"
