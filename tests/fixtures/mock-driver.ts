import type {
  ActionOptions,
  ActionRequest,
  ActionResult,
  Capabilities,
  Capture,
  DesktopDriver,
  Tree,
  TreeNode,
  WindowInfo,
} from '../../src/core/ports.ts'

export const button = (name: string, more: Partial<TreeNode> = {}): TreeNode => ({
  ref: `r-${name}`,
  role: 'button',
  name,
  enabled: true,
  visible: true,
  ...more,
})

/** 메모리의 창 하나를 조작하는 드라이버. 실제 OS 검증을 대신하지 않는다. */
export class MockDriver implements DesktopDriver {
  nodes: TreeNode[] = [button('저장'), { ...button('본문'), role: 'textfield', value: '' }]
  complete = true
  texts: string[] = []
  windows: WindowInfo[] = [
    {
      id: 'w1',
      pid: 100,
      title: '메모',
      bounds: { x: 50, y: 40, width: 800, height: 600, unit: 'pixel' },
      active: true,
      minimized: false,
    },
  ]
  session: Pick<Capabilities, 'sessionReady' | 'problem'> = { sessionReady: true }
  captureResult: Partial<Capture> | Error = {}
  sent: { request: ActionRequest | { kind: 'open_app' }; options: ActionOptions }[] = []
  /** 조작이 화면에 주는 영향. 돌려준 값으로 전달 결과를 바꾼다 */
  onAct: (request: ActionRequest) => Partial<ActionResult> | void | Promise<Partial<ActionResult> | void> = (
    request,
  ) => {
    if (request.kind === 'type') this.field('본문').value += request.text
    if (request.kind === 'click') this.windows[0]!.title += '*'
  }

  field(name: string): TreeNode {
    const node = this.nodes.find((n) => n.name === name)
    if (!node) throw new Error(`요소 없음: ${name}`)
    return node
  }

  async capabilities(): Promise<Capabilities> {
    return {
      ...this.session,
      actions: {
        click: 'yes',
        double_click: 'physical',
        right_click: 'yes',
        type: 'yes',
        key: 'yes',
        scroll: 'yes',
        drag: 'physical',
        focus_window: 'physical',
      },
      canReleaseHeldInput: false,
      canDetectUserInput: false,
    }
  }

  async listWindows(): Promise<WindowInfo[]> {
    return structuredClone(this.windows)
  }

  async getTree(windowId: string): Promise<Tree> {
    if (!this.windows.some((w) => w.id === windowId)) throw new Error('창 없음')
    return { windowId, complete: this.complete, nodes: structuredClone(this.nodes), texts: [...this.texts] }
  }

  async capture(windowId: string): Promise<Capture> {
    if (this.captureResult instanceof Error) throw this.captureResult
    const window = this.windows.find((w) => w.id === windowId)
    if (!window) throw new Error('창 없음')
    return {
      windowId,
      path: 'mock.png',
      widthPx: 1600,
      heightPx: 1200,
      windowBounds: window.bounds,
      ...this.captureResult,
    }
  }

  async openApp(_targetId: string, options: ActionOptions): Promise<ActionResult> {
    this.sent.push({ request: { kind: 'open_app' }, options })
    return { delivery: 'unverified', elapsedMs: 1 }
  }

  /** 다른 창이 덮고 있는지 */
  isCovered = false
  covered = async (): Promise<boolean> => this.isCovered

  /** 마우스 위치. 넣지 않으면 읽을 수 없는 환경이다 */
  pointer?: NonNullable<DesktopDriver['pointer']>

  raised: string[] = []
  onRaise: () => Promise<void> = async () => {}

  raise(windowId: string): Promise<void> {
    this.raised.push(windowId)
    return this.onRaise()
  }

  async act(_windowId: string, request: ActionRequest, options: ActionOptions): Promise<ActionResult> {
    const physical = (await this.capabilities()).actions[request.kind] === 'physical'
    if (physical && !options.physicalInput) {
      return { delivery: 'not_sent', errorCode: 'PHYSICAL_INPUT_REQUIRED', elapsedMs: 0 }
    }
    this.sent.push({ request, options })
    return { delivery: 'verified', elapsedMs: 1, ...((await this.onAct(request)) ?? {}) }
  }

  releases = 0
  onRelease: () => Promise<'released' | 'unsupported'> = async () => 'unsupported'

  releaseAll(): Promise<'released' | 'unsupported'> {
    this.releases++
    return this.onRelease()
  }
}
