#!/usr/bin/env bash
# 컨테이너 안에서만 쓴다. 시험할 앱을 열고 Pi를 실행한다. apps.ts가 부른다.
# 인수: 앱, 모델. 표준 입력의 첫 줄은 모델 설정이다. 이미지와 실행 인수에 키를 남기지 않으려고 이렇게 받는다
set -euo pipefail
[ -f /.dockerenv ] || { echo '컨테이너 안에서만 실행합니다.' >&2; exit 2; }
umask 077
IFS= read -r models
mkdir -p ~/.pi/agent ~/.local/share/pi-omni-use ~/trial
printf '%s' "$models" > ~/.pi/agent/models.json

case "$1" in
  files)
    wm=Thunar
    mkdir ~/자료50
    for i in $(seq 60); do : > ~/자료50/보고서_$((1000 + i * 149)).txt; done
    xfconf-query -c thunar -p /last-view -n -t string -s ThunarDetailsView
    thunar ~/자료50 </dev/null >/dev/null 2>&1 &
    ;;
  editor) wm=mousepad; mousepad </dev/null >/dev/null 2>&1 & ;;
  calculator) wm=gnome-calculator; gnome-calculator </dev/null >/dev/null 2>&1 & ;;
  *) exit 2 ;;
esac
printf '{"targets":[{"id":"%s","kind":"desktop","app":{"x11":{"wmClass":"%s"}}}]}' "$1" "$wm" \
  > ~/.local/share/pi-omni-use/config.json
for _ in $(seq 100); do wmctrl -lx | grep -qi "$wm" && break; sleep 0.1; done
sleep 2
cd ~/trial
exec /work/node_modules/.bin/pi --mode rpc -e /work --model "$2" --thinking off 2>/dev/null
