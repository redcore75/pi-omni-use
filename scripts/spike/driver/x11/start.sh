#!/usr/bin/env bash
# 컨테이너 안에서만 쓴다. 가상 화면과 창 관리자를 띄우고 받은 인수로 드라이버 시험을 실행한다.
# 첫 인수가 --이면 그 뒤의 명령을 같은 화면에서 실행한다.
set -euo pipefail
[ -f /.dockerenv ] || { echo '컨테이너 안에서만 실행합니다.' >&2; exit 2; }

export DISPLAY=:99 XDG_SESSION_TYPE=x11
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export XAUTHORITY="$XDG_RUNTIME_DIR/xauthority"
touch "$XAUTHORITY"
xauth -q add "$DISPLAY" . "$(mcookie)"
Xvfb "$DISPLAY" -screen 0 1280x800x24 -nolisten tcp -auth "$XAUTHORITY" >/dev/null 2>&1 &
for _ in $(seq 50); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.1; done
xdpyinfo >/dev/null

if [ "${1:-}" = '--' ]; then
  shift
else
  set -- npm run --silent spike:driver -- --virtual "$@"
fi
exec dbus-run-session -- bash -c 'openbox >/dev/null 2>&1 & sleep 1; "$@"' bash "$@"
