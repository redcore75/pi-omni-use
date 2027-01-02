import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Browser, CDPSession, Dialog, ElementHandle, FileChooser, Frame, Page } from 'playwright-core'
import { CuError, type ErrorCode } from '../../core/errors.ts'
import type {
  ActionOptions,
  ActionRequest,
  ActionResult,
  CallOptions,
  Capabilities,
  Capture,
  DesktopDriver,
  Place,
  Rect,
  Tree,
  TreeNode,
  WebReport,
  WindowInfo,
} from '../../core/ports.ts'
import { type WebTargetConfig, webOrigin } from '../../schemas/config.ts'
import { ErrorCollector } from './errors.ts'
import { type BrowserName, findBrowser, launchBrowser, type RunningBrowser, waitForExit } from './launcher.ts'
import { type PageInfo, pageInfo, readFrame, toRect } from './page-reader.ts'

const LOAD_MS = 15_000
const TRIAL_MS = 2_000
/** 누른 뒤 시작된 요청이 끝나기를 기다리는 시간 */
const SETTLE_MS = 3_000
const TICK_MS = 50
const WHEEL_PX = 100
/** 이보다 길면 한 글자씩 보내다가 제한 시간을 넘긴다 */
const MAX_KEYSTROKES = 200
/** 로드에 실패한 페이지의 주소 */
const FAILED_PAGE = 'chrome-error:'

/** 오류 수집에 쓰는 이벤트. 같은 요청의 Log와 Audits 이벤트는 겹치므로 듣지 않는다 */
const EVENTS = [
  'Runtime.exceptionThrown',
  'Runtime.consoleAPICalled',
  'Network.requestWillBeSent',
  'Network.responseReceived',
  'Network.loadingFinished',
  'Network.loadingFailed',
] as const

/** 전용 프로필에서는 비밀번호, 주소, 카드 저장과 번역 제안을 끄고 권한 요청을 거부한다(상세 웹 테스트 2장의 기본 처리) */
const PREFERENCES = {
  credentials_enable_service: false,
  translate: { enabled: false },
  autofill: { profile_enabled: false, credit_card_enabled: false },
  profile: {
    password_manager_enabled: false,
    default_content_setting_values: { notifications: 2, geolocation: 2, media_stream_camera: 2, media_stream_mic: 2 },
  },
}

export interface BrowserOptions {
  targets: WebTargetConfig[]
  allowedOrigins: string[]
  browsers: BrowserName[]
  /** 전용 프로필을 둘 폴더 */
  profiles: string
  platform: NodeJS.Platform
  capturePath(): string
  imageSize(path: string): Promise<{ widthPx: number; heightPx: number }>
  /** 등록하지 않은 주소로 이동했다. 물을 수 없으면 undefined */
  askOrigin(origin: string): Promise<boolean | undefined>
  /** 페이지가 파일을 요구했다. 올릴 파일은 사용자만 고른다. 취소하면 undefined */
  chooseFile(): Promise<string | undefined>
  /** 시험에서만 쓴다 */
  extraArgs?: string[]
  env?: NodeJS.ProcessEnv
}

interface Tab {
  id: string
  page: Page
  cdp: CDPSession
  /** 다른 프로세스에서 도는 프레임의 연결 */
  outside: Map<Frame, { no: number; cdp: CDPSession }>
  /** 번호를 다시 쓰면 이전 관측의 요소가 다른 프레임의 요소로 바뀔 수 있다 */
  sessions: number
  info: PageInfo | undefined
  dialog: { open: Dialog; text: string } | undefined
  onDialog: (() => void) | undefined
  choosing: Promise<void> | undefined
  /** 누른 선택 상자. 항목은 OS 메뉴라 페이지에 없어 따로 보인다 */
  select: { ref: string; options: string[] } | undefined
  pending: Set<unknown>
}

/** 요소를 찾을 정보. 프레임의 연결과 브라우저 안의 번호다 */
const refOf = (session: number, backendId: number) => `${session}:${backendId}`

/** 페이지 하나를 창 하나로 다룬다. 실제 마우스와 키보드를 쓰지 않는다 */
export class BrowserDriver implements DesktopDriver {
  readonly #o: BrowserOptions
  readonly #errors = new ErrorCollector(() => Date.now())
  #browser: Browser | undefined
  #running: RunningBrowser | undefined
  #pid = 0
  #tabs: Tab[] = []
  #active: Tab | undefined
  #count = 0
  #target: WebTargetConfig | undefined
  /** 이번 세션에서 사용자가 답한 주소 */
  readonly #answered = new Map<string, boolean>()

  constructor(options: BrowserOptions) {
    this.#o = options
  }

  get pid(): number {
    return this.#pid
  }

  get activeWindow(): string | undefined {
    return this.#active?.id
  }

  /** 시험에서 같은 브라우저를 다룰 때 쓴다 */
  get endpoint(): string | undefined {
    return this.#running?.endpoint
  }

  async capabilities(): Promise<Capabilities> {
    return {
      sessionReady: true,
      actions: {
        click: 'yes',
        double_click: 'yes',
        right_click: 'yes',
        type: 'yes',
        key: 'yes',
        scroll: 'yes',
        drag: 'yes',
        focus_window: 'yes',
      },
      canReleaseHeldInput: true,
      canDetectUserInput: false,
    }
  }

  /** 재개할 때는 로그인과 입력이 남은 페이지를 그대로 쓴다. fresh이거나 대상이 바뀌면 시작 주소부터 연다 */
  async prepare(targetId: string, options: CallOptions & { fresh?: boolean }): Promise<void> {
    const changed = this.#target !== undefined && this.#target.id !== targetId
    this.#target = this.#find(targetId)
    await this.#connect(options.deadlineMs)
    if (options.fresh || changed || !this.#tabs.some((tab) => this.#allows(tab.page.url())))
      await this.#openStart(options.fresh)
  }

  #find(targetId: string): WebTargetConfig {
    const target = this.#o.targets.find((t) => t.id === targetId)
    if (!target) throw new CuError('POLICY_DENIED')
    return target
  }

  async #connect(deadlineMs: number): Promise<void> {
    if (this.#browser?.isConnected()) return
    const found = findBrowser(this.#o.browsers, this.#o.platform, this.#o.env)
    if (!found)
      throw new CuError('BROWSER_DEBUG_REQUIRED', 'Chrome이나 Edge를 찾지 못했습니다. 설치한 뒤 다시 시작하세요.')
    const profile = join(this.#o.profiles, found.name)
    writePreferences(profile)
    this.#running = await launchBrowser({
      executable: found.path,
      profile,
      deadlineMs,
      platform: this.#o.platform,
      ...(this.#o.extraArgs ? { extraArgs: this.#o.extraArgs } : {}),
    })
    // 상세 웹 테스트를 시작할 때만 불러온다
    const { chromium } = await import('playwright-core')
    const browser = await chromium
      .connectOverCDP(this.#running.endpoint, { timeout: deadlineMs })
      .catch(() => undefined)
    const context = browser?.contexts()[0]
    if (!browser || !context) {
      if (this.#running.child) this.#running.child.kill()
      throw new CuError('BROWSER_DEBUG_REQUIRED', '전용 브라우저에 연결하지 못했습니다.')
    }
    this.#browser = browser
    this.#tabs = []
    this.#active = undefined
    browser.on('disconnected', () => {
      if (this.#browser === browser) this.#errors.disconnected()
    })
    this.#pid = await browserPid(browser, this.#running.pid)
    for (const page of context.pages()) await this.#attach(page)
    context.on('page', (page) => void this.#attach(page).catch(() => {}))
    this.#errors.connected()
  }

  /** 시작 주소를 열기 전에 오류 수집을 켠다. 먼저 열면 처음에 난 오류를 놓친다 */
  async #openStart(fresh = false): Promise<void> {
    const context = this.#browser?.contexts()[0]
    if (!context || !this.#target) throw new CuError('BROWSER_DEBUG_REQUIRED')
    const blank = this.#tabs.find((tab) => tab.page.url() === 'about:blank')?.page
    const page = blank ?? (await context.newPage())
    const tab = await this.#attach(page)
    if (fresh) {
      // 앞 탭의 오류가 다음 케이스에 붙지 않게 한다. 마지막 탭을 닫으면 브라우저가 꺼지므로 새 탭을 만든 뒤에 닫는다
      await Promise.all(this.#tabs.filter((t) => t !== tab).map((t) => within(t.page.close(), LOAD_MS).catch(() => {})))
      this.#errors.clear()
    }
    this.#active = tab
    // 열지 못한 이유는 오류로 수집되고 브라우저의 안내 화면이 남는다
    await page.goto(this.#target.url, { waitUntil: 'domcontentloaded', timeout: LOAD_MS }).catch(() => {})
    await this.#settle(tab, SETTLE_MS)
  }

  async #attach(page: Page): Promise<Tab> {
    const known = this.#tabs.find((tab) => tab.page === page)
    if (known) return known
    const cdp = await page.context().newCDPSession(page)
    const again = this.#tabs.find((tab) => tab.page === page)
    if (again) return again
    const tab: Tab = {
      id: `page:${++this.#count}`,
      page,
      cdp,
      outside: new Map(),
      sessions: 0,
      info: undefined,
      dialog: undefined,
      onDialog: undefined,
      choosing: undefined,
      select: undefined,
      pending: new Set(),
    }
    this.#tabs.push(tab)
    // 새로 열린 탭은 브라우저가 앞으로 가져온다
    this.#active = tab
    page.on('dialog', (open) => {
      tab.dialog = { open, text: open.defaultValue() }
      tab.onDialog?.()
    })
    page.on(
      'filechooser',
      (chooser) => (tab.choosing = this.#choose(chooser).finally(() => (tab.choosing = undefined))),
    )
    page.on('request', (request) => tab.pending.add(request))
    page.on('requestfinished', (request) => tab.pending.delete(request))
    page.on('requestfailed', (request) => tab.pending.delete(request))
    page.on('framenavigated', (frame) => {
      if (frame !== page.mainFrame()) return
      tab.pending.clear()
      tab.select = undefined
    })
    page.on('close', () => {
      this.#tabs = this.#tabs.filter((other) => other !== tab)
      if (this.#active === tab) this.#active = this.#tabs.at(-1)
    })
    await this.#listen(cdp)
    return tab
  }

  async #listen(cdp: CDPSession): Promise<void> {
    for (const event of EVENTS) cdp.on(event, (params: unknown) => this.#errors.on(event, params))
    await Promise.all([cdp.send('Runtime.enable'), cdp.send('Network.enable'), cdp.send('Page.enable')]).catch(() => {})
  }

  async #choose(chooser: FileChooser): Promise<void> {
    const path = await this.#o.chooseFile().catch(() => undefined)
    if (!path || !isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isFile()) return
    await chooser.setFiles(path).catch(() => {})
  }

  /** 등록한 주소, 설정에서 허용한 주소, 사용자가 이번에 허용한 주소만 읽고 조작한다 */
  #allows(address: string): boolean {
    if (address.startsWith(FAILED_PAGE)) return true
    const origin = webOrigin(address)
    if (!origin || !this.#target) return false
    return (
      origin === webOrigin(this.#target.url) ||
      this.#o.allowedOrigins.includes(origin) ||
      this.#answered.get(origin) === true
    )
  }

  async listWindows(targetId: string, options: CallOptions): Promise<WindowInfo[]> {
    this.#target = this.#find(targetId)
    if (!this.#browser?.isConnected()) {
      // 브라우저가 살아 있으면 다시 붙고, 사용자가 닫았으면 창이 없는 것이다
      const child = this.#running?.child
      if (!this.#running || (child && child.exitCode !== null)) return []
      await this.#connect(options.deadlineMs)
    }
    const active = this.#active
    if (active && !this.#allows(active.page.url())) {
      const origin = webOrigin(active.page.url())
      if (origin && !this.#answered.has(origin)) {
        const answer = await this.#o.askOrigin(origin)
        // 물을 수 없었으면 다음에 다시 묻는다
        if (answer !== undefined) this.#answered.set(origin, answer)
      }
      if (origin && !this.#allows(active.page.url())) throw new CuError('POLICY_DENIED')
    }
    const shown = this.#tabs.filter((tab) => this.#allows(tab.page.url()))
    return Promise.all(
      shown.map(async (tab) => {
        const info = await this.#info(tab, options.deadlineMs)
        return {
          id: tab.id,
          pid: this.#pid,
          title: info.title || new URL(tab.page.url()).host || 'The page could not be opened',
          bounds: this.#bounds(info),
          active: tab === this.#active,
          minimized: false,
        }
      }),
    )
  }

  /** 확인 창이 열려 있으면 페이지가 답하지 않는다. 그동안에는 마지막으로 읽은 값을 쓴다 */
  async #info(tab: Tab, deadlineMs: number): Promise<PageInfo> {
    if (!tab.dialog) {
      const read = pageInfo(tab.cdp, await this.#mainFrame(tab))
      tab.info = await within(read, deadlineMs).catch((error: unknown) => {
        if (tab.dialog && tab.info) return tab.info
        throw error
      })
    }
    return tab.info ?? { title: '', width: 1, height: 1, left: 0, top: 0, ratio: 1, scrolled: null }
  }

  async #mainFrame(tab: Tab): Promise<string> {
    const { frameTree } = await within(tab.cdp.send('Page.getFrameTree'), LOAD_MS)
    return frameTree.frame.id
  }

  #scale(info: PageInfo): number {
    return this.#o.platform === 'darwin' ? 1 : info.ratio
  }

  /** 페이지가 보이는 영역의 화면 위치. 빨간 표시로 가리킬 때 쓴다 */
  #bounds(info: PageInfo): Rect {
    const scale = this.#scale(info)
    const unit = this.#o.platform === 'darwin' ? 'point' : 'pixel'
    return { x: info.left * scale, y: info.top * scale, width: info.width * scale, height: info.height * scale, unit }
  }

  #tab(windowId: string): Tab {
    const tab = this.#tabs.find((t) => t.id === windowId)
    if (!tab || !this.#allows(tab.page.url())) throw new CuError('STALE_OBSERVATION')
    return tab
  }

  async getTree(windowId: string, options: CallOptions): Promise<Tree> {
    const tab = this.#tab(windowId)
    if (tab.dialog) return dialogTree(windowId, tab.dialog)
    const blocked = new Promise<'dialog'>((resolve) => (tab.onDialog = () => resolve('dialog')))
    try {
      const tree = await within(Promise.race([this.#readTree(tab), blocked]), options.deadlineMs)
      if (tree !== 'dialog') return tree
    } finally {
      tab.onDialog = undefined
    }
    return tab.dialog ? dialogTree(windowId, tab.dialog) : this.getTree(windowId, options)
  }

  async #readTree(tab: Tab): Promise<Tree> {
    const info = (tab.info = await pageInfo(tab.cdp, await this.#mainFrame(tab)))
    const bounds = this.#bounds(info)
    const nodes: TreeNode[] = []
    const texts: string[] = []
    let complete = true
    for (const { no, cdp, origin } of await this.#sessions(tab)) {
      for (const [depth, frame] of (await framesOf(cdp)).entries()) {
        if (!this.#mayRead(tab, frame.url)) {
          texts.push('[A part of this page comes from another site and is not shown.]')
          continue
        }
        const content = await readFrame(cdp, frame.id).catch((error: unknown) => {
          // 읽는 사이에 없어진 하위 프레임이다
          if (depth === 0 && no === 0) throw error
          return undefined
        })
        if (!content) {
          complete = false
          continue
        }
        complete &&= content.complete
        texts.push(...content.texts)
        for (const { backendId, select, rect, ...node } of content.nodes) {
          const ref = refOf(no, backendId)
          const at = rect && ([rect[0] + origin.x, rect[1] + origin.y, rect[2], rect[3]] as typeof rect)
          nodes.push({ ref, ...node, ...(at ? { bounds: toRect(at, bounds, this.#scale(info)) } : {}) })
          if (select && tab.select?.ref === ref)
            tab.select.options.forEach((name, i) =>
              nodes.push({ ref: `option:${i}`, role: 'option', name, enabled: true, visible: true }),
            )
        }
      }
    }
    // 스크롤해도 보이는 요소가 그대로인 페이지가 있어 위치를 알린다
    if (info.scrolled !== null) texts.push(`[Page scrolled ${info.scrolled}%]`)
    return { windowId: tab.id, complete, nodes, texts: [...new Set(texts)] }
  }

  #mayRead(tab: Tab, address: string): boolean {
    return /^(about:|data:|blob:)/.test(address) || this.#allows(address) || address === tab.page.url()
  }

  /** 다른 사이트의 프레임은 프로세스가 달라 따로 연결해야 읽힌다 */
  async #sessions(tab: Tab): Promise<{ no: number; cdp: CDPSession; origin: { x: number; y: number } }[]> {
    const list = [{ no: 0, cdp: tab.cdp, origin: { x: 0, y: 0 } }]
    for (const frame of tab.page.frames().slice(1)) {
      let known = tab.outside.get(frame)
      if (!known) {
        // 같은 프로세스의 프레임이면 거부된다. 그때는 페이지의 연결로 읽힌다
        const cdp = await tab.page
          .context()
          .newCDPSession(frame)
          .catch(() => undefined)
        if (!cdp) continue
        known = { no: ++tab.sessions, cdp }
        tab.outside.set(frame, known)
        await this.#listen(cdp)
      }
      const box = await frame
        .frameElement()
        .then((element) => element.boundingBox())
        .catch(() => null)
      if (frame.isDetached() || !box) tab.outside.delete(frame)
      else list.push({ ...known, origin: { x: box.x, y: box.y } })
    }
    return list
  }

  async capture(windowId: string, options: CallOptions): Promise<Capture> {
    const tab = this.#tab(windowId)
    if (tab.dialog) throw new CuError('CAPTURE_FAILED')
    const path = this.#o.capturePath()
    const info = await this.#info(tab, options.deadlineMs)
    await tab.page.screenshot({ path, type: 'png', timeout: options.deadlineMs }).catch(() => {
      throw new CuError('CAPTURE_FAILED')
    })
    return { windowId, path, ...(await this.#o.imageSize(path)), windowBounds: this.#bounds(info) }
  }

  async openApp(targetId: string, options: ActionOptions): Promise<ActionResult> {
    return timed(async () => {
      try {
        this.#target = this.#find(targetId)
        await this.#connect(options.deadlineMs)
      } catch (error) {
        return refused(error instanceof CuError ? error.code : 'DRIVER_FAILED')
      }
      await this.#openStart()
      return { delivery: 'unverified' }
    })
  }

  async raise(windowId: string, options: CallOptions): Promise<void> {
    const tab = this.#tab(windowId)
    if (!tab.dialog) await within(tab.page.bringToFront(), options.deadlineMs)
    this.#active = tab
  }

  act(windowId: string, request: ActionRequest, options: ActionOptions): Promise<ActionResult> {
    return timed(async () => {
      let send: () => Promise<unknown>
      let tab: Tab
      // 여기서 난 오류는 아무것도 보내지 않은 것이다
      try {
        tab = this.#tab(windowId)
        const ready = tab.dialog ? this.#answer(tab, tab.dialog, request) : await this.#ready(tab, request, options)
        if (typeof ready !== 'function') return refused(ready)
        send = ready
      } catch (error) {
        return refused(error instanceof CuError ? error.code : 'TARGET_NOT_READY')
      }
      // 여기부터는 보냈을 수 있다. 다시 보내지 않는다
      const sent = await this.#send(tab, send, options.deadlineMs)
      if (sent === 'timeout') return { delivery: 'uncertain' }
      await this.#settle(tab, SETTLE_MS)
      await tab.choosing
      return { delivery: 'unverified' }
    })
  }

  /** 확인 창이 뜨면 누르기가 끝나지 않으므로 창이 뜬 것도 보낸 것으로 본다 */
  async #send(tab: Tab, send: () => Promise<unknown>, deadlineMs: number): Promise<'done' | 'timeout'> {
    const dialog = new Promise<'done'>((resolve) => (tab.onDialog = () => resolve('done')))
    const work = send().then(
      () => 'done' as const,
      // 페이지가 닫혀 끝난 것과 도중에 실패한 것을 구분할 수 없다
      () => (tab.page.isClosed() ? ('done' as const) : ('timeout' as const)),
    )
    const limit = sleep(deadlineMs, 'timeout' as const, { ref: false })
    return Promise.race([work, dialog, limit]).finally(() => (tab.onDialog = undefined))
  }

  /** 조작으로 시작된 요청과 이동을 기다린다. 느린 응답을 반응 없음으로 보면 모델이 두 번 누른다 */
  async #settle(tab: Tab, limitMs: number): Promise<void> {
    const until = performance.now() + limitMs
    await sleep(TICK_MS)
    while (tab.pending.size > 0 && !tab.dialog && !tab.page.isClosed() && performance.now() < until)
      await sleep(TICK_MS)
    await sleep(TICK_MS)
  }

  /** 보낼 준비를 확인한다. 보낼 수 없으면 오류 코드다 */
  async #ready(
    tab: Tab,
    request: ActionRequest,
    options: ActionOptions,
  ): Promise<(() => Promise<unknown>) | ErrorCode> {
    const { page } = tab
    const timeout = options.deadlineMs
    const opened = tab.select
    if (request.kind !== 'scroll') tab.select = undefined
    switch (request.kind) {
      case 'click':
      case 'double_click':
      case 'right_click': {
        if (!('ref' in request.at)) {
          const at = await this.#point(tab, request.at)
          const button = request.kind === 'right_click' ? 'right' : 'left'
          return () => page.mouse.click(at.x, at.y, { button, clickCount: request.kind === 'double_click' ? 2 : 1 })
        }
        const option = /^option:(\d+)$/.exec(request.at.ref)?.[1]
        if (option !== undefined) {
          if (!opened) return 'STALE_OBSERVATION'
          const list = await this.#element(tab, opened.ref)
          return () => list.selectOption({ index: Number(option) }, { timeout })
        }
        const element = await this.#element(tab, request.at.ref)
        // 선택 상자를 누르면 페이지 밖의 메뉴가 열린다. 누르는 대신 항목을 관측에 보인다
        const options_ = request.kind === 'click' ? await optionsOf(element) : undefined
        if (options_) {
          const { ref } = request.at
          return async () => {
            await element.focus()
            tab.select = { ref, options: options_ }
          }
        }
        await element.click({ trial: true, timeout: Math.min(TRIAL_MS, timeout) })
        if (request.kind === 'double_click') return () => element.dblclick({ timeout })
        return () => element.click({ timeout, button: request.kind === 'right_click' ? 'right' : 'left' })
      }
      case 'type': {
        if (!request.ref) return 'NOT_SUPPORTED'
        const element = await this.#element(tab, request.ref)
        const names = await optionsOf(element)
        if (names) {
          const index = names.indexOf(request.text.trim())
          return index < 0 ? 'INVALID_ARGS' : () => element.selectOption({ index }, { timeout })
        }
        if (!(await element.isEditable().catch(() => false))) return 'TARGET_NOT_READY'
        if (await element.evaluate(isPicker)) return () => element.fill(request.text, { timeout })
        await element.evaluate(caretToEnd)
        const { keyboard } = page
        return () =>
          request.text.length > MAX_KEYSTROKES ? keyboard.insertText(request.text) : keyboard.type(request.text)
      }
      case 'key': {
        // 포커스가 다른 칸에 있으면 그 칸의 글자가 지워질 수 있다
        if (request.ref && !request.ref.startsWith('option:')) await (await this.#element(tab, request.ref)).focus()
        return () => page.keyboard.press(combo(request.keys))
      }
      case 'scroll': {
        if (!request.ref) return 'NOT_SUPPORTED'
        const element = await this.#element(tab, request.ref)
        const box = await element.boundingBox()
        if (!box) return 'TARGET_NOT_READY'
        const [dx, dy] = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[request.direction] as [
          number,
          number,
        ]
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
        return () => page.mouse.wheel(dx * request.amount * WHEEL_PX, dy * request.amount * WHEEL_PX)
      }
      case 'drag': {
        const from = await this.#point(tab, request.from)
        const to = await this.#point(tab, request.to)
        return async () => {
          await page.mouse.move(from.x, from.y)
          await page.mouse.down()
          try {
            await page.mouse.move(to.x, to.y, { steps: 10 })
          } finally {
            await page.mouse.up()
          }
        }
      }
      case 'focus_window':
        return async () => {
          await page.bringToFront()
          this.#active = tab
        }
      default:
        return request satisfies never
    }
  }

  /** 페이지 안의 좌표. 화면에 보이도록 먼저 옮긴다 */
  async #point(tab: Tab, place: Place): Promise<{ x: number; y: number }> {
    if ('windowPoint' in place) {
      const scale = this.#scale(await this.#info(tab, TRIAL_MS))
      return { x: place.windowPoint.x / scale, y: place.windowPoint.y / scale }
    }
    const element = await this.#element(tab, place.ref)
    await element.scrollIntoViewIfNeeded({ timeout: TRIAL_MS })
    const box = await element.boundingBox()
    if (!box) throw new CuError('TARGET_NOT_READY')
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  }

  /** 관측한 요소를 Playwright가 다룰 수 있는 것으로 바꾼다. 페이지가 바뀌었으면 찾지 못한다 */
  async #element(tab: Tab, ref: string): Promise<ElementHandle<Element>> {
    const [session, backendId] = ref.split(':').map(Number)
    const at = (await this.#sessions(tab)).find((s) => s.no === session)
    if (!at || !backendId) throw new CuError('STALE_OBSERVATION')
    const key = `__${randomUUID()}`
    const { object } = await at.cdp.send('DOM.resolveNode', { backendNodeId: backendId }).catch(() => {
      throw new CuError('STALE_OBSERVATION')
    })
    if (!object.objectId) throw new CuError('STALE_OBSERVATION')
    await at.cdp.send('Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: `function (key) {
        Object.defineProperty(globalThis, key, { value: this, configurable: true, enumerable: false })
      }`,
      arguments: [{ value: key }],
    })
    for (const frame of tab.page.frames()) {
      const handle = await frame
        .evaluateHandle((name) => {
          const world = globalThis as unknown as Record<string, unknown>
          const found = world[name]
          delete world[name]
          return found
        }, key)
        .catch(() => undefined)
      const element = handle?.asElement()
      if (element) return element as ElementHandle<Element>
    }
    throw new CuError('STALE_OBSERVATION')
  }

  #answer(tab: Tab, dialog: NonNullable<Tab['dialog']>, request: ActionRequest): (() => Promise<unknown>) | ErrorCode {
    const ref =
      request.kind === 'type' ? request.ref : request.kind === 'click' && 'ref' in request.at && request.at.ref
    const close = (work: () => Promise<void>) => () => {
      tab.dialog = undefined
      return work()
    }
    if (request.kind === 'type' && ref === 'dialog:text') return async () => void (dialog.text += request.text)
    if (ref === 'dialog:ok') return close(() => dialog.open.accept(dialog.text))
    if (ref === 'dialog:cancel') return close(() => dialog.open.dismiss())
    return 'TARGET_NOT_READY'
  }

  async releaseAll(): Promise<'released' | 'unsupported'> {
    await Promise.all(this.#tabs.map((tab) => (tab.dialog ? undefined : tab.page.mouse.up())))
    return 'released'
  }

  takeWebErrors(): WebReport {
    return this.#errors.take()
  }

  /** 디버그 포트에는 인증이 없어 쓰지 않을 때는 열어 두지 않는다 */
  async close(): Promise<void> {
    const browser = this.#browser
    const running = this.#running
    this.#browser = undefined
    this.#running = undefined
    this.#tabs = []
    this.#active = undefined
    if (browser?.isConnected()) {
      const cdp = await browser.newBrowserCDPSession().catch(() => undefined)
      await Promise.race([cdp?.send('Browser.close').catch(() => {}), sleep(TRIAL_MS, undefined, { ref: false })])
      await browser.close().catch(() => {})
    }
    if (running) await waitForExit(running)
  }
}

async function framesOf(cdp: CDPSession): Promise<{ id: string; url: string }[]> {
  const { frameTree } = await cdp.send('Page.getFrameTree')
  type Node = typeof frameTree
  const walk = (node: Node): { id: string; url: string }[] => [
    { id: node.frame.id, url: node.frame.unreachableUrl ? FAILED_PAGE : node.frame.url },
    ...(node.childFrames ?? []).flatMap(walk),
  ]
  return walk(frameTree)
}

/** 페이지의 확인 창. 누르는 이름에 내용을 넣어 삭제나 결제이면 승인을 묻게 한다 */
function dialogTree(windowId: string, { open, text }: NonNullable<Tab['dialog']>): Tree {
  const message = open.message()
  const button = (ref: string, name: string): TreeNode => ({ ref, role: 'button', name, enabled: true, visible: true })
  const leave = open.type() === 'beforeunload'
  return {
    windowId,
    complete: true,
    texts: [`[The page opened a ${open.type()} box. Answer it to go on.]`, ...(message ? [message] : [])],
    nodes: [
      ...(open.type() === 'prompt'
        ? [{ ...button('dialog:text', message), role: 'textfield', value: text } satisfies TreeNode]
        : []),
      button('dialog:ok', leave ? 'Leave page' : `OK: ${message}`),
      ...(open.type() === 'alert' ? [] : [button('dialog:cancel', leave ? 'Stay on page' : 'Cancel')]),
    ],
  }
}

/** 선택 상자이면 항목의 이름 */
const optionsOf = (element: ElementHandle<Element>): Promise<string[] | undefined> =>
  element.evaluate((el) =>
    el.tagName === 'SELECT' && !(el as HTMLSelectElement).multiple
      ? [...(el as HTMLSelectElement).options].map((option) => option.label.trim())
      : undefined,
  )

/** 날짜와 색처럼 글자를 이어 쓸 수 없는 입력란 */
const isPicker = (el: Element): boolean =>
  /^(date|time|month|week|datetime-local|color|range)$/.test((el as HTMLInputElement).type)

/** 이미 고른 입력란이면 그대로 둔다. 전체 선택한 뒤 바꿔 쓸 수 있어야 한다 */
function caretToEnd(el: Element): void {
  const active = (el.getRootNode() as Document | ShadowRoot).activeElement
  if (active === el) return
  const field = el as HTMLInputElement
  field.focus()
  if (field.isContentEditable) {
    const selection = getSelection()
    selection?.selectAllChildren(el)
    selection?.collapseToEnd()
    return
  }
  try {
    field.setSelectionRange(field.value.length, field.value.length)
  } catch {
    // 숫자와 이메일 입력란은 위치를 정할 수 없다. 고르면 끝에 놓인다
  }
}

const KEYS: Record<string, string> = {
  ...{ primary: 'ControlOrMeta', shift: 'Shift', enter: 'Enter', tab: 'Tab', escape: 'Escape', space: 'Space' },
  ...{ backspace: 'Backspace', delete: 'Delete', home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown' },
  ...{ up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight' },
}
const combo = (keys: string) =>
  keys
    .split('+')
    .map((key) => KEYS[key] ?? key)
    .join('+')

const refused = (errorCode: ErrorCode): Omit<ActionResult, 'elapsedMs'> => ({ delivery: 'not_sent', errorCode })

async function timed(work: () => Promise<Omit<ActionResult, 'elapsedMs'>>): Promise<ActionResult> {
  const from = performance.now()
  const result = await work().catch(() => ({ delivery: 'uncertain' as const }))
  return { ...result, elapsedMs: Math.round(performance.now() - from) }
}

async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  const late = Symbol()
  const result = await Promise.race([work, sleep(ms, late, { ref: false })])
  if (result === late) throw new CuError('TARGET_NOT_READY')
  return result as T
}

async function browserPid(browser: Browser, known: number): Promise<number> {
  if (known) return known
  const cdp = await browser.newBrowserCDPSession()
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo').catch(() => ({ processInfo: [] }))
  return processInfo.find((p) => p.type === 'browser')?.id ?? 0
}

/** 처음 만들 때만 적는다. 사용자가 전용 브라우저에서 바꾼 설정은 덮어쓰지 않는다 */
function writePreferences(profile: string): void {
  const path = join(profile, 'Default', 'Preferences')
  if (existsSync(path)) return
  mkdirSync(join(profile, 'Default'), { recursive: true, mode: 0o700 })
  writeFileSync(path, JSON.stringify(PREFERENCES), { mode: 0o600 })
}
