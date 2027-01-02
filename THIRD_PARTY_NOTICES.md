# 제3자 소프트웨어 고지

pi-omni-use가 실행할 때 쓰는 외부 패키지다. 패키지 파일을 이 저장소나 배포 파일에 넣지 않으며, 설치할 때 npm이 각 패키지를 따로 받는다.

| 패키지 | 버전 | 라이선스 | 쓰임 | 출처 |
|---|---|---|---|---|
| agent-desktop | 1.4.1 | Apache-2.0 | 데스크톱 드라이버 | https://github.com/vercel-labs/agent-desktop |
| playwright-core | 1.66.1 | Apache-2.0 | 상세 웹 테스트에서 설치된 브라우저에 연결. 브라우저는 내려받지 않는다 | https://github.com/microsoft/playwright |
| @earendil-works/pi-coding-agent | 1.12.0 | MIT | 이 확장을 실행하는 Pi. 사용자가 설치한 것을 쓴다 | https://github.com/earendil-works/pi |
| typebox | Pi가 제공하는 버전 | MIT | 도구와 설정의 스키마 | https://github.com/sinclairzx81/typebox |

agent-desktop은 고치지 않고 그대로 쓴다. npm 패키지에 라이선스 파일이 들어 있지 않으므로 원문은 https://www.apache.org/licenses/LICENSE-2.0 에서 확인한다.

`docker/seccomp.json`은 Docker의 기본 프로필(Apache-2.0, https://github.com/moby/profiles)에 항목 하나를 더한 것이다. npm 배포 파일에는 들어가지 않는다. Docker 이미지는 사용자가 직접 만들며, 그때 Ubuntu 패키지, Node.js, Playwright가 고정한 Chrome for Testing을 각 제공처에서 받는다.

pi-omni-use 자체의 라이선스는 [MIT](LICENSE)다.
