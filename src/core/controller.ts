import type { Config } from '../schemas/config.ts'
import type { ActArgs, FinishArgs, NoteArgs, ObserveArgs, WaitArgs } from '../schemas/tools.ts'
import { type ActionContext, performAction } from './action.ts'
import type { ImageTransform } from './coordinates.ts'
import { CuError, type ErrorCode, NEXT } from './errors.ts'
import { type Observation, ObservationTracker } from './observation.ts'
import type { Capture, Clock, DesktopDriver, Point, WindowInfo } from './ports.ts'
import { type Checkpoint, isEnded, type Run, type RunState, type RunStore, type SentAction } from './run.ts'

const LEASE_MS = 30_000
const QUERY_MS = 5_000
const POLL_MS = 300
const MAX_INVALID = 3
const PAUSING: readonly ErrorCode[] = [
  'USER_TAKEOVER',
  'ACCESS_DENIED',
  'SESSION_UNAVAILABLE',
  'LEASE_LOST',
  'STORAGE_UNAVAILABLE',
  'DRIVER_FAILED',
]

export interface Reply {
  text: string
  image?: { data: string; mimeType: string }
}

export interface ControllerDeps {
  store: RunStore
  driver: DesktopDriver
  clock: Clock
  config: Config
  pid: number
  hash(text: string): string
  newId(prefix: string): string
  /** 터미널처럼 입력마다 승인받을 대상인지 */
  isSensitive(targetId: string): boolean
  /** 물을 수 없으면 undefined */
  ask(title: string, message: string, timeoutMs?: number): Promise<boolean | undefined>
  loadImage(capture: Capture, maxLongEdge: number): Promise<{ data: string; mimeType: string } | undefined>
  /** 상태가 바뀔 때마다 부른다. 끝났으면 도구 구성을 되돌린다 */
  onState(run: Run): void
  /** 볼 창을 정할 때마다 부른다. 끝난 뒤에 화면을 읽고 조작한다 */
  onWindow?(windowId: string): Promise<void>
  /** 조작을 보내기 직전에 누르거나 입력할 화면 좌표로 부른다 */
  onPoint?(at: Point): Promise<void>
}

export interface StartInput {
  goal: string
  targetId: string
  physicalInput: boolean
  configHash: string
  dataRoot: string
  environment: 'local' | 'docker'
}

export const NO_CHANGE = 'Sent, but no change was found. It may still have worked. Check before doing it again.'
/** 스크롤은 가끔 먹지 않는다. 한 번만 보고 끝이라고 하면 모델이 목록 중간을 끝으로 답한다(검증 기록 34장) */
export const NOT_MOVED =
  'Sent, but nothing moved. Scrolls sometimes fail, so this does not show that it is the end. Send the same scroll once more now to find out.'
/** 사용자가 마우스를 움직이거나 다른 창을 앞으로 꺼내면 생긴다(검증 기록 39장) */
export const INTERRUPTED =
  'The scroll was interrupted by the mouse or another window, so nothing moved. This does not show that it is the end. Send the same scroll again.'
/** 끝에 닿은 줄 모르면 모델이 스크롤을 되풀이하며 끝내지 않는다 */
export const AT_END =
  'Nothing moved twice in a row. This is most likely the end in that direction, so do not scroll it that way again. If the screen shows what the goal asks for, call cu_finish.'

/** 실행 상태를 바꾸는 유일한 곳. 한 Pi 세션에 하나 */
export class Controller {
  readonly #d: ControllerDeps
  #runId: string | undefined
  #epoch = 0
  #tracker: ObservationTracker | undefined
  #actedThisTurn = false
  #textPending = false
  /** 마지막 조작이 헛돈 스크롤이면 그 대상과 방향 */
  #stuck: string | undefined
  #sentBeforeResume: SentAction[] = []
  #invalid = 0
  #repeatRejected = false
  #stopReason: string | undefined

  constructor(deps: ControllerDeps) {
    this.#d = deps
  }

  get run(): Run | undefined {
    return this.#runId ? this.#d.store.getRun(this.#runId) : undefined
  }

  /** 일시정지 중에도 다른 도구를 다시 열지 않는다 */
  isActive(): boolean {
    const run = this.run
    return run !== undefined && !isEnded(run.state)
  }

  async start(input: StartInput): Promise<Run> {
    const { store, clock, config, newId } = this.#d
    if (this.isActive()) throw new Error('이미 진행 중인 실행이 있습니다. /cu-stop으로 끝낸 뒤 시작하세요.')
    if (!config.targets.some((t) => t.id === input.targetId)) throw new Error('등록하지 않은 대상입니다.')
    await this.#checkSession()
    const now = clock.now()
    const runId = newId('run')
    store.createRun(
      { runId, ...input, deadlineAt: now + config.run.maxMinutes * 60_000, maxActions: config.run.maxActions },
      now,
    )
    this.#attach(runId, input.targetId)
    store.saveCheckpoint(runId, { goal: input.goal, targetId: input.targetId, doneSteps: [], nextStep: '' }, now)
    if (!this.#takeLease()) {
      this.#move('CANCELLED', 'lease')
      throw new Error('다른 Pi가 화면을 조작하고 있습니다.')
    }
    const run = this.#announce()
    await this.#showWindow(run)
    return run
  }

  /** unknownResolved는 사용자가 미확정 조작의 결과를 확인해 준 경우에만 넘긴다 */
  async resume(runId: string, configHash: string, unknownResolved: Map<string, boolean>): Promise<Run> {
    const { store, clock } = this.#d
    if (this.isActive() && this.#runId !== runId) throw new Error('다른 실행이 진행 중입니다.')
    store.recover(clock.now())
    let run = store.getRun(runId)
    if (!run) throw new Error('실행을 찾을 수 없습니다.')
    if (run.state === 'WAIT_APPROVAL') {
      store.transition(runId, 'WAIT_APPROVAL', 'PAUSED', clock.now(), { reason: 'approval' })
      run = store.getRun(runId) ?? run
    }
    if (run.state !== 'PAUSED') throw new Error(`이어 갈 수 없는 상태입니다: ${run.state}`)
    if (clock.now() >= run.deadlineAt) {
      store.transition(runId, 'PAUSED', 'DEADLINE', clock.now())
      throw new Error('실행 기한이 지났습니다.')
    }
    if (run.configHash !== configHash) throw new Error('시작할 때와 설정이 다릅니다. 새로 시작하세요.')
    for (const action of store.unknownActions(runId)) {
      const happened = unknownResolved.get(action.actionId)
      if (happened === undefined) throw new Error('결과를 모르는 조작을 먼저 확인해야 합니다.')
      store.settleAction(action.actionId, 'UNKNOWN', happened ? 'VERIFIED' : 'FAILED', clock.now())
    }
    await this.#checkSession()
    this.#attach(runId, run.targetId)
    this.#sentBeforeResume = store.sentSinceCheckpoint(runId)
    if (!this.#takeLease()) throw new Error('다른 Pi가 화면을 조작하고 있습니다.')
    if (!store.transition(runId, 'PAUSED', 'RUNNING', clock.now())) {
      store.releaseLease(runId, this.#epoch)
      throw new Error('실행 상태가 바뀌었습니다. 다시 시도하세요.')
    }
    const now = this.#announce()
    await this.#showWindow(now)
    return now
  }

  pause(reason: string): void {
    this.#move('PAUSED', reason)
  }

  stop(): void {
    this.#move('CANCELLED', 'user')
  }

  /** lease를 연장하고 기한을 확인한다. 주기적으로 부른다 */
  heartbeat(): void {
    const run = this.run
    if (!run || isEnded(run.state)) return
    if (this.#d.clock.now() >= run.deadlineAt) this.#move('DEADLINE', 'time')
    else if (run.state !== 'PAUSED' && !this.#takeLease()) this.pause('lease')
  }

  newTurn(): void {
    this.#actedThisTurn = false
  }

  /** 모델이 형식에 맞지 않는 호출을 계속하면 멈춘다 */
  recordInvalidCall(): void {
    if (++this.#invalid >= MAX_INVALID) this.pause('invalid_calls')
  }

  /** Compact나 정리로 이전 관측이 컨텍스트에서 사라졌을 때 */
  forgetBase(): void {
    this.#tracker?.forgetBase()
  }

  setTight(tight: boolean): void {
    this.#tracker?.setTight(tight)
  }

  compactStarted(): void {
    if (this.run?.state === 'RUNNING') this.#move('COMPACTING')
  }

  compactEnded(ok: boolean, reason?: string): void {
    if (this.run?.state !== 'COMPACTING') return
    this.forgetBase()
    this.#move(ok ? 'RUNNING' : 'PAUSED', reason)
  }

  async reserveContinuation(): Promise<{ allowed: false } | { allowed: true; instruction: string }> {
    const run = this.run
    if (!run) return { allowed: false }
    const { store, clock, config } = this.#d
    const decision = store.reserveContinuation(run.runId, clock.now(), config.run)
    if (decision.allowed) return { allowed: true, instruction: this.summary() ?? run.goal }
    if (decision.reason === 'budget') this.#move('DEADLINE', 'budget')
    else this.#stopReason = decision.reason
    return { allowed: false }
  }

  /** Pi가 더 진행하지 않는다. 이어 가기가 거절됐거나 사용자가 중단했거나 모델이 실패했다 */
  async recordSettled(aborted: boolean): Promise<void> {
    const reason = aborted ? 'user' : (this.#stopReason ?? 'model_stopped')
    this.#stopReason = undefined
    const run = this.run
    if (run && !isEnded(run.state) && run.state !== 'PAUSED') this.pause(reason)
  }

  /** 이어 가기, 재개, Compact 뒤에 모델에 다시 알려 줄 상태 */
  summary(): string | undefined {
    const run = this.run
    if (!run) return undefined
    const point = this.#d.store.latestCheckpoint(run.runId)
    const unknown = this.#d.store.unknownActions(run.runId).map((a) => a.kind)
    const sent = this.#d.store.sentSinceCheckpoint(run.runId).slice(-10)
    const done = point?.doneSteps.slice(-10) ?? []
    // 목표는 사용자가 쓴 그대로 넣는다. JSON으로 감싸면 모델이 이스케이프 문자까지 입력할 수 있다
    return [
      `Goal: ${run.goal}`,
      `Target app ID: ${run.targetId}`,
      ...(done.length ? ['Steps you noted as done:', ...done.map((step) => `- ${oneLine(step)}`)] : []),
      ...(sent.length
        ? [
            ...(point?.nextStep ? [`Then you planned: ${oneLine(point.nextStep)}`] : []),
            `${point?.nextStep ? 'After that plan, these' : 'These'} actions were already sent to the app:`,
            ...sent.map((action) => `- ${describe(action)}`),
            point?.nextStep
              ? 'So the plan has most likely been carried out already. Do not repeat it. Do the part of the goal that comes after it.'
              : 'Do not repeat them. Do the part of the goal that comes after them.',
          ]
        : [`Next step: ${point?.nextStep ? oneLine(point.nextStep) : 'Check the current screen with cu_observe.'}`]),
      ...(unknown.length ? [`Actions with an unknown result: ${unknown.join(', ')}`] : []),
      `Actions left: ${run.maxActions - run.actionCount}. Call cu_finish if the goal is done.`,
    ].join('\n')
  }

  observe(args: ObserveArgs): Promise<Reply> {
    return this.#guard(async (run) => {
      if (args.targetId !== run.targetId) throw new CuError('POLICY_DENIED')
      if (args.region) throw new CuError('NOT_SUPPORTED', 'region')
      const { observation, image, others } = await this.#look(run, args.mode ?? 'auto')
      const body = this.#mustTracker().render(observation, args.query)
      return {
        body: { ok: true, ...body, ...(others.length ? { otherWindows: others } : {}) },
        ...(image ? { image } : {}),
      }
    })
  }

  act(args: ActArgs, signal?: AbortSignal): Promise<Reply> {
    return this.#guard(async (run) => {
      if (this.#actedThisTurn) throw new CuError('ONE_ACTION_PER_TURN')
      this.#actedThisTurn = true
      if (!this.#takeLease()) throw new CuError('LEASE_LOST')
      const outcome = await performAction(args, this.#actionContext(run, signal))
      this.#repeatRejected = false
      if (args.action === 'type' && outcome.delivery !== 'not_sent') this.#textPending = outcome.status !== 'VERIFIED'
      const { after, error } = outcome
      const unchanged = outcome.status === 'FAILED' && !error
      const scroll =
        unchanged && !outcome.interrupted && args.action === 'scroll'
          ? `${args.direction} ${args.elementId}`
          : undefined
      const note = outcome.interrupted ? INTERRUPTED : !scroll ? NO_CHANGE : scroll === this.#stuck ? AT_END : NOT_MOVED
      this.#stuck = scroll
      // 보내기 전에 사용자가 취소한 것은 화면 문제가 아니다
      const cancelled = signal?.aborted && error === 'SESSION_UNAVAILABLE' && outcome.delivery === 'not_sent'
      if (error && PAUSING.includes(error)) this.pause(cancelled ? 'user' : error)
      return {
        body: {
          ok: outcome.status === 'VERIFIED',
          actionId: outcome.actionId,
          delivery: outcome.delivery,
          ...(error ? { error, next: NEXT[error] } : {}),
          ...(unchanged ? { note } : {}),
          ...(after ? { observation: this.#mustTracker().render(after) } : {}),
        },
      }
    })
  }

  wait(args: WaitArgs, signal?: AbortSignal): Promise<Reply> {
    return this.#guard(async (run) => {
      const { clock } = this.#d
      if (args.condition === 'element_visible' && !args.value)
        throw new CuError('INVALID_ARGS', 'element_visible needs value')
      const until = Math.min(clock.now() + args.timeoutMs, run.deadlineAt)
      const first = this.#mustTracker().latest
      let met = args.condition === 'duration'
      if (met) await clock.sleep(until - clock.now(), signal)
      let { observation } = await this.#look(run, 'structure')
      const holds = (now: Observation): boolean => {
        if (args.condition === 'element_visible')
          return [...now.elements.map((e) => e.label), ...now.texts].some((label) => label.includes(args.value ?? ''))
        if (args.condition === 'window_changed') {
          return now.window.id !== first?.window.id || now.window.title !== first.window.title
        }
        return JSON.stringify([now.elements, now.texts]) !== JSON.stringify([first?.elements, first?.texts])
      }
      while (!met && !(met = holds(observation)) && clock.now() < until && !signal?.aborted) {
        await clock.sleep(POLL_MS, signal)
        observation = (await this.#look(run, 'structure')).observation
      }
      return { body: { ok: true, met, ...this.#mustTracker().render(observation) } }
    })
  }

  note(args: NoteArgs): Promise<Reply> {
    return this.#guard(async (run) => {
      const { store, clock } = this.#d
      const last = store.latestCheckpoint(run.runId)
      // 같은 메모를 또 저장하면 그 사이에 보낸 조작이 재개 안내에서 빠져 같은 입력이 두 번 갈 수 있다
      if (last?.doneSteps.at(-1) === args.done && last.nextStep === args.next) return { body: { ok: true } }
      const point: Checkpoint = {
        goal: run.goal,
        targetId: run.targetId,
        doneSteps: [...(last?.doneSteps ?? []), args.done],
        nextStep: args.next,
      }
      store.saveCheckpoint(run.runId, point, clock.now())
      return { body: { ok: true } }
    })
  }

  /** 모델의 완료 선언만으로 끝내지 않는다. 완료 조건 입력(DEC-204)이 정해지기 전에는 항상 사용자가 확인한다. */
  finish(args: FinishArgs): Promise<Reply> {
    return this.#guard(async (run) => {
      const { store, ask } = this.#d
      if (store.unknownActions(run.runId).length > 0) throw new CuError('DELIVERY_UNKNOWN')
      this.#move('VERIFYING')
      try {
        await this.#look(run, 'structure')
      } catch (error) {
        this.#move('RUNNING')
        throw error
      }
      this.#move('WAIT_APPROVAL', 'finish')
      const done = await ask('작업이 끝났나요?', `목표: ${run.goal}\n모델의 설명: ${args.reason}`)
      if (done === undefined) return { body: { ok: false, next: 'Waiting for the user to confirm. Stop.' } }
      if (this.run?.state !== 'WAIT_APPROVAL') throw new CuError('SESSION_UNAVAILABLE')
      if (!done) {
        this.#move('RUNNING')
        return { body: { ok: false, next: 'The user says it is not done. Check what is left.' } }
      }
      this.#move('COMPLETED', undefined, 'user')
      return { body: { ok: true, verifiedBy: 'user' } }
    })
  }

  async #guard(work: (run: Run) => Promise<{ body: object; image?: Reply['image'] }>): Promise<Reply> {
    try {
      const run = this.run
      if (!run || run.state !== 'RUNNING') throw new CuError('SESSION_UNAVAILABLE')
      if (this.#d.clock.now() >= run.deadlineAt) throw new CuError('BUDGET_EXCEEDED')
      const { body, image } = await work(run)
      this.#invalid = 0
      return { text: JSON.stringify(body), ...(image ? { image } : {}) }
    } catch (error) {
      // 원인을 모르는 오류의 내용은 모델에 보내지 않는다
      const code = error instanceof CuError ? error.code : 'DRIVER_FAILED'
      this.#onError(code)
      const detail = error instanceof CuError && code === 'INVALID_ARGS' ? { detail: error.message } : {}
      return { text: JSON.stringify({ ok: false, delivery: 'not_sent', error: code, ...detail, next: NEXT[code] }) }
    }
  }

  #onError(code: ErrorCode): void {
    const run = this.run
    if (!run || run.state !== 'RUNNING') return
    this.#d.store.addEvent(run.runId, 'tool_error', 'warn', { code }, this.#d.clock.now())
    if (code === 'INVALID_ARGS') this.recordInvalidCall()
    else if (code === 'BUDGET_EXCEEDED') this.#move('DEADLINE', 'budget')
    else if (PAUSING.includes(code)) this.pause(code)
    else if (code === 'NOT_SUPPORTED') {
      if (this.#repeatRejected) this.pause('repeated_action')
      this.#repeatRejected = true
    }
  }

  async #look(run: Run, mode: 'auto' | 'structure' | 'visual') {
    const { driver, store, clock, config, hash } = this.#d
    const windows = await this.#query(() => driver.listWindows(run.targetId, { deadlineMs: QUERY_MS }))
    const window = pickWindow(windows, this.#mustTracker().latest?.window)
    if (!window) throw new CuError('TARGET_NOT_READY')
    await this.#d.onWindow?.(window.id)
    const tree = await this.#query(() => driver.getTree(window.id, { deadlineMs: QUERY_MS }))
    const usable = tree.nodes.some((n) => n.visible)
    let transform: ImageTransform | undefined
    let image: Reply['image']
    if (mode === 'visual' || (mode === 'auto' && !usable)) {
      // 암호 입력란이 보이면 캡처하지 않는다
      if (tree.nodes.some((n) => n.secure && n.visible)) throw new CuError('POLICY_DENIED')
      const capture = await driver.capture(window.id, { deadlineMs: QUERY_MS }).catch(() => undefined)
      if (!capture || capture.windowId !== window.id) throw new CuError('CAPTURE_FAILED')
      image = await this.#d.loadImage(capture, config.context.maxImageLongEdge)
      if (!image) throw new CuError('CAPTURE_FAILED')
      transform = {
        cropPx: { x: 0, y: 0, width: capture.widthPx, height: capture.heightPx },
        captureWidthPx: capture.widthPx,
        captureHeightPx: capture.heightPx,
        window: capture.windowBounds,
      }
    }
    const observation = this.#mustTracker().record(window, tree, transform)
    store.recordObservation({
      observationId: observation.id,
      runId: run.runId,
      targetId: run.targetId,
      windowId: window.id,
      mode: image ? 'visual' : 'structure',
      contentHash: hash(observation.signature),
      complete: observation.complete,
      now: clock.now(),
    })
    const others = windows.filter((w) => w.id !== window.id).map((w) => ({ id: w.id, title: w.title.slice(0, 80) }))
    return { observation, image, others }
  }

  /** 조회는 화면을 바꾸지 않으므로 다시 시도할 수 있다 */
  async #query<T>(work: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await work()
      } catch (error) {
        if (error instanceof CuError && error.code !== 'DRIVER_FAILED') throw error
        if (attempt >= 2) throw new CuError('DRIVER_FAILED')
      }
    }
  }

  #actionContext(run: Run, signal: AbortSignal | undefined): ActionContext {
    const { store, driver, clock, config, hash, newId, ask, isSensitive } = this.#d
    return {
      run,
      epoch: this.#epoch,
      observation: this.#mustTracker().latest,
      sensitiveTarget: isSensitive(run.targetId),
      allowClipboard: config.policy.allowClipboard,
      textPending: this.#textPending,
      sentBeforeResume: this.#sentBeforeResume,
      ...(signal ? { signal } : {}),
      store,
      driver,
      clock,
      hash,
      newId,
      approve: (r) =>
        ask('이 조작을 허용할까요?', `창: ${r.window}\n조작: ${r.action}\n영향: ${r.effect}`, r.timeoutMs),
      observe: async () => {
        const { observation } = await this.#look(run, 'structure')
        this.#mustTracker().forgetSame()
        return observation
      },
      ...(this.#d.onPoint ? { onPoint: this.#d.onPoint } : {}),
    }
  }

  /**
   * 모델이 화면을 보기 전에 조작할 창을 맨 위로 올려 보인다. 창이 없거나 읽지 못하면 다음 관측에서 처리한다.
   * 시작하거나 재개할 때만 올린다. 조작마다 올리면 사용자가 다른 앱에서 치던 글자가 이 창에 들어갈 수 있다.
   */
  async #showWindow(run: Run): Promise<void> {
    const windows = await this.#d.driver.listWindows(run.targetId, { deadlineMs: QUERY_MS }).catch(() => [])
    const window = pickWindow(windows, undefined)
    if (!window) return
    // 올리지 못해도 가려진 창을 그대로 조작할 수 있으므로 계속한다
    await this.#d.driver.raise(window.id, { deadlineMs: QUERY_MS }).catch(() => {})
    await this.#d.onWindow?.(window.id)
  }

  async #checkSession(): Promise<void> {
    const caps = await this.#d.driver.capabilities({ deadlineMs: QUERY_MS })
    if (!caps.sessionReady) throw new Error(`화면을 조작할 수 없습니다: ${caps.problem ?? '원인 미상'}`)
  }

  #attach(runId: string, targetId: string): void {
    const { context } = this.#d.config
    this.#runId = runId
    this.#tracker = new ObservationTracker(
      targetId,
      {
        maxElements: context.maxElements,
        maxBytes: context.maxTextBytes,
        maxDeltaBytes: Math.floor(context.maxTextBytes / 2),
        maxDeltas: 20,
      },
      () => this.#d.newId('obs'),
    )
    this.#textPending = false
    this.#stuck = undefined
    this.#invalid = 0
    this.#repeatRejected = false
    this.#actedThisTurn = false
    this.#stopReason = undefined
  }

  #mustTracker(): ObservationTracker {
    if (!this.#tracker) throw new CuError('SESSION_UNAVAILABLE')
    return this.#tracker
  }

  #takeLease(): boolean {
    if (!this.#runId) return false
    const { store, pid, clock } = this.#d
    const epoch = store.acquireLease(this.#runId, pid, clock.now(), LEASE_MS)
    if (epoch !== undefined) this.#epoch = epoch
    return epoch !== undefined
  }

  #move(to: RunState, reason?: string, verifiedBy?: 'user'): void {
    const run = this.run
    if (!run || run.state === to) return
    const { store, clock } = this.#d
    const more = { ...(reason ? { reason } : {}), ...(verifiedBy ? { verifiedBy } : {}) }
    if (!store.transition(run.runId, run.state, to, clock.now(), more)) return
    if (to === 'PAUSED' || isEnded(to)) store.releaseLease(run.runId, this.#epoch)
    this.#announce()
  }

  #announce(): Run {
    const run = this.run
    if (!run) throw new Error('실행이 없습니다.')
    this.#d.onState(run)
    return run
  }
}

/** 활성 창, 직전에 보던 창, 첫 창 순서로 고른다. 나머지 창은 결과에 함께 알린다. */
function pickWindow(windows: WindowInfo[], last: WindowInfo | undefined): WindowInfo | undefined {
  const usable = windows.filter((w) => !w.minimized)
  return usable.find((w) => w.active) ?? usable.find((w) => w.id === last?.id && w.pid === last.pid) ?? usable[0]
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

function describe({ kind, target, textLength, verified }: SentAction): string {
  const elements = Array.isArray(target.elements) ? (target.elements as { role?: string; name?: string }[]) : []
  const names = elements.map((e) => `${e.role ?? ''} ${JSON.stringify(oneLine(e.name ?? '').slice(0, 80))}`.trim())
  return [
    kind,
    ...(typeof target.keys === 'string' ? [target.keys] : []),
    ...(names.length ? [`on ${names.join(' to ')}`] : []),
    ...(textLength ? [`(${textLength} characters)`] : []),
    ...(verified ? [] : ['(no change was seen)']),
  ].join(' ')
}
