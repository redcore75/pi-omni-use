#!/usr/bin/env bash
# 컨테이너의 시작 명령. 가상 화면과 창 관리자를 띄우고 받은 명령을 그 화면에서 실행한다.
# OMNI_SCREEN=1이면 화면 보기(VNC)를 켠다. 비밀번호는 시작할 때마다 새로 만든다.
set -euo pipefail
[ -f /.dockerenv ] || { echo '컨테이너 안에서만 실행합니다.' >&2; exit 2; }

# 상태를 함께 쓰는 컨테이너가 둘이면 같은 기록과 브라우저 프로필을 동시에 쓴다
state="$HOME/.local/share/pi-omni-use"
mkdir -p -m 700 "$state"
exec 9>"$state/container.lock"
flock -n 9 || { echo '같은 저장 공간을 쓰는 컨테이너가 이미 실행 중입니다.' >&2; exit 2; }

export DISPLAY=:99 XDG_SESSION_TYPE=x11
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
export XAUTHORITY="$XDG_RUNTIME_DIR/xauthority"
touch "$XAUTHORITY"
xauth -q add "$DISPLAY" . "$(mcookie)"
Xvfb "$DISPLAY" -screen 0 "${OMNI_SCREEN_SIZE:-1280x800}x24" -nolisten tcp -auth "$XAUTHORITY" >/dev/null 2>&1 9>&- &
for _ in $(seq 100); do xdpyinfo >/dev/null 2>&1 && break; sleep 0.1; done
xdpyinfo >/dev/null

if [ "${OMNI_SCREEN:-}" = 1 ]; then
  password="$(mcookie | cut -c1-8)"
  x11vnc -storepasswd "$password" "$XDG_RUNTIME_DIR/vnc" >/dev/null 2>&1
  x11vnc -display "$DISPLAY" -rfbauth "$XDG_RUNTIME_DIR/vnc" -rfbport 5900 -forever -shared -quiet >/dev/null 2>&1 9>&- &
  echo "화면 보기: 127.0.0.1:5900, 비밀번호 $password" >&2
fi

# 캡처와 보고서는 PC에서 볼 수 있는 폴더에 둔다. 이미 있는 설정은 바꾸지 않는다
if [ -w /data ] && [ ! -e "$state/config.json" ]; then
  (umask 077 && printf '{ "storage": { "dataDir": "/data" } }\n' >"$state/config.json")
fi

exec dbus-run-session -- bash -c 'openbox >/dev/null 2>&1 9>&- & sleep 1; exec "$@"' bash "$@"
