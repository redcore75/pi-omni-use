# Pi와 pi-omni-use를 가상 X11 화면에서 실행한다. 사용 방법은 document/08_operation/03_실행_환경.md
FROM node:24-bookworm-slim AS node

FROM ubuntu:24.04 AS base
# 조작할 앱. 예: --build-arg APPS="mousepad gnome-calculator"
ARG APPS=
ARG PLAYWRIGHT=1.66.1
COPY --from=node /usr/local/ /usr/local/
# Ubuntu의 chromium은 snap이라 컨테이너에서 쓸 수 없다. Playwright가 고정한 빌드를 이미지를 만들 때 내려받는다
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    at-spi2-core ca-certificates dbus fonts-nanum git libatk-adaptor libstdc++6 libxtst6 openbox procps ripgrep \
    util-linux x11-utils x11vnc xauth xvfb $APPS \
  && npx --yes "playwright-core@$PLAYWRIGHT" install --with-deps --no-shell chromium \
  && ln -s /opt/browsers/chromium-*/chrome-linux*/chrome /usr/local/bin/chromium \
  && rm -rf /var/lib/apt/lists/* /root/.npm
# 드라이버는 로그인할 때 생기는 /run/user/<uid>가 없으면 조작을 거부한다
RUN userdel --remove ubuntu && useradd --create-home --uid 1000 omni \
  && install -d -m 700 -o omni -g omni /run/user/1000 /data /home/omni/.pi /home/omni/.pi/agent /home/omni/.local /home/omni/.local/share /home/omni/.local/share/pi-omni-use \
  && install -d /work
COPY docker/start.sh /usr/local/bin/omni-start
ENV LANG=C.UTF-8 PI_OMNI_USE_ENVIRONMENT=docker QT_ACCESSIBILITY=1
ENTRYPOINT ["bash", "/usr/local/bin/omni-start"]

# 자동 시험용. 개발 의존성이 들어 있으므로 배포하지 않는다(npm run test:docker)
FROM base AS test
USER omni
WORKDIR /home/omni/src
COPY --chown=omni package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY --chown=omni . .
# 창 있는 브라우저를 샌드박스를 켠 채 시험한다
ENV OMNI_TEST_BROWSER_ARGS=--force-renderer-accessibility
CMD ["node", "--disable-warning=ExperimentalWarning", "--test", "tests/integration/browser.test.ts", "tests/integration/web-run.test.ts", "tests/docker/container.test.ts"]

FROM base AS app
ARG PI=1.12.0
WORKDIR /opt/pi-omni-use
COPY package.json package-lock.json THIRD_PARTY_NOTICES.md ./
RUN npm install --global --no-audit --no-fund "@earendil-works/pi-coding-agent@$PI" \
  && npm ci --omit=dev --omit=peer --no-audit --no-fund && rm -rf /root/.npm
COPY src ./src
USER omni
WORKDIR /work
CMD ["pi", "--extension", "/opt/pi-omni-use/src/extension.ts"]
