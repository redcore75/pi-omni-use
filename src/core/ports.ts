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
  | { kind: 'key'; keys: string }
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

export interface DesktopDriver {
  capabilities(options: CallOptions): Promise<Capabilities>
  listWindows(targetId: string, options: CallOptions): Promise<WindowInfo[]>
  getTree(windowId: string, options: CallOptions & { rootRef?: string }): Promise<Tree>
  capture(windowId: string, options: CallOptions): Promise<Capture>
  openApp(targetId: string, options: ActionOptions): Promise<ActionResult>
  act(windowId: string, request: ActionRequest, options: ActionOptions): Promise<ActionResult>
  releaseAll(options: CallOptions): Promise<'released' | 'unsupported'>
}

export type SessionChange = 'locked' | 'unlocked' | 'resumed_from_sleep'

export interface AwakeHold {
  release(): Promise<void>
}

export interface PowerGuard {
  keepAwake(): Promise<{ held: true; hold: AwakeHold } | { held: false; reason: string }>
  watchSession(listener: (change: SessionChange) => void): () => void
}

export interface Clock {
  now(): number
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}
