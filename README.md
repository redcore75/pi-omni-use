# pi-omni-use

Pi 에이전트가 Windows, macOS, Linux X11의 일반 데스크톱 앱을 관측하고 조작하게 하는 Extension이다. 특정 LLM에 의존하지 않으며, 도구 호출과 이미지 입력을 지원하고 컨텍스트가 32K 이상인 모델에서 모든 필수 기능이 동작하는 것을 목표로 한다.

**현재 상태:** v0.1.0. 모의 드라이버와 모의 모델로는 시작부터 완료까지 동작하지만, 실제 앱 화면과 실제 모델로는 Windows의 메모장, 계산기, 파일 탐색기와 macOS의 텍스트 편집기, 계산기, Finder, 미리보기만 시험했다. Linux X11은 컨테이너의 가상 화면에서만 시험했다. 중요한 데이터가 있는 앱에 쓰지 않는다. 시험 방법은 [개발 런북](document/08_operation/01_개발_런북.md#7-실제-화면-첫-시험)에 있다.

| 버전 | 범위 |
|---|---|
| v0.1 | 세 OS의 로컬 앱 관측과 조작, 상태 저장, 제한된 이어 가기 |
| v0.2 | 상세 웹 테스트, 플랜부터 보고서까지의 테스트 프로세스 |
| v0.3 | 원격 Worker, 장시간 실행 감독 |

- 설치하고 쓸 때: [설치와 사용](document/08_operation/04_설치와_사용.md), [변경 내역](CHANGELOG.md)
- 개발을 시작할 때: [문서 인덱스](document/00_INDEX.md), [로드맵](document/01_planning/03_로드맵.md)
- 작업 규칙: [AGENTS.md](AGENTS.md)
- 목표와 구조: [프로젝트 개요](document/01_planning/01_프로젝트_개요.md), [시스템 구성](document/00_architecture/02_시스템_구성.md)
- 쓰는 외부 소프트웨어: [제3자 고지](THIRD_PARTY_NOTICES.md). 이 프로젝트의 라이선스는 [MIT](LICENSE)다
