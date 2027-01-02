export type Delivery = 'not_sent' | 'verified' | 'unverified' | 'uncertain'

export interface Rect {
  x: number
  y: number
  width: number
  height: number
  unit: 'pixel' | 'point'
}

export interface WindowInfo {
  id: string
  pid: number
  title: string
  bounds: Rect
  active: boolean
  minimized: boolean
  /** 페이지 밖의 브라우저 창. 설정과 권한을 바꿀 수 있어 더 엄격하게 다룬다 */
  browserUi?: true
}

export interface Capabilities {
  sessionReady: boolean
  problem?: 'locked' | 'lock_unknown' | 'permission' | 'wayland' | 'no_desktop'
  actions: Record<ActionRequest['kind'], 'yes' | 'physical' | 'no'>
  canReleaseHeldInput: boolean
  canDetectUserInput: boolean
}

export interface TreeNode {
  ref: string
  role: string
  name: string
  nativeId?: string
  value?: string
  enabled: boolean
  visible: boolean
  /** 암호 입력란. 값을 읽거나 쓰지 않는다 */
  secure?: boolean
  /** 이름 있는 목록 행 안의 칸. 자리가 모자라면 행보다 나중에 보낸다 */
  inRow?: boolean
  bounds?: Rect
}

export interface Tree {
  windowId: string
  complete: boolean
  nodes: TreeNode[]
  /** 조작할 수 없는 글자. 요소의 이름과 겹치는 것은 뺀다. 드라이버가 읽지 못하면 없다 */
  texts?: string[]
}

export interface Capture {
  windowId: string
  path: string
  widthPx: number
  heightPx: number
  windowBounds: Rect
}

export type Point = { x: number; y: number }
export type Place = { ref: string } | { windowPoint: Point }

export type ActionRequest =
  | { kind: 'click' | 'double_click' | 'right_click'; at: Place }
  | { kind: 'type'; text: string; ref?: string }
  /** ref가 있으면 그 요소에 포커스를 두고 누른다. 지원하지 않는 드라이버는 지금 포커스에 보낸다 */
  | { kind: 'key'; keys: string; ref?: string }
  | { kind: 'scroll'; direction: 'up' | 'down' | 'left' | 'right'; amount: number; ref?: string }
  | { kind: 'drag'; from: Place; to: Place }
  | { kind: 'focus_window' }

export interface CallOptions {
  deadlineMs: number
  signal?: AbortSignal
}

export interface ActionOptions extends CallOptions {
  requestId: string
  physicalInput: boolean
}

export interface ActionResult {
  delivery: Delivery
  errorCode?: string
  elapsedMs: number
}

/** cancelled는 페이지가 그만둔 요청이다. 이동으로 취소된 것과 시간 초과를 구분할 수 없어 오류로 단정하지 않는다 */
export type WebErrorKind = 'javascript' | 'http' | 'network' | 'cors' | 'blocked' | 'cancelled'

/** 페이지에서 난 오류. 같은 오류는 하나로 묶는다. 쿼리 값, 헤더, 쿠키, 본문은 넣지 않는다 */
export interface WebError {
  kind: WebErrorKind
  key: string
  message: string
  url?: string
  count: number
  firstAt: number
  lastAt: number
}

export interface WebReport {
  errors: WebError[]
  /** 연결이 끊겨 오류를 수집하지 못한 구간 */
  gaps: { from: number; to: number }[]
}

export interface DesktopDriver {
  /** 실행을 시작하거나 재개하거나 대상을 바꿀 때 부른다. 웹 대상이면 전용 브라우저를 준비한다. fresh이면 시작 주소부터 열고 앞 탭을 닫는다. false면 열려 있는 페이지를 이어 쓴다 */
  prepare?(targetId: string, options: CallOptions & { fresh?: boolean }): Promise<void>
  /** 마지막으로 부른 뒤에 생긴 웹 오류. 웹을 다루지 않으면 없다 */
  takeWebErrors?(): WebReport
  capabilities(options: CallOptions): Promise<Capabilities>
  listWindows(targetId: string, options: CallOptions): Promise<WindowInfo[]>
  getTree(windowId: string, options: CallOptions & { rootRef?: string }): Promise<Tree>
  capture(windowId: string, options: CallOptions): Promise<Capture>
  openApp(targetId: string, options: ActionOptions): Promise<ActionResult>
  /** 사용자가 시작하거나 재개한 실행의 창을 맨 위로 올린다. 모델이 부르는 조작이 아니다 */
  raise(windowId: string, options: CallOptions): Promise<void>
  /** 화면의 한 지점에서 다른 창이 이 창을 덮고 있는지. 창의 겹침 순서를 알 수 없는 환경에서는 없다 */
  covered?(windowId: string, at: Point, options: CallOptions): Promise<boolean>
  act(windowId: string, request: ActionRequest, options: ActionOptions): Promise<ActionResult>
  releaseAll(options: CallOptions): Promise<'released' | 'unsupported'>
  /** 마우스의 현재 위치. 움직였는지 비교하는 데만 쓴다. 읽을 수 없는 환경에서는 없다 */
  pointer?(options: CallOptions): Promise<Point>
}

/** 등록한 점검이나 작업을 실행한 결과 */
export interface CommandResult {
  /** 프로그램을 시작하지 못했으면 거짓 */
  started: boolean
  /** 제한 시간을 넘겨 끝냈거나 신호로 끝났으면 null */
  exitCode: number | null
  /** 비밀값을 가리고 뒤쪽만 남긴 출력 */
  output: string
}

/** 사용자 설정에 등록한 명령만 실행한다. 쉘을 거치지 않는다 */
export interface SystemRunner {
  run(command: { command: string; args?: string[]; timeoutSeconds?: number }): Promise<CommandResult>
}

export interface AwakeHold {
  release(): Promise<void>
}

export interface PowerGuard {
  keepAwake(): Promise<{ held: true; hold: AwakeHold } | { held: false; reason: string }>
}

/** 진단 로그 한 줄. 입력 텍스트와 화면 글자를 넣을 자리를 두지 않는다 */
export interface LogEntry {
  event: string
  ms: number
  code?: string
}

type EvidenceOwner = { runId: string; dataRoot: string }

/** 실행별 증거 파일. 저장할 수 없으면 CuError('STORAGE_UNAVAILABLE')를 던진다. 다른 곳에 대신 저장하지 않는다 */
export interface EvidenceStore {
  /** 화면 구조와 글자를 저장하고 증거 ID를 돌려준다 */
  saveTree(run: EvidenceOwner, content: string): string
  /** 캡처 파일을 실행 폴더로 옮긴다. 실패해도 원래 파일은 남기지 않는다 */
  saveImage(run: EvidenceOwner, path: string): { id: string; path: string }
  /** 예외를 던지지 않는다 */
  log(run: EvidenceOwner, entry: LogEntry): void
}

export interface Clock {
  now(): number
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

/** 어느 창을 조작하는지 사용자에게 보인다 */
export interface ControlIndicator {
  /** 표시가 뜨거나 표시할 수 없다고 정해지면 끝난다. 예외를 던지지 않는다 */
  show(windowId: string): Promise<void>
  /** 누르거나 입력할 자리를 가리킨다. 실제 마우스는 움직이지 않는다. 좌표는 화면 기준이고 예외를 던지지 않는다 */
  point(at: Point): Promise<void>
  hide(): Promise<void>
}
