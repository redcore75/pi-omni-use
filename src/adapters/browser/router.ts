import type {
  ActionOptions,
  ActionRequest,
  ActionResult,
  CallOptions,
  Capabilities,
  Capture,
  DesktopDriver,
  Point,
  Tree,
  WebReport,
  WindowInfo,
} from '../../core/ports.ts'
import type { BrowserDriver } from './page-driver.ts'

const ASSIST_MS = 2_000
const isPage = (windowId: string) => windowId.startsWith('page:')

export interface RouterOptions {
  /** 등록한 앱과, 웹 대상이면 전용 브라우저의 창을 다룬다 */
  desktop: DesktopDriver
  browser: BrowserDriver
  isWeb(targetId: string): boolean
  /** 페이지 밖의 브라우저 창도 보일지 */
  assist: boolean
}

/**
 * 데스크톱과 페이지를 하나의 드라이버로 보인다. 모델과 controller는 어느 쪽이 처리하는지 고르지 않는다.
 * 웹 대상에서는 페이지를 먼저 보이고, 모델이 창을 바꿔 달라고 할 때만 브라우저의 창을 보인다.
 */
export class RoutingDriver implements DesktopDriver {
  readonly #o: RouterOptions
  #web: boolean | undefined
  /** 모델이 앞으로 꺼낸 브라우저의 창. 없으면 페이지를 본다 */
  #shown: string | undefined
  readonly #windowOf = new Map<string, string>()

  constructor(options: RouterOptions) {
    this.#o = options
  }

  async prepare(targetId: string, options: CallOptions & { fresh?: boolean }): Promise<void> {
    // 부르는 쪽이 정하지 않았고 앱을 조작하다가 왔으면 처음부터 재현한다
    const fresh = options.fresh ?? this.#web === false
    this.#web = this.#o.isWeb(targetId)
    this.#shown = undefined
    if (this.#web) await this.#o.browser.prepare(targetId, { ...options, fresh })
  }

  takeWebErrors(): WebReport {
    return this.#o.browser.takeWebErrors()
  }

  async capabilities(options: CallOptions): Promise<Capabilities> {
    const desktop = await this.#o.desktop.capabilities(options)
    if (!this.#web) return desktop
    const { problem, ...rest } = desktop
    // 페이지는 OS의 화면 권한 없이 읽는다. 화면이 잠겼으면 웹도 멈춘다
    const usable = problem === 'permission' ? { ...rest, sessionReady: true } : desktop
    return { ...usable, actions: (await this.#o.browser.capabilities()).actions }
  }

  async listWindows(targetId: string, options: CallOptions): Promise<WindowInfo[]> {
    if (!this.#o.isWeb(targetId)) return this.#o.desktop.listWindows(targetId, options)
    const pages = await this.#o.browser.listWindows(targetId, options)
    if (pages.length === 0) return []
    const windows = this.#o.assist ? await this.#browserWindows(targetId, options) : []
    for (const page of pages) {
      const same = windows.find((w) => page.title && w.title.includes(page.title)) ?? windows[0]
      if (same) this.#windowOf.set(page.id, same.id)
    }
    if (!windows.some((w) => w.id === this.#shown)) this.#shown = undefined
    return [
      ...pages.map((page) => ({ ...page, active: page.active && !this.#shown })),
      ...windows.map((w) => ({
        ...w,
        title: `Browser window: ${w.title}`,
        active: w.id === this.#shown,
        browserUi: true as const,
      })),
    ]
  }

  /** 권한이 없거나 화면이 없어도 페이지는 계속 다룬다 */
  #browserWindows(targetId: string, { deadlineMs }: CallOptions): Promise<WindowInfo[]> {
    return this.#o.desktop.listWindows(targetId, { deadlineMs: Math.min(deadlineMs, ASSIST_MS) }).catch(() => [])
  }

  /** 표시를 붙일 OS의 창 */
  async osWindow(windowId: string): Promise<string | undefined> {
    return isPage(windowId) ? this.#windowOf.get(windowId) : windowId
  }

  async getTree(windowId: string, options: CallOptions & { rootRef?: string }): Promise<Tree> {
    if (isPage(windowId)) return this.#o.browser.getTree(windowId, options)
    const tree = await this.#o.desktop.getTree(windowId, options)
    return this.#web ? this.#withoutPage(tree, options) : tree
  }

  /** 브라우저 창의 구조에는 페이지 내용도 들어 있다. 페이지는 따로 읽으므로 저장 창 같은 것만 남긴다 */
  async #withoutPage(tree: Tree, options: CallOptions): Promise<Tree> {
    const page = this.#o.browser.activeWindow
    const inside = page ? await this.#o.browser.getTree(page, options).catch(() => undefined) : undefined
    const known = new Set([...(inside?.nodes ?? []).map((n) => n.name), ...(inside?.texts ?? [])].filter(Boolean))
    return {
      ...tree,
      nodes: tree.nodes.filter((n) => !known.has(n.name)),
      texts: (tree.texts ?? []).filter((text) => !known.has(text)),
    }
  }

  capture(windowId: string, options: CallOptions): Promise<Capture> {
    return this.#of(windowId).capture(windowId, options)
  }

  #of(windowId: string): DesktopDriver {
    return isPage(windowId) ? this.#o.browser : this.#o.desktop
  }

  openApp(targetId: string, options: ActionOptions): Promise<ActionResult> {
    this.#shown = undefined
    return (this.#o.isWeb(targetId) ? this.#o.browser : this.#o.desktop).openApp(targetId, options)
  }

  async raise(windowId: string, options: CallOptions): Promise<void> {
    if (!isPage(windowId)) return this.#o.desktop.raise(windowId, options)
    await this.#o.browser.raise(windowId, options)
    const window = this.#windowOf.get(windowId)
    if (window) await this.#o.desktop.raise(window, options)
  }

  async act(windowId: string, request: ActionRequest, options: ActionOptions): Promise<ActionResult> {
    if (!this.#web) return this.#o.desktop.act(windowId, request, options)
    if (request.kind !== 'focus_window') return this.#of(windowId).act(windowId, request, options)
    if (isPage(windowId)) {
      this.#shown = undefined
      return this.#o.browser.act(windowId, request, options)
    }
    // 보는 창만 바꾼다. 올리지 못해도 접근성으로 다룰 수 있다
    this.#shown = windowId
    await this.#o.desktop.raise(windowId, options).catch(() => {})
    return { delivery: 'unverified', elapsedMs: 0 }
  }

  async covered(windowId: string, at: Point, options: CallOptions): Promise<boolean> {
    return isPage(windowId) ? false : ((await this.#o.desktop.covered?.(windowId, at, options)) ?? false)
  }

  async releaseAll(options: CallOptions): Promise<'released' | 'unsupported'> {
    return this.#web ? this.#o.browser.releaseAll() : this.#o.desktop.releaseAll(options)
  }

  get pointer(): DesktopDriver['pointer'] {
    const { desktop } = this.#o
    return desktop.pointer && ((options) => desktop.pointer!(options))
  }
}
