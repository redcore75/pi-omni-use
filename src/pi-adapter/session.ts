import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { type ExtensionAPI, type ExtensionContext, resizeImage } from '@earendil-works/pi-coding-agent'
import { DocFolder } from '../adapters/docs.ts'
import { systemRunner } from '../adapters/system-runner.ts'
import { cropPng, pngSize } from '../adapters/png.ts'
import { isSensitiveApp } from '../adapters/sensitive-apps.ts'
import { BrowserDriver, type BrowserOptions } from '../adapters/browser/page-driver.ts'
import { RoutingDriver } from '../adapters/browser/router.ts'
import { AgentDesktopDriver, bundledDriver } from '../adapters/drivers/agent-desktop.ts'
import { osExtras, osIndicator } from '../adapters/platform.ts'
import { type KeepAwake, osKeepAwake } from '../adapters/power.ts'
import { ContextMetrics } from '../core/context/context-metrics.ts'
import type { selectPrunes } from '../core/context/context-pruner.ts'
import { Controller } from '../core/controller.ts'
import { CuError } from '../core/errors.ts'
import type { AwakeHold, Clock, ControlIndicator, DesktopDriver } from '../core/ports.ts'
import { isEnded, type Run } from '../core/run.ts'
import { type Config, desktopTargets, isWeb, loadConfig, type TargetConfig } from '../schemas/config.ts'
import { cleanUp, EvidenceFiles, removeStrayCaptures } from '../store/evidence.ts'
import { appDirectory, dataDirProblem, freeBytes, makePrivate } from '../store/paths.ts'
import { SqliteStore } from '../store/sqlite.ts'
import { TestProcess } from '../workflows/test-process.ts'
import { modelProblem } from './model.ts'
import { cleanupNotice, deadlineNotice, pauseNotice } from './notices.ts'
import { finishTest, savePlan } from './test-files.ts'
import { PLAN_TOOLS, TEST_TOOLS, TOOL_NAMES, type ToolReply } from './tools.ts'

const HEARTBEAT_MS = 10_000
const ASK_MS = 60_000
const TOOLS = { NONE: TOOL_NAMES, PLAN: PLAN_TOOLS, TEST: TEST_TOOLS, DONE: TEST_TOOLS }

export interface Overrides {
  appDir?: string
  /** 데스크톱 드라이버. 웹 대상이 있으면 페이지 드라이버와 함께 쓴다 */
  driver?: DesktopDriver
  /** 시험에서 창 없는 브라우저를 켤 때 쓴다 */
  browser?: Partial<BrowserOptions>
  indicator?: ControlIndicator
  keepAwake?: KeepAwake
  /** 주기 검사 간격 */
  heartbeatMs?: number
  /** 성능 비교(scripts/perf)에서 정리 방식을 바꿀 때만 쓴다 */
  selectPrunes?: typeof selectPrunes
}

const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) => delay(Math.max(0, ms), undefined, signal ? { signal } : {}).catch(() => {}),
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex')

/** Pi 세션 하나에 묶인 자원. 실행을 시작할 때 만들고 세션이 끝날 때 닫는다 */
export class Session {
  readonly appDir: string
  controller: Controller | undefined
  config: Config | undefined
  readonly metrics = new ContextMetrics()
  readonly #pi: ExtensionAPI
  readonly #overrides: Overrides
  readonly #indicator: ControlIndicator | undefined
  readonly #keepAwake: KeepAwake | undefined
  #hold: AwakeHold | undefined
  /** 멈춘 동안에도 사용자가 로그인할 수 있게 켜 둔다 */
  #browser: { key: string; driver: BrowserDriver } | undefined
  #router: RoutingDriver | undefined
  /** 지금 실행의 테스트 프로세스와 참조 문서 */
  tests: TestProcess | undefined
  docs: DocFolder | undefined
  /** 같은 Pi에서 재개할 때 다시 묻지 않도록 기억한 답 */
  #awake: { runId: string | undefined; wanted: boolean } | undefined
  #store: SqliteStore | undefined
  #previousTools: string[] | undefined
  #phase: keyof typeof TOOLS | undefined
  #ctx: ExtensionContext | undefined
  #timer: NodeJS.Timeout | undefined
  /** 잠금이나 절전이 끝나 이어 갈 수 있을 때 부른다. 사용자에게 묻고 재개한다 */
  onBack: ((ctx: ExtensionContext, run: Run) => Promise<void>) | undefined
  /** 이번에 멈춘 뒤 이미 물었는지 */
  #offered = false
  #resuming = false

  constructor(pi: ExtensionAPI, overrides: Overrides) {
    this.#pi = pi
    this.#overrides = overrides
    // 모의 드라이버로 실행할 때는 실제 화면에 표시하지 않는다
    const warn = (message: string) => this.#ctx?.ui.notify(message, 'warning')
    this.#indicator = overrides.indicator ?? (overrides.driver ? undefined : osIndicator(process.platform, warn))
    // 컨테이너 안에서는 PC의 절전을 막을 수 없다
    const real = !overrides.driver && this.environment === 'local'
    this.#keepAwake = overrides.keepAwake ?? (real ? osKeepAwake(process.platform, process.env) : undefined)
    this.appDir = overrides.appDir ?? appDirectory(process.platform, process.env)
  }

  /** Docker용 시작 명령이 정한다. 모델이나 설정으로 바꿀 수 없다 */
  get environment(): 'local' | 'docker' {
    return process.env.PI_OMNI_USE_ENVIRONMENT === 'docker' ? 'docker' : 'local'
  }

  get configPath(): string {
    return join(this.appDir, 'config.json')
  }

  isActive(): boolean {
    return this.controller?.isActive() ?? false
  }

  /** 실행이 끝나도 Pi가 멈추기 전에는 다른 도구를 열지 않는다. 모델이 남은 목표를 쉘로 이어 할 수 있다(검증 기록 45장) */
  restrictsTools(): boolean {
    return this.isActive() || this.#previousTools !== undefined
  }

  /** Pi가 더 진행하지 않을 때 부른다 */
  settled(): void {
    if (!this.isActive()) this.#restoreTools()
  }

  #restoreTools(): void {
    if (this.#previousTools) this.#pi.setActiveTools(this.#previousTools)
    this.#previousTools = undefined
  }

  hasState(): boolean {
    return existsSync(join(this.appDir, 'state.db'))
  }

  store(): SqliteStore {
    this.#store ??= new SqliteStore(join(makePrivate(this.appDir), 'state.db'))
    return this.#store
  }

  readUserConfig(): unknown {
    return existsSync(this.configPath) ? readJson(this.configPath) : {}
  }

  loadConfig(ctx: ExtensionContext): Config {
    const project = join(ctx.cwd, '.pi', 'omni-use.json')
    const narrow = ctx.isProjectTrusted() && existsSync(project) ? readJson(project) : undefined
    return loadConfig(this.readUserConfig(), narrow)
  }

  addTarget(target: TargetConfig): void {
    const user = this.readUserConfig() as { targets?: unknown[] }
    const next = { version: 1, ...user, targets: [...(user.targets ?? []), target] }
    loadConfig(next)
    makePrivate(this.appDir)
    writeFileSync(this.configPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  }

  dataRoot(config: Config): string {
    const path = config.storage.dataDir ?? this.appDir
    const problem = config.storage.dataDir ? dataDirProblem(path) : undefined
    if (problem) throw new Error(`저장 위치를 쓸 수 없습니다. ${problem}`)
    makePrivate(path)
    if (freeBytes(path) < config.storage.minFreeBytes) throw new Error('디스크 여유 공간이 부족합니다.')
    return path
  }

  driver(config: Config, root = this.appDir): DesktopDriver {
    const desktop = this.#overrides.driver ?? this.agentDesktop(config, root)
    const targets = config.targets.filter(isWeb)
    this.#router = undefined
    if (targets.length === 0) return desktop
    this.#router = new RoutingDriver({
      desktop,
      browser: this.#openBrowser(config, root),
      isWeb: (id) => targets.some((t) => t.id === id),
      assist: config.browser.desktopAssist,
    })
    return this.#router
  }

  /** 설정이 그대로면 켜 둔 브라우저를 이어 쓴다 */
  #openBrowser(config: Config, root: string): BrowserDriver {
    const { allowedOrigins, debugBrowsers } = config.browser
    const targets = config.targets.filter(isWeb)
    const key = JSON.stringify([targets, allowedOrigins, debugBrowsers])
    if (this.#browser?.key === key) return this.#browser.driver
    void this.#browser?.driver.close()
    const ui = () => (this.#ctx?.hasUI ? this.#ctx.ui : undefined)
    const driver = new BrowserDriver({
      targets,
      allowedOrigins,
      browsers: debugBrowsers,
      profiles: join(makePrivate(this.appDir), 'browser'),
      platform: process.platform,
      env: process.env,
      capturePath: () => this.#capturePath(root),
      imageSize: pngSize,
      askOrigin: async (origin) =>
        ui()?.confirm(
          '등록하지 않은 주소로 이동했습니다. 읽고 조작하게 할까요?',
          `${origin}\n이번 실행에서만 허용합니다. 로그인 페이지이면 거부하고 직접 로그인하세요.`,
          { timeout: ASK_MS },
        ),
      chooseFile: async () =>
        (await ui()?.input('페이지가 올릴 파일을 요구합니다. 파일의 절대 경로', '비우면 올리지 않습니다'))?.trim(),
      ...this.#overrides.browser,
    })
    this.#browser = { key, driver }
    return driver
  }

  async #closeBrowser(): Promise<void> {
    const open = this.#browser
    this.#browser = undefined
    await open?.driver.close()
  }

  /** 저장 위치가 빠졌으면 그 자리에 새 폴더를 만들지 않는다 */
  #capturePath(root: string): string {
    const at = this.controller?.run?.dataRoot ?? root
    if (!existsSync(at)) throw new CuError('STORAGE_UNAVAILABLE')
    return join(makePrivate(join(at, 'captures')), `${randomUUID()}.png`)
  }

  agentDesktop(config: Config, root = this.appDir): AgentDesktopDriver {
    return new AgentDesktopDriver({
      command: bundledDriver(),
      home: join(this.appDir, 'driver'),
      targets: desktopTargets(config),
      platform: process.platform,
      env: process.env,
      capturePath: () => this.#capturePath(root),
      pidOf: (id) => (config.targets.some((t) => t.id === id && isWeb(t)) ? this.#browser?.driver.pid : undefined),
      imageSize: pngSize,
      ...osExtras(process.platform, process.env),
    })
  }

  /** 기간이 지났거나 전체 용량을 넘긴 끝난 실행을 지운다. 설정을 읽을 수 없으면 기준을 모르므로 지우지 않는다 */
  cleanUp(ctx: ExtensionContext): void {
    let config: Config
    try {
      config = this.loadConfig(ctx)
    } catch {
      return
    }
    for (const root of new Set([this.appDir, config.storage.dataDir ?? this.appDir]))
      removeStrayCaptures(join(root, 'captures'), Date.now())
    const notice = cleanupNotice(cleanUp(this.store(), config.storage, Date.now()))
    if (notice) ctx.ui.notify(notice, 'warning')
  }

  /** 다른 실행이 진행 중이거나 모델이 조건에 맞지 않으면 던진다 */
  assertFree(ctx: ExtensionContext): void {
    if (this.isActive() && this.controller?.run?.state !== 'PAUSED') {
      throw new Error('이미 진행 중인 실행이 있습니다. /cu-stop으로 끝낸 뒤 시작하세요.')
    }
    const problem = modelProblem(ctx.model)
    if (problem) throw new Error(problem)
  }

  /** 실행을 시작하거나 이어 가기 전에 설정과 자원을 준비한다 */
  prepare(
    ctx: ExtensionContext,
    docsDir?: string | null,
  ): { controller: Controller; config: Config; dataRoot: string; configHash: string } {
    this.assertFree(ctx)
    const config = this.loadConfig(ctx)
    const dataRoot = this.dataRoot(config)
    this.docs = docsDir ? new DocFolder(docsDir, config.test) : undefined
    this.#ctx = ctx
    this.config = config
    const newId = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`
    this.tests = new TestProcess({
      store: this.store().tests,
      clock: systemClock,
      targets: config.targets,
      checks: config.test.systemChecks,
      tasks: config.test.systemTasks,
      newId,
      docs: this.docs,
    })
    this.controller = new Controller({
      store: this.store(),
      driver: this.driver(config, dataRoot),
      evidence: new EvidenceFiles(this.store(), config.storage, () => Date.now()),
      clock: systemClock,
      config,
      pid: process.pid,
      hash,
      newId,
      tests: this.tests,
      system: systemRunner(process.env),
      showPlan: (run) => savePlan(this, run, config),
      askText: async (title) => (this.#ctx?.hasUI ? this.#ctx.ui.input(title) : undefined),
      isSensitive: (id) => {
        const app = desktopTargets(config).find((t) => t.id === id)?.app
        return [app?.windows?.path, app?.macos?.bundleId, app?.x11?.wmClass].some(
          (name) => name && isSensitiveApp(name),
        )
      },
      ask: async (title, message, timeoutMs) => {
        const at = this.#ctx
        if (!at?.hasUI) return undefined
        return at.ui.confirm(title, message, timeoutMs ? { timeout: timeoutMs } : {})
      },
      loadImage: async (path, maxLongEdge, cropPx) => {
        const bytes = readFileSync(path)
        const size = { maxWidth: maxLongEdge, maxHeight: maxLongEdge }
        const image = await resizeImage(cropPx ? cropPng(bytes, cropPx) : bytes, 'image/png', size)
        return image ? { data: image.data, mimeType: image.mimeType } : undefined
      },
      onState: (run) => this.#onState(run),
      notify: (message) => this.#ctx?.ui.notify(message, 'info'),
      onPoint: async (at) => this.#indicator?.point(at),
      onSlowModel: (seconds, stopped) => {
        if (stopped) return this.#ctx?.abort()
        this.#ctx?.ui.notify(
          `모델의 답이 ${seconds}초째 끝나지 않았습니다. 기다리는 중이며 Esc로 멈출 수 있습니다.`,
          'info',
        )
      },
      onWindow: async (windowId) => {
        const window = this.#router ? await this.#router.osWindow(windowId) : windowId
        if (window && this.controller?.run?.state === 'RUNNING') await this.#indicator?.show(window)
        // 켜는 동안 멈췄으면 남기지 않는다
        if (this.#isStopped()) await this.#indicator?.hide()
      },
    })
    return { controller: this.controller, config, dataRoot, configHash: hash(JSON.stringify(config)) }
  }

  /** 시작을 확인받을 때 보여 줄 절전 안내 */
  awakeNotice(config: Config): string {
    if (this.environment === 'docker')
      return '컨테이너에서는 PC의 절전을 막지 못합니다. PC가 잠들면 멈추므로 PC의 절전 설정을 확인하세요.'
    if (!this.#keepAwake) return '이 OS에서는 절전을 막지 못합니다. PC가 잠들거나 잠기면 조작이 멈춥니다.'
    if (config.run.keepAwake === 'on') return '실행하는 동안 PC가 잠들거나 화면이 꺼지지 않게 합니다.'
    return 'PC가 잠들거나 잠기면 조작이 멈춥니다.'
  }

  /** 실행을 시작하거나 재개하기 직전에 절전 방지를 켠다. 사용자가 그만두기로 했으면 false */
  async holdAwake(ctx: ExtensionContext, config: Config, runId?: string): Promise<boolean> {
    if (!this.#keepAwake || config.run.keepAwake === 'off') return true
    const remembered = runId !== undefined && this.#awake?.runId === runId ? this.#awake.wanted : undefined
    const wanted =
      config.run.keepAwake === 'on' ||
      (remembered ??
        (await ctx.ui.confirm(
          '실행하는 동안 PC가 잠들지 않게 할까요?',
          [
            '끝나거나 멈추면 바로 풉니다. PC의 전원 설정은 바꾸지 않습니다.',
            '화면도 꺼지지 않으므로 자리를 비우면 다른 사람이 볼 수 있습니다.',
            '직접 잠그거나, 덮개를 닫거나, 화면 보호기나 회사 정책으로 잠기는 것은 막지 못합니다.',
            '거부해도 실행은 시작합니다.',
          ].join('\n'),
        )))
    this.#awake = { runId, wanted }
    if (!wanted) return true
    await this.releaseAwake()
    const result = await this.#keepAwake()
    if (result.held) {
      this.#hold = result.hold
      return true
    }
    return ctx.ui.confirm('절전을 막지 못했습니다. 그래도 진행할까요?', result.reason)
  }

  /** doctor가 쓴다. 잠깐 켰다가 바로 푼다 */
  async checkAwake(): Promise<{ ok: boolean; detail: string }> {
    if (this.#hold) return { ok: true, detail: '켜져 있음' }
    // 막지 못해도 실행할 수 있으므로 문제로 보지 않는다
    const result = await this.#keepAwake?.()
    if (!result) return { ok: true, detail: '이 환경에서는 쓸 수 없음. 잠들거나 잠기면 조작이 멈춥니다.' }
    if (!result.held) return { ok: true, detail: `쓸 수 없음. ${result.reason}` }
    await result.hold.release()
    return { ok: true, detail: '쓸 수 있음' }
  }

  /** 시작하지 못했거나 세션이 끝났을 때 잡아 둔 것을 모두 놓는다 */
  async release(): Promise<void> {
    await Promise.all([this.releaseAwake(), this.#closeBrowser()])
  }

  async releaseAwake(): Promise<void> {
    const hold = this.#hold
    this.#hold = undefined
    await hold?.release()
  }

  async call(ctx: ExtensionContext, work: (controller: Controller) => Promise<ToolReply>): Promise<ToolReply> {
    this.#ctx = ctx
    if (!this.controller)
      return { text: JSON.stringify({ ok: false, delivery: 'not_sent', error: 'SESSION_UNAVAILABLE' }) }
    return work(this.controller)
  }

  async close(): Promise<void> {
    this.controller?.pause('session_closed')
    clearInterval(this.#timer)
    this.#store?.close()
    this.#store = undefined
    this.controller = undefined
    await Promise.all([this.#indicator?.hide(), this.release()])
  }

  #isStopped(): boolean {
    const state = this.controller?.run?.state
    return state === undefined || state === 'PAUSED' || isEnded(state)
  }

  #onState(run: Run): void {
    if (run.state === 'PAUSED' || isEnded(run.state)) {
      void this.#indicator?.hide()
      void this.releaseAwake()
    } else if (this.#awake) this.#awake.runId = run.runId
    if (run.state === 'RUNNING') this.#offered = false
    this.#ctx?.ui.setStatus('cu', isEnded(run.state) ? undefined : `CU ${run.state}`)
    const notice = run.state === 'PAUSED' ? pauseNotice(run.stateReason, process.platform) : undefined
    if (notice) this.#ctx?.ui.notify(`실행을 멈췄습니다. ${notice}\n이어서 하려면 /cu-resume ${run.runId}`, 'warning')
    if (isEnded(run.state)) {
      void this.#closeBrowser()
      if (this.tests?.phase(run.runId)) this.#ctx?.ui.notify(finishTest(this, run), 'info')
      clearInterval(this.#timer)
      this.#timer = undefined
      const busy = this.#ctx?.isIdle() === false
      if (run.state === 'DEADLINE') {
        this.#ctx?.ui.notify(deadlineNotice(run, this.store().latestCheckpoint(run.runId)?.doneSteps ?? []), 'warning')
        if (busy) this.#ctx?.abort()
      }
      if (!busy) this.#restoreTools()
      return
    }
    if (!this.#previousTools) {
      this.#previousTools = this.#pi.getActiveTools().filter((name) => !name.startsWith('cu_'))
      this.#phase = undefined
    }
    const phase = this.tests?.phase(run.runId) ?? 'NONE'
    if (phase !== this.#phase) this.#pi.setActiveTools([...TOOLS[phase]])
    this.#phase = phase
    this.#timer ??= setInterval(() => void this.#beat(), this.#overrides.heartbeatMs ?? HEARTBEAT_MS).unref()
  }

  /** 재개는 한 번에 하나만 한다. /cu-resume과 잠금 해제 뒤의 질문이 겹치면 두 번 이어 갈 수 있다 */
  async resumeOnce(work: () => Promise<void>): Promise<void> {
    if (this.#resuming) throw new Error('이어서 할지 이미 묻고 있습니다.')
    this.#resuming = true
    try {
      await work()
      // 사용자가 답했으면 거부했더라도 다시 묻지 않는다
      this.#offered = this.controller?.run?.state !== 'RUNNING'
    } finally {
      this.#resuming = false
    }
  }

  async #beat(): Promise<void> {
    const { controller } = this
    await controller?.heartbeat()
    const ctx = this.#ctx
    const busy = () => this.#offered || this.#resuming || !ctx?.isIdle() || this.controller !== controller
    if (this.config?.run.onUnlock !== 'ask' || !ctx?.hasUI || busy()) return
    // 확인하는 동안 사용자가 /cu-resume을 실행했을 수 있다
    if (!(await controller?.canOfferResume()) || busy()) return
    const run = controller?.run
    if (!run) return
    this.#offered = true
    // 답을 기다리는 동안에도 주기 검사는 계속한다
    await this.onBack?.(ctx, run)
  }
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new Error(`설정 파일을 읽을 수 없습니다: ${path}`)
  }
}
