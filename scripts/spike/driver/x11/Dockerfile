# 드라이버 시험을 가상 X11 화면에서 실행한다(D13). 사용자의 화면과 입력을 쓰지 않는다.
ARG BASE=ubuntu:24.04
FROM node:24-bookworm-slim AS node

FROM ${BASE}
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    at-spi2-core ca-certificates dbus fonts-nanum gir1.2-gtk-3.0 libstdc++6 libxtst6 openbox \
    python3 python3-gi util-linux x11-utils xauth xvfb \
  && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/ /usr/local/
# 실제 X 서버와 데스크톱, 일반 앱(npm run spike:x11:desktop). 모니터만 가상이다
ARG DESKTOP=
RUN if [ -n "$DESKTOP" ]; then apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    adwaita-icon-theme gnome-calculator gsettings-desktop-schemas libatk-adaptor libgail-common libglib2.0-bin \
    mousepad procps thunar wmctrl xdotool xfce4-panel xfce4-session xfce4-settings xfdesktop4 xfwm4 \
    xserver-xorg-core xserver-xorg-video-dummy \
  && rm -rf /var/lib/apt/lists/*; fi
COPY scripts/spike/driver/x11/xorg.conf /etc/X11/trial.conf
# 드라이버는 로그인할 때 생기는 /run/user/<uid>가 없으면 조작을 거부한다
RUN useradd --create-home --uid 1100 trial && mkdir /work \
  && install -d -m 700 -o trial /run/user/1100 && chown trial /work
USER trial
WORKDIR /work
COPY --chown=trial package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY --chown=trial . .
ENV LANG=C.UTF-8 DESKTOP=$DESKTOP
ENTRYPOINT ["bash", "scripts/spike/driver/x11/start.sh"]
