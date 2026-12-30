# pi-omni-use

Pi 에이전트가 Windows, macOS, Linux X11의 일반 데스크톱 앱을 관측하고 조작하게 하는 Extension이다. 특정 LLM에 의존하지 않으며, 도구 호출과 이미지 입력을 지원하고 컨텍스트가 32K 이상인 모델에서 모든 필수 기능이 동작하는 것을 목표로 한다.

**현재 상태:** 설계 단계. 설치하거나 실행할 수 있는 코드는 아직 없다.

| 버전 | 범위 |
|---|---|
| v0.1 | 세 OS의 로컬 앱 관측과 조작, 상태 저장, 제한된 이어 가기 |
| v0.2 | 상세 웹 테스트, 플랜부터 보고서까지의 테스트 프로세스 |
| v0.3 | 원격 Worker, 장시간 실행 감독 |

- 개발을 시작할 때: [문서 인덱스](document/00_INDEX.md), [로드맵](document/01_planning/03_로드맵.md)
- 작업 규칙: [AGENTS.md](AGENTS.md)
- 목표와 구조: [프로젝트 개요](document/01_planning/01_프로젝트_개요.md), [시스템 구성](document/00_architecture/02_시스템_구성.md)
