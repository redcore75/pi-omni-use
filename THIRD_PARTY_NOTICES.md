# 제3자 소프트웨어 고지

pi-omni-use가 실행할 때 쓰는 외부 패키지다. 패키지 파일을 이 저장소나 배포 파일에 넣지 않으며, 설치할 때 npm이 각 패키지를 따로 받는다.

| 패키지 | 버전 | 라이선스 | 쓰임 | 출처 |
|---|---|---|---|---|
| agent-desktop | 1.4.1 | Apache-2.0 | 데스크톱 드라이버 | https://github.com/vercel-labs/agent-desktop |
| @earendil-works/pi-coding-agent | 1.12.0 | MIT | 이 확장을 실행하는 Pi. 사용자가 설치한 것을 쓴다 | https://github.com/earendil-works/pi |
| typebox | Pi가 제공하는 버전 | MIT | 도구와 설정의 스키마 | https://github.com/sinclairzx81/typebox |

agent-desktop은 고치지 않고 그대로 쓴다. npm 패키지에 라이선스 파일이 들어 있지 않으므로 원문은 https://www.apache.org/licenses/LICENSE-2.0 에서 확인한다.

pi-omni-use 자체의 라이선스는 정하지 않았다. 정하기 전에는 공개 배포하지 않는다.
