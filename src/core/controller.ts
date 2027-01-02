import { type Config, isWeb, type TargetConfig } from '../schemas/config.ts'
import type {
  ActArgs,
  DocsArgs,
  FinishArgs,
  NoteArgs,
  ObserveArgs,
  PlanArgs,
  VerdictArgs,
  WaitArgs,
} from '../schemas/tools.ts'
import { type ActionContext, performAction } from './action.ts'
import { cropTo, type ImageTransform } from './coordinates.ts'
import { CuError, type ErrorCode, NEXT } from './errors.ts'
import { redactLine } from './redact.ts'
import type { TestFlow, TestStart } from './test-run.ts'
import { type Observation, ObservationTracker } from './observation.ts'
import type { Clock, DesktopDriver, EvidenceStore, Point, SystemRunner, Tree, TreeNode, WindowInfo } from './ports.ts'
import { type Checkpoint, isEnded, type Run, type RunState, type RunStore, type SentAction } from './run.ts'

const LEASE_MS = 30_000
/** 주기 검사가 이보다 오래 끊겼으면 PC가 잠들었다 깬 것이다. 입력 lease도 이때 끝난다 */
const SLEPT_MS = LEASE_MS
const QUERY_MS = 5_000
/** 전용 브라우저를 켜고 시작 주소를 여는 시간 */
const PREPARE_MS = 30_000
const MAX_WEB_ERRORS = 10
/** 브라우저 창을 처리하는 데 이만큼 실패하면 사용자에게 맡긴다 */
const MAX_ASSIST_FAILURES = 2
const POLL_MS = 300
/** 같은 잘못을 되풀이하면 멈춘다. 잘못이 매번 달라도 끝없이 이어 가지 않는다 */
const MAX_SAME_INVALID = 3
const MAX_INVALID = 6
/** 답 하나가 이만큼 끝나지 않으면 사용자에게 한 번 알린다. 긴 입력을 읽는 중일 수 있어 멈추지는 않는다 */
const SLOW_MS = 120_000
/** 완료 조건이 이만큼 어긋나면 조건이 잘못됐을 수 있어 사용자에게 묻는다 */
const MAX_UNMET = 3
/** 구조만으로 이어 갈 수 있어 한두 번은 오류만 알린다 */
const MAX_CAPTURE_FAILURES = 5
const PAUSING: readonly ErrorCode[] = [
  'USER_TAKEOVER',
  'ACCESS_DENIED',
  'SESSION_UNAVAILABLE',
  'LEASE_LOST',
  'STORAGE_UNAVAILABLE',
  'DRIVER_FAILED',
  'BROWSER_DEBUG_REQUIRED',
]

/** 사용자가 멈춘 것이 아니라 화면을 쓸 수 없어 멈춘 이유. 풀리면 이어 갈지 물을 수 있다 */
const AWAY = ['locked', 'slept']

export interface Reply {
  text: string
  image?: { data: string; mimeType: string }
}

export interface ControllerDeps {
  store: RunStore
  driver: DesktopDriver
  evidence: EvidenceStore
  clock: Clock
  config: Config
  pid: number
  hash(text: string): string
  newId(prefix: string): string
  /** 터미널처럼 입력마다 승인받을 대상인지 */
  isSensitive(targetId: string): boolean
  /** 물을 수 없으면 undefined */
  ask(title: string, message: string, timeoutMs?: number): Promise<boolean | undefined>
  /** 캡처 파일을 모델에 보낼 크기로 읽는다. cropPx가 있으면 그 부분만 */
  loadImage(
    path: string,
    maxLongEdge: number,
    cropPx?: ImageTransform['cropPx'],
  ): Promise<{ data: string; mimeType: string } | undefined>
  /** 상태가 바뀔 때마다 부른다. 끝났으면 도구 구성을 되돌린다 */
  onState(run: Run): void
  /** 볼 창을 정할 때마다 부른다. 끝난 뒤에 화면을 읽고 조작한다 */
  onWindow?(windowId: string): Promise<void>
  /** 테스트 프로세스. 일반 실행에서는 쓰지 않는다 */
  tests?: TestFlow
  /** 등록한 점검과 작업을 실행한다 */
  system?: SystemRunner
  /** 사용자가 확인할 플랜을 저장하고 물을 내용을 돌려준다. 묻지 않아도 되면 ask가 거짓이다 */
  showPlan?(run: Run): { text: string; ask: boolean }
  /** 한 줄 답을 받는다. 답하지 않았으면 undefined */
  askText?(title: string): Promise<string | undefined>
  /** 사용자에게 알린다 */
  notify?(message: string): void
  /** 조작을 보내기 직전에 누르거나 입력할 화면 좌표로 부른다 */
  onPoint?(at: Point): Promise<void>
  /** 모델의 답이 오래 끝나지 않는다. stopped이면 실행을 멈췄으므로 요청을 중단시켜야 한다 */
  onSlowModel?(seconds: number, stopped: boolean): void
}

export interface StartInput {
  goal: string
  doneWhen?: string
  targetId: string
  physicalInput: boolean
  configHash: string
  dataRoot: string
  environment: 'local' | 'docker'
  test?: TestStart
}

const NO_SCREEN = 'The app has no open window. Do not wait for it. Write the plan without looking at the app.'
const closed = (appId: string) =>
  `${appId} has no open window. If it is not open yet, call cu_act with action open_app and appId ${appId}. If you just opened it, use cu_wait.`

export const ANSWERED =
  'Writing the answer does not end the task. If you already have the answer or the cause, call cu_finish now and put it in reason.'
/** 지우지 않고 넣으면 기본값 1 뒤에 4가 붙어 14가 된다. 시험에서는 엉뚱한 값으로 판정하게 된다 */
export const ADDED =
  'This field already had text, and the new text was added after it. Check the value. To replace it, use key primary+a, then key backspace, both with the elementId of this field, then type.'
/** 데스크톱 드라이버의 key는 요소를 지정하지 못하고 포커스가 있는 곳에 간다 */
export const ADDED_DESKTOP =
  'This field already had text, and the new text was added after it. Check the value. To replace it, click this field, then use key primary+a, then key backspace, then type.'
export const NEW_WINDOW =
  'Another window opened. It may be waiting for an answer. To see and use it, call cu_act with action focus_window and its windowId.'
export const NO_CHANGE = 'Sent, but no change was found. It may still have worked. Check before doing it again.'
/** 선택은 관측에 나오지 않는다. 변화가 없다고만 하면 모델이 칸을 다시 눌러 선택을 푼다(검증 기록 59.5) */
export const SELECTED =
  'Sent. The result never shows a selection, so seeing no change is normal. If you want to replace the text of a field, use key backspace now, then type. Do not click the field or select again first, because a click clears the selection.'
/** 스크롤은 가끔 먹지 않는다. 한 번만 보고 끝이라고 하면 모델이 목록 중간을 끝으로 답한다(검증 기록 34장) */
export const NOT_MOVED =
  'Sent, but nothing moved. Scrolls sometimes fail, so this does not show that it is the end. Send the same scroll once more now to find out.'
/** 사용자가 마우스를 움직이거나 다른 창을 앞으로 꺼내면 생긴다(검증 기록 39장) */
export const INTERRUPTED =
  'The scroll was interrupted by the mouse or another window, so nothing moved. This does not show that it is the end. Send the same scroll again.'
/** 자른 이미지를 창 전체로 알면 box를 잘못 고른다 */
export const REGION = 'The image shows only this region. Later box and region values refer to this image.'
/** 모델이 지금 할 일을 적은 결과인지 알아보는 글자. 이 결과는 정리하지 않는다 */
export const TASK_KEY = '"yourTask":"'
export const DIFFERENT = 'Follow "next", or choose a different element or action.'
/** 끝에 닿은 줄 모르면 모델이 스크롤을 되풀이하며 끝내지 않는다 */
export const AT_END =
  'Nothing moved twice in a row. This is most likely the end in that direction, so do not scroll it that way again. If the screen shows what the goal asks for, call cu_finish.'

const brief = (w: WindowInfo) => ({ id: w.id, title: w.title.slice(0, 80) })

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
  /** 이어진 잘못된 호출의 횟수. 키는 잘못의 종류다 */
  readonly #invalid = new Map<string, number>()
  #repeatRejected = false
  #stopReason: string | undefined
  /** 모델이 마지막으로 받은 이미지 */
  #view: { windowId: string; transform: ImageTransform } | undefined
  #beatAt: number | undefined
  #storageFailed = false
  /** 답을 기다리기 시작한 시각. 글을 끝없이 내보내는 모델도 있어 마지막 조각이 아니라 요청부터 잰다(검증 기록 50장) */
  #askedAt: number | undefined
  #slowTold = false
  #unmet = 0
  /** 잇따라 실패한 캡처 */
  #captureFailures = 0
  /** 같은 요청이 같은 오류로 끝난 횟수 */
  #failures = new Map<string, number>()
  /** 상세 웹 테스트로 바꿨으면 그 대상. 재개하면 시작할 때의 대상으로 돌아간다 */
  #switched: string | undefined
  #otherWindows: WindowInfo[] = []
  /** 모델에 알린 창. 첫 관측 전에는 없다 */
  #knownWindows: Set<string> | undefined
  /** 등록한 작업을 실행하고 아직 점검하지 않았다 */
  #unchecked = false
  /** 이 실행에서 고른 앱을 관측해 보았는지 */
  #lookedAtApp = false
  #assistFailures = 0
  /** 모델에 이미 알린 웹 오류 */
  #toldErrors = new Set<string>()
  /** 지금 케이스에서 얻은 관측 */
  #caseEvidence = new Set<string>()

  constructor(deps: ControllerDeps) {
    this.#d = deps
  }

  /** 대상과 실제 마우스는 지금 조작하는 것을 기준으로 한다 */
  get run(): Run | undefined {
    const run = this.#runId ? this.#d.store.getRun(this.#runId) : undefined
    if (!run) return undefined
    const targetId = this.#switched ?? run.targetId
    return { ...run, targetId, physicalInput: run.physicalInput && !isWeb(this.#target(targetId)) }
  }

  #target(id: string): TargetConfig | undefined {
    return this.#d.config.targets.find((t) => t.id === id)
  }

  /** 일시정지 중에도 다른 도구를 다시 열지 않는다 */
  isActive(): boolean {
    const run = this.run
    return run !== undefined && !isEnded(run.state)
  }

  async start(input: StartInput): Promise<Run> {
    const { store, clock, config, newId } = this.#d
    if (this.isActive()) throw new Error('이미 진행 중인 실행이 있습니다. /cu-stop으로 끝낸 뒤 시작하세요.')
    if (!this.#target(input.targetId)) throw new Error('등록하지 않은 대상입니다.')
    await this.#prepare(input.targetId)
    const { doneWhen: wanted, test, ...rest } = input
    // 처음부터 보이는 글자로는 끝났는지 알 수 없다
    const doneWhen = wanted && !(await this.#shows(input.targetId, wanted)) ? { doneWhen: wanted } : {}
    const now = clock.now()
    const runId = newId('run')
    store.createRun(
      {
        runId,
        ...rest,
        ...doneWhen,
        deadlineAt: now + config.run.maxMinutes * 60_000,
        maxActions: config.run.maxActions,
      },
      now,
    )
    this.#attach(runId, input.targetId)
    this.#clearNotes(input.goal)
    try {
      if (test) this.#d.tests?.begin(runId, test)
    } catch (error) {
      this.#move('CANCELLED', 'test')
      throw error
    }
    if (!this.#takeLease()) {
      this.#move('CANCELLED', 'lease')
      throw new Error('다른 Pi가 화면을 조작하고 있습니다.')
    }
    const run = this.#announce()
    await this.#showWindow(run)
    await this.#openCase()
    return this.run ?? run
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
    // 하던 페이지를 닫지 않는다
    await this.#prepare(run.targetId, { fresh: false })
    this.#attach(runId, run.targetId)
    this.#sentBeforeResume = store.sentSinceCheckpoint(runId)
    if (!this.#takeLease()) throw new Error('다른 Pi가 화면을 조작하고 있습니다.')
    if (!store.transition(runId, 'PAUSED', 'RUNNING', clock.now())) {
      store.releaseLease(runId, this.#epoch)
      throw new Error('실행 상태가 바뀌었습니다. 다시 시도하세요.')
    }
    const now = this.#announce()
    await this.#showWindow(now)
    await this.#openCase()
    // 멈추기 전에 보낸 작업도 점검해야 통과시킨다
    this.#unchecked = this.#d.tests?.unchecked(runId) ?? false
    return this.run ?? now
  }

  pause(reason: string): void {
    this.#move('PAUSED', reason)
  }

  stop(): void {
    this.#move('CANCELLED', 'user')
  }

  /** lease를 연장하고 기한을 확인한다. 주기적으로 부른다 */
  async heartbeat(): Promise<void> {
    const run = this.run
    if (!run || isEnded(run.state)) return
    const { clock, driver } = this.#d
    const slept = this.#slept()
    this.#beatAt = clock.now()
    if (clock.now() >= run.deadlineAt) return this.#move('DEADLINE', 'time')
    if (run.state === 'PAUSED') return
    if (slept) return this.pause('slept')
    if (!this.#takeLease()) return this.pause('lease')
    if (this.#checkModel()) return
    const caps = await driver.capabilities({ deadlineMs: QUERY_MS }).catch(() => undefined)
    if (caps?.problem === 'locked') this.#pauseIfRunning(run.runId, 'locked')
  }

  /** 모델에 요청을 보낸다 */
  modelAsked(): void {
    this.#askedAt = this.#d.clock.now()
    this.#slowTold = false
  }

  /** 답이 끝났다. 도구를 실행하거나 사용자를 기다리는 시간은 세지 않는다 */
  modelDone(): void {
    this.#askedAt = undefined
  }

  /** 답이 너무 오래 끝나지 않아 멈췄으면 true */
  #checkModel(): boolean {
    if (this.#askedAt === undefined) return false
    const waited = this.#d.clock.now() - this.#askedAt
    const stopped = waited >= this.#d.config.run.modelTimeoutSeconds * 1000
    if (!stopped && (waited < SLOW_MS || this.#slowTold)) return false
    this.#slowTold = true
    if (stopped) this.pause('model_timeout')
    this.#d.onSlowModel?.(Math.round(waited / 1000), stopped)
    return stopped
  }

  /** 잠금이나 절전으로 멈췄고 이제 화면을 쓸 수 있는지. 사용자가 멈춘 실행에는 항상 거짓이다 */
  async canOfferResume(): Promise<boolean> {
    const run = this.run
    if (run?.state !== 'PAUSED' || !AWAY.includes(run.stateReason ?? '')) return false
    const caps = await this.#d.driver.capabilities({ deadlineMs: QUERY_MS }).catch(() => undefined)
    return caps?.sessionReady === true && this.run?.state === 'PAUSED'
  }

  /** 모델 요청이 오류로 끝났다. 다시 요청하는 것은 Pi가 하고 여기서는 횟수만 지킨다. 더 요청하면 안 되면 false */
  modelFailed(): boolean {
    const run = this.run
    if (run?.state !== 'RUNNING') return true
    if (run.transientRetries >= this.#d.config.run.maxTransientRetries) {
      this.pause('model_error')
      return false
    }
    this.#move('RETRY_WAIT', 'model_error')
    return true
  }

  /** Pi가 다시 요청한다 */
  modelRetried(): void {
    const run = this.run
    if (run?.state !== 'RETRY_WAIT') return
    this.#d.store.setTransientRetries(run.runId, run.transientRetries + 1, this.#d.clock.now())
    this.#move('RUNNING')
  }

  modelAnswered(): void {
    const run = this.run
    if (run && run.transientRetries > 0) this.#d.store.setTransientRetries(run.runId, 0, this.#d.clock.now())
  }

  newTurn(): void {
    this.#actedThisTurn = false
  }

  /** 모델이 형식에 맞지 않는 호출을 계속하면 멈춘다 */
  recordInvalidCall(what = ''): void {
    const same = (this.#invalid.get(what) ?? 0) + 1
    this.#invalid.set(what, same)
    const all = [...this.#invalid.values()].reduce((sum, count) => sum + count, 0)
    if (same >= MAX_SAME_INVALID || all >= MAX_INVALID) this.pause('invalid_calls')
  }

  /** Compact나 정리로 이전 관측이 컨텍스트에서 사라졌을 때 */
  forgetBase(): void {
    this.#tracker?.forgetBase()
  }

  setTight(tight: boolean): void {
    this.#tracker?.setTight(tight)
  }

  compactStarted(): void {
    // 컨텍스트가 넘쳐 실패한 요청은 Compact한 뒤 다시 보낸다
    if (this.run?.state === 'RETRY_WAIT') this.#move('RUNNING')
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
    // 글로만 답하고 멈춘 모델은 답한 것을 끝낸 것으로 안다
    if (decision.allowed) {
      const more = this.#d.tests?.phase(run.runId) ? '' : `\n${ANSWERED}`
      return { allowed: true, instruction: (this.summary() ?? run.goal) + more }
    }
    if (decision.reason === 'budget') this.#move('DEADLINE', 'budget')
    else this.#stopReason = decision.reason
    return { allowed: false }
  }

  /** Pi가 더 진행하지 않는다. 이어 가기가 거절됐거나 사용자가 중단했거나 모델이 실패했다 */
  async recordSettled(aborted: boolean): Promise<void> {
    const run = this.run
    const failed = run?.state === 'RETRY_WAIT' ? 'model_error' : 'model_stopped'
    const reason = aborted ? 'user' : (this.#stopReason ?? failed)
    this.#stopReason = undefined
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
    const test = this.#d.tests?.phase(run.runId) ? this.#d.tests.instruction(run.runId) : undefined
    // 목표는 사용자가 쓴 그대로 넣는다. JSON으로 감싸면 모델이 이스케이프 문자까지 입력할 수 있다
    return [
      `Goal: ${run.goal}`,
      ...(test ? [test] : [`Target app ID: ${run.targetId}`]),
      ...(run.doneWhen ? [doneWhenLine(run.doneWhen)] : []),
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
      `Actions left: ${run.maxActions - run.actionCount}.${test ? '' : ' Call cu_finish if the goal is done.'}`,
    ].join('\n')
  }

  observe(args: ObserveArgs): Promise<Reply> {
    return this.#guard('observe', async (run) => {
      // mode를 빠뜨리고 점검 ID만 적는 모델이 있다. 일반 관측으로 처리하면 점검 결과를 본 것으로 안다
      const isCheck = !args.mode && this.#d.config.test.systemChecks.some((c) => c.id === args.query?.trim())
      if (args.mode === 'system' || (isCheck && this.#d.tests?.current(run.runId)?.kind === 'system'))
        return this.#check(run, args.query)
      if (args.region && args.mode === 'structure') throw new CuError('INVALID_ARGS', 'region needs mode visual')
      const mode = args.mode === 'web_debug' ? 'auto' : (args.mode ?? 'auto')
      const switched = await this.#switch(run, args)
      const { observation, image, others } = await this.#look(switched, mode, args.region)
      const body = this.#mustTracker().render(observation, args.query)
      return {
        body: {
          ok: true,
          ...this.#opened(),
          ...body,
          ...(args.region ? { image: REGION } : {}),
          ...(others.length ? { otherWindows: others } : {}),
          ...this.#webErrors(),
        },
        ...(image ? { image } : {}),
      }
    })
  }

  act(args: ActArgs, signal?: AbortSignal): Promise<Reply> {
    const key = `${args.action} ${args.elementId ?? args.box ?? args.keys ?? args.taskId ?? ''}`
    return this.#guard(
      'act',
      async (run) => {
        if (this.#actedThisTurn) throw new CuError('ONE_ACTION_PER_TURN')
        this.#actedThisTurn = true
        if (!this.#takeLease()) throw new CuError('LEASE_LOST')
        const before = this.#mustTracker().latest
        const outcome = await performAction(args, this.#actionContext(run, signal))
        this.#repeatRejected = false
        if (args.action === 'type' && outcome.delivery !== 'not_sent') this.#textPending = outcome.status !== 'VERIFIED'
        const { after } = outcome
        if (args.action === 'run_task' && outcome.delivery !== 'not_sent') this.#unchecked = true
        if (after && !this.#switched) this.#lookedAtApp = true
        const error = outcome.takenOver ? 'USER_TAKEOVER' : outcome.error
        // 실패한 장면과 결과를 모르는 조작의 앞뒤는 나중에 확인할 수 있게 남긴다
        if (outcome.status === 'FAILED' || outcome.status === 'UNKNOWN') {
          this.#d.store.protectEvidence(
            run.runId,
            [before?.id, after?.id].filter((id) => id !== undefined),
          )
        }
        const assist = before?.window.browserUi && args.action !== 'focus_window'
        if (!assist || outcome.status === 'VERIFIED') this.#assistFailures = 0
        else if (++this.#assistFailures >= MAX_ASSIST_FAILURES) this.pause('browser_window')
        const unchanged = outcome.status === 'FAILED' && !error
        const opened = this.#opened()
        const added =
          args.action === 'type' &&
          outcome.delivery !== 'not_sent' &&
          appended(before?.nodes.get(args.elementId ?? ''), after?.nodes.get(args.elementId ?? ''), args.text ?? '')
        const scroll =
          unchanged && !outcome.interrupted && args.action === 'scroll'
            ? `${args.direction} ${args.elementId}`
            : undefined
        const note = outcome.interrupted
          ? INTERRUPTED
          : !scroll
            ? args.action === 'key' && args.keys?.toLowerCase() === 'primary+a'
              ? SELECTED
              : NO_CHANGE
            : scroll === this.#stuck
              ? AT_END
              : NOT_MOVED
        this.#stuck = scroll
        // 보내기 전에 사용자가 취소한 것은 화면 문제가 아니다
        const cancelled = signal?.aborted && error === 'SESSION_UNAVAILABLE' && outcome.delivery === 'not_sent'
        if (error && PAUSING.includes(error)) this.pause(cancelled ? 'user' : await this.#pauseReason(error))
        return {
          body: {
            ok: outcome.status === 'VERIFIED' && !error,
            actionId: outcome.actionId,
            delivery: outcome.delivery,
            ...(error ? { error, next: NEXT[error] } : {}),
            ...opened,
            ...(added ? { field: isWeb(this.#target(run.targetId)) ? ADDED : ADDED_DESKTOP } : {}),
            ...(unchanged && !outcome.result && !opened.newWindows ? { note } : {}),
            ...(outcome.result ? { exitCode: outcome.result.exitCode, output: outcome.result.output } : {}),
            ...(after ? { observation: this.#mustTracker().render(after) } : {}),
            ...this.#webErrors(),
          },
        }
      },
      key,
    )
  }

  wait(args: WaitArgs, signal?: AbortSignal): Promise<Reply> {
    return this.#guard('wait', async (run) => {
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
      return {
        body: { ok: true, met, ...this.#opened(), ...this.#mustTracker().render(observation), ...this.#webErrors() },
      }
    })
  }

  note(args: NoteArgs): Promise<Reply> {
    return this.#guard('note', async (run) => {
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

  /** 모델의 완료 선언만으로 끝내지 않는다. 완료 조건이 있으면 새 관측에서 확인하고, 없으면 사용자에게 묻는다(DEC-204) */
  finish(args: FinishArgs): Promise<Reply> {
    return this.#guard('finish', async (run) => {
      const { store, ask, tests } = this.#d
      // 테스트는 케이스를 모두 판정하면 끝난다
      if (tests?.phase(run.runId)) throw new CuError('POLICY_DENIED')
      if (store.unknownActions(run.runId).length > 0) throw new CuError('DELIVERY_UNKNOWN')
      this.#move('VERIFYING')
      let met = false
      try {
        const { observation } = await this.#look(run, 'structure')
        met =
          run.doneWhen !== undefined && hasOnScreen({ ...observation, nodes: observation.nodes.values() }, run.doneWhen)
        store.protectEvidence(run.runId, [...args.evidenceIds, observation.id])
      } catch (error) {
        this.#move('RUNNING')
        throw error
      }
      // 화면을 읽는 사이에 사용자가 멈췄거나 끝냈을 수 있다
      const now = this.run
      if (now?.state !== 'VERIFYING') throw new CuError('SESSION_UNAVAILABLE')
      if (met) {
        this.#move('COMPLETED', undefined, 'code')
        return { body: { ok: true, verifiedBy: 'code' } }
      }
      if (run.doneWhen && ++this.#unmet < MAX_UNMET) {
        this.#move('RUNNING')
        const next = `The window does not show ${JSON.stringify(run.doneWhen)} yet, so the goal is not done. Check what is left.`
        return { body: { ok: false, next } }
      }
      this.#unmet = 0
      this.#move('WAIT_APPROVAL', 'finish')
      const missing = run.doneWhen ? `\n완료 조건 "${run.doneWhen}"은(는) 창에서 찾지 못했습니다.` : ''
      const done = await ask('작업이 끝났나요?', `목표: ${run.goal}\n모델의 설명: ${args.reason}${missing}`)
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

  /** 사용자가 등록한 읽기 전용 점검. 모델은 ID만 고른다 */
  async #check(run: Run, id: string | undefined): Promise<{ body: { ok: boolean } }> {
    const { tests, system, config, store, evidence, clock, newId, hash } = this.#d
    if (!tests?.phase(run.runId) || !system) throw new CuError('POLICY_DENIED')
    const { systemChecks } = config.test
    const check = systemChecks.find((c) => c.id === id?.trim())
    if (!check) {
      const known = systemChecks.map((c) => c.id).join(', ') || 'none are registered'
      throw new CuError('INVALID_ARGS', `query must be the ID of a registered check: ${known}`)
    }
    const { started, exitCode, output } = await system.run(check)
    const content = JSON.stringify({ check: check.id, started, exitCode, output })
    const observationId = newId('obs')
    store.recordObservation({
      observationId,
      runId: run.runId,
      targetId: run.targetId,
      windowId: 'system',
      mode: 'structure',
      contentHash: hash(content),
      complete: exitCode !== null,
      artifactId: evidence.saveTree(run, content),
      now: clock.now(),
    })
    this.#caseEvidence.add(observationId)
    if (exitCode !== null) this.#unchecked = false
    const problem = !started
      ? 'The check could not be started.'
      : exitCode === null
        ? 'The check timed out.'
        : undefined
    return {
      body: { ok: !problem, ...{ observationId, check: check.id, exitCode, output }, ...(problem ? { problem } : {}) },
    }
  }

  docs(args: DocsArgs): Promise<Reply> {
    return this.#guard('docs', async (run) => ({ body: { ok: true, ...this.#planning(run).docs(run.runId, args) } }))
  }

  /** 플랜을 고치거나, 사용자에게 확인받고 첫 케이스를 시작한다 */
  plan(args: PlanArgs): Promise<Reply> {
    return this.#guard('plan', async (run) => {
      const tests = this.#planning(run)
      const { body, submitted } = tests.plan(run.runId, args)
      if (!submitted) {
        if (body.ok) this.#d.store.noteProgress(run.runId, this.#d.clock.now())
        return { body }
      }
      const shown = this.#d.showPlan?.(run) ?? { text: '', ask: true }
      if (shown.ask) {
        const change = await this.#confirmPlan(shown.text)
        if (change) return { body: { ok: false, next: `The user wants this changed in the plan: ${change}` } }
      }
      tests.approve(run.runId)
      await this.#openCase()
      // 쓸 수 있는 도구가 바뀐다
      this.#announce()
      return { body: { ok: true, ...this.#task(run.runId) } }
    })
  }

  #planning(run: Run): TestFlow {
    const { tests } = this.#d
    if (tests?.phase(run.runId) !== 'PLAN') throw new CuError('POLICY_DENIED')
    return tests
  }

  /** 고쳐 달라는 내용. 플랜을 받아들였으면 없다 */
  async #confirmPlan(text: string): Promise<string | undefined> {
    const { ask, askText } = this.#d
    this.#move('WAIT_APPROVAL', 'plan')
    const accepted = await ask('이 플랜대로 테스트할까요?', text)
    const change =
      accepted === false ? (await askText?.('플랜에서 바꿀 것. 비우면 실행을 멈춥니다'))?.trim() : undefined
    if (this.run?.state !== 'WAIT_APPROVAL') throw new CuError('SESSION_UNAVAILABLE')
    if (!accepted && !change) {
      this.pause('plan')
      throw new CuError('SESSION_UNAVAILABLE')
    }
    this.#move('RUNNING')
    return change && redactLine(change, 500)
  }

  /** 케이스 하나를 판정하고 다음 케이스로 넘어간다 */
  verdict(args: VerdictArgs): Promise<Reply> {
    return this.#guard('verdict', async (run) => {
      const { tests, store, clock } = this.#d
      const now = tests?.current(run.runId)
      if (!tests || !now) throw new CuError('POLICY_DENIED')
      if (store.unknownActions(run.runId).length > 0) throw new CuError('DELIVERY_UNKNOWN')
      // 창이 닫혔어도 실패나 실행하지 못한 것은 적을 수 있다
      const last = await this.#look(run, 'structure').catch(() => undefined)
      if (this.run?.state !== 'RUNNING') throw new CuError('SESSION_UNAVAILABLE')
      const seen = last && { ...last.observation, nodes: last.observation.nodes.values() }
      const evidenceIds = [
        ...new Set([...args.evidenceIds.filter((id) => this.#caseEvidence.has(id)), ...(seen ? [seen.id] : [])]),
      ]
      store.protectEvidence(run.runId, evidenceIds)
      const web = this.#webErrors()
      const shown = now.checkText && seen ? { shown: hasOnScreen(seen, now.checkText) } : {}
      const out = tests.judge(run.runId, {
        args,
        evidenceIds,
        seen: seen !== undefined,
        ...shown,
        unchecked: this.#unchecked,
      })
      if (!out.verdict) return { body: { ok: false, next: out.next, ...web } }
      store.noteProgress(run.runId, clock.now())
      this.#clearNotes(run.goal)
      this.#newCase()
      const more = await this.#openCase(out.repeat)
      const body = { ok: true, recorded: `case ${now.seq} ${out.verdict}`, ...web, ...this.#task(run.runId) }
      if (!more) {
        this.#move('VERIFYING')
        this.#move('COMPLETED', undefined, 'code')
      }
      return { body }
    })
  }

  #task(runId: string): { yourTask: string } {
    return { yourTask: this.#d.tests?.instruction(runId) ?? '' }
  }

  /** 다음 케이스를 열고 필요하면 대상을 바꾼다. 대상을 열 수 없는 케이스는 막힌 것으로 적는다. 남은 것이 없으면 false */
  async #openCase(repeat = false): Promise<boolean> {
    const { tests, driver } = this.#d
    for (;;) {
      const run = this.run
      if (!run || tests?.phase(run.runId) !== 'TEST') return false
      const doing = tests.current(run.runId) !== undefined
      const next = tests.next(run.runId)
      if (!next) return false
      // 앞 케이스가 남긴 입력이 섞이지 않게 웹 케이스는 시작 주소부터 연다. 선행 케이스가 있거나
      // 하던 케이스를 재개하면 그대로 이어서 한다
      const fresh = next.kind === 'web' && (repeat || (!doing && next.dependsOn === undefined))
      if (next.targetId === run.targetId && !fresh) return true
      try {
        await driver.prepare?.(next.targetId, { deadlineMs: PREPARE_MS, fresh })
        this.#useTarget(next.targetId)
        return true
      } catch (error) {
        tests.block(next.caseId, reasonOf(error) ?? '대상을 준비하지 못했다')
      }
    }
  }

  #newCase(): void {
    this.#caseEvidence.clear()
    this.#toldErrors.clear()
    this.#failures.clear()
    this.#textPending = false
    this.#stuck = undefined
    this.#unchecked = false
    // 이전 케이스의 관측은 컨텍스트에서 지워진다
    this.forgetBase()
  }

  /** 모델의 메모를 비운다. 여기까지 보낸 조작은 재개 안내에 넣지 않는다 */
  #clearNotes(goal: string): void {
    const run = this.run
    if (!run) return
    const { store, clock } = this.#d
    store.saveCheckpoint(run.runId, { goal, targetId: run.targetId, doneSteps: [], nextStep: '' }, clock.now())
  }

  async #guard(
    event: string,
    work: (run: Run) => Promise<{ body: { ok: boolean }; image?: Reply['image'] }>,
    key = '',
  ): Promise<Reply> {
    const { clock, evidence } = this.#d
    const from = clock.now()
    const owner = this.run
    const log = (code?: string) => {
      if (owner) evidence.log(owner, { event, ms: clock.now() - from, ...(code ? { code } : {}) })
    }
    try {
      // 깨어난 직후에는 주기 검사보다 모델의 요청이 먼저 올 수 있다
      if (this.#slept() && this.run?.state === 'RUNNING') this.pause('slept')
      const run = this.run
      if (!run || run.state !== 'RUNNING') throw new CuError('SESSION_UNAVAILABLE')
      if (this.#d.clock.now() >= run.deadlineAt) throw new CuError('BUDGET_EXCEEDED')
      this.#storageFailed = false
      const { body, image } = await work(run)
      this.#invalid.clear()
      const failed = 'error' in body ? String(body.error) : undefined
      log(failed)
      const again = failed ? this.#again(event, key, failed) : {}
      if (event === 'act' && body.ok) this.#failures.clear()
      if (this.#storageFailed && this.isActive()) {
        // 이미 보낸 조작의 결과는 그대로 알리고 멈춘다
        this.pause('STORAGE_UNAVAILABLE')
        const stop = { ok: false, error: 'STORAGE_UNAVAILABLE', next: NEXT.STORAGE_UNAVAILABLE }
        return { text: JSON.stringify({ ...body, ...stop }) }
      }
      return { text: JSON.stringify({ ...body, ...again }), ...(image ? { image } : {}) }
    } catch (error) {
      // 원인을 모르는 오류의 내용은 모델에 보내지 않는다
      const code = error instanceof CuError ? error.code : 'DRIVER_FAILED'
      log(code)
      if (code === 'BROWSER_DEBUG_REQUIRED') this.#d.notify?.(reasonOf(error) ?? '')
      await this.#onError(code, `${event} ${reasonOf(error) ?? ''}`)
      const detail = error instanceof CuError && code === 'INVALID_ARGS' ? { detail: error.message } : {}
      const body = {
        ok: false,
        delivery: 'not_sent',
        error: code,
        ...detail,
        next: error instanceof CuError ? error.next : NEXT[code],
      }
      return { text: JSON.stringify({ ...body, ...this.#again(event, key, code) }) }
    }
  }

  /** 이전 결과는 컨텍스트에서 정리됐을 수 있어 모델은 같은 실패를 모르고 되풀이한다 */
  #again(event: string, key: string, code: string): { repeated?: string } {
    const id = `${event} ${key} ${code}`
    const count = (this.#failures.get(id) ?? 0) + 1
    this.#failures.set(id, count)
    return count > 1 ? { repeated: `${count} times the same request ended with ${code}. ${DIFFERENT}` } : {}
  }

  async #onError(code: ErrorCode, what: string): Promise<void> {
    const run = this.run
    if (!run || run.state !== 'RUNNING') return
    this.#d.store.addEvent(run.runId, 'tool_error', 'warn', { code }, this.#d.clock.now())
    // 앱을 조작하던 실행은 상세 웹 테스트 없이 이어 갈 수 있다
    if (code === 'BROWSER_DEBUG_REQUIRED' && !isWeb(this.#target(run.targetId))) return
    if (code === 'INVALID_ARGS') this.recordInvalidCall(what)
    else if (code === 'BUDGET_EXCEEDED') this.#move('DEADLINE', 'budget')
    else if (code === 'CAPTURE_FAILED') {
      if (++this.#captureFailures >= MAX_CAPTURE_FAILURES) this.pause(code)
    } else if (PAUSING.includes(code)) this.pause(await this.#pauseReason(code))
    else if (code === 'NOT_SUPPORTED') {
      if (this.#repeatRejected) this.pause('repeated_action')
      this.#repeatRejected = true
    }
  }

  /** 화면을 쓸 수 없는 이유가 잠금이면 풀린 뒤 이어 갈지 물을 수 있게 구분한다 */
  async #pauseReason(code: ErrorCode): Promise<string> {
    if (code === 'LEASE_LOST' && this.#slept()) return 'slept'
    if (code !== 'SESSION_UNAVAILABLE') return code
    const caps = await this.#d.driver.capabilities({ deadlineMs: QUERY_MS }).catch(() => undefined)
    return caps?.problem === 'locked' ? 'locked' : code
  }

  #slept(): boolean {
    return this.#beatAt !== undefined && this.#d.clock.now() - this.#beatAt > SLEPT_MS
  }

  /** 답을 기다리는 사이에 사용자가 멈췄거나 끝냈으면 이유를 바꾸지 않는다 */
  #pauseIfRunning(runId: string, reason: string): void {
    const run = this.run
    if (run?.runId === runId && run.state !== 'PAUSED' && !isEnded(run.state)) this.pause(reason)
  }

  /** 등록한 페이지를 전용 브라우저에서 처음부터 연다. 원래 대상을 관측하면 돌아간다 */
  async #switch(run: Run, args: ObserveArgs): Promise<Run> {
    const { store, clock, config, driver, notify } = this.#d
    const target = this.#target(args.targetId)
    const original = store.getRun(run.runId)?.targetId
    if (this.#otherWindows.some((w) => w.id === args.targetId)) {
      const how = `call cu_act with action focus_window and windowId ${args.targetId}`
      throw new CuError('INVALID_ARGS', `${args.targetId} is a window, not a target. To see and use it, ${how}`)
    }
    if (args.mode === 'web_debug' && !isWeb(target))
      throw new CuError('INVALID_ARGS', 'web_debug needs the ID of a listed web page as targetId')
    if (!target) throw new CuError('POLICY_DENIED')
    if (args.targetId === run.targetId) {
      this.#lookedAtApp = true
      return run
    }
    if (args.targetId !== original) {
      if (args.mode !== 'web_debug') throw new CuError('POLICY_DENIED')
      if (config.browser.detailedTest === 'manual') throw new CuError('POLICY_DENIED')
      if (!args.reason?.trim()) throw new CuError('INVALID_ARGS', 'web_debug needs reason')
      // 정상 페이지인데 보지도 않고 바꾸는 모델이 있다. 창이 없어 관측하지 못한 것은 본 것으로 친다
      if (!this.#lookedAtApp) {
        const how = `First call cu_observe with targetId ${run.targetId}. If it shows what the goal needs, do not use web_debug`
        throw new CuError('INVALID_ARGS', how)
      }
    }
    await driver.prepare?.(args.targetId, { deadlineMs: PREPARE_MS })
    // 준비하는 사이에 사용자가 멈췄을 수 있다
    if (this.run?.state !== 'RUNNING') throw new CuError('SESSION_UNAVAILABLE')
    this.#useTarget(args.targetId)
    const reason = redactLine(args.reason ?? '', 200)
    store.addEvent(run.runId, 'target', 'info', { targetId: args.targetId, reason }, clock.now())
    if (isWeb(target))
      notify?.(`상세 웹 테스트로 바꿨습니다: ${target.url}\n이유: ${reason}\n전용 브라우저에서 처음부터 엽니다.`)
    return this.run
  }

  #useTarget(targetId: string): void {
    this.#switched = targetId
    this.#tracker = this.#newTracker(targetId)
    this.#otherWindows = []
    this.#knownWindows = undefined
    this.#textPending = false
    this.#stuck = undefined
    this.#view = undefined
  }

  /** 새로 생긴 웹 오류. 조작한 뒤에도 부르므로 저장하지 못해도 던지지 않는다 */
  #webErrors(): { webErrors?: object[]; moreWebErrors?: number } {
    const { driver, store, clock } = this.#d
    const run = this.run
    const report = run && driver.takeWebErrors?.()
    if (!report) return {}
    try {
      store.recordWebErrors(run.runId, this.#d.tests?.current(run.runId)?.caseId, report.errors)
      for (const gap of report.gaps) store.addEvent(run.runId, 'web_gap', 'warn', gap, clock.now())
    } catch {
      this.#storageFailed = true
    }
    const fresh = report.errors.filter((e) => !this.#toldErrors.has(e.key))
    for (const { key } of fresh) this.#toldErrors.add(key)
    if (fresh.length === 0) return {}
    const webErrors = fresh.slice(0, MAX_WEB_ERRORS).map(({ kind, message, url, count }) => ({
      kind,
      message: cut(message),
      ...(url ? { url: cut(url) } : {}),
      ...(count > 1 ? { count } : {}),
    }))
    const more = fresh.length - webErrors.length
    return { webErrors, ...(more > 0 ? { moreWebErrors: more } : {}) }
  }

  async #look(run: Run, mode: 'auto' | 'structure' | 'visual', region?: readonly number[]) {
    const { driver, store, clock, config, hash } = this.#d
    const windows = await this.#query(() => driver.listWindows(run.targetId, { deadlineMs: QUERY_MS }))
    const window = pickWindow(windows, this.#mustTracker().latest?.window)
    // 꺼진 앱은 기다려도 창이 생기지 않는다
    if (!window)
      throw new CuError(
        'TARGET_NOT_READY',
        undefined,
        this.#d.tests?.phase(run.runId) === 'PLAN' ? NO_SCREEN : closed(run.targetId),
      )
    await this.#d.onWindow?.(window.id)
    const tree = await this.#query(() => driver.getTree(window.id, { deadlineMs: QUERY_MS }))
    const usable = tree.nodes.some((n) => n.visible)
    let transform: ImageTransform | undefined
    let image: Reply['image']
    let artifactId: string | undefined
    const secure = tree.nodes.some((n) => n.secure && n.visible)
    if (mode === 'visual' || region || (mode === 'auto' && !usable)) {
      // 암호 입력란이 보이면 캡처하지 않는다
      if (secure) throw new CuError('POLICY_DENIED')
      const capture = await driver.capture(window.id, { deadlineMs: QUERY_MS }).catch((error: unknown) => {
        if (error instanceof CuError && error.code === 'STORAGE_UNAVAILABLE') throw error
        return undefined
      })
      if (!capture || capture.windowId !== window.id) throw new CuError('CAPTURE_FAILED')
      // 모델에는 줄이거나 자른 이미지를 보내고 증거로는 원본을 남긴다
      const saved = this.#d.evidence.saveImage(run, capture.path)
      artifactId = saved.id
      const whole = { x: 0, y: 0, width: capture.widthPx, height: capture.heightPx }
      const cropPx = region ? cropTo(region, this.#seenPart(window.id, capture) ?? whole) : undefined
      image = await this.#d.loadImage(saved.path, config.context.maxImageLongEdge, cropPx)
      if (!image) throw new CuError('CAPTURE_FAILED')
      transform = {
        cropPx: cropPx ?? whole,
        captureWidthPx: capture.widthPx,
        captureHeightPx: capture.heightPx,
        window: capture.windowBounds,
      }
      this.#view = { windowId: window.id, transform }
      this.#captureFailures = 0
    } else if (!secure) artifactId = this.#saveTree(run, window, tree)
    const observation = this.#mustTracker().record(window, tree, transform)
    store.recordObservation({
      observationId: observation.id,
      runId: run.runId,
      targetId: run.targetId,
      windowId: window.id,
      mode: image ? 'visual' : 'structure',
      contentHash: hash(observation.signature),
      complete: observation.complete,
      ...(artifactId ? { artifactId } : {}),
      now: clock.now(),
    })
    if (store.unknownActions(run.runId).length > 0) store.protectEvidence(run.runId, [observation.id])
    this.#otherWindows = windows.filter((w) => w.id !== window.id)
    this.#caseEvidence.add(observation.id)
    const others = this.#otherWindows.map(brief)
    return { observation, image, others }
  }

  /** 조작한 뒤의 관측은 저장하지 못해도 결과를 확인하는 데 써야 하므로 던지지 않는다. 도구가 끝날 때 멈춘다 */
  #saveTree(run: Run, window: WindowInfo, tree: Tree): string | undefined {
    const nodes = tree.nodes.map(({ ref: _, ...node }) => node)
    const content = { window: { title: window.title, bounds: window.bounds }, ...tree, nodes }
    try {
      return this.#d.evidence.saveTree(run, JSON.stringify(content))
    } catch {
      this.#storageFailed = true
      return undefined
    }
  }

  /** 모델이 마지막으로 받은 이미지가 캡처의 어느 부분인지. 그 뒤 창이 바뀌었으면 없다 */
  #seenPart(windowId: string, now: { widthPx: number; heightPx: number }): ImageTransform['cropPx'] | undefined {
    const { transform } = this.#view?.windowId === windowId ? this.#view : {}
    const same = transform?.captureWidthPx === now.widthPx && transform.captureHeightPx === now.heightPx
    return same ? transform?.cropPx : undefined
  }

  /**
   * 새로 뜬 창을 한 번만 알린다. 보던 창은 그대로여서, 알리지 않으면 모델이 같은 조작을 되풀이한다.
   * 권한 창은 조작의 결과를 확인한 뒤에 뜨기도 하므로 다음 관측에서도 본다.
   */
  #opened(): { newWindows?: ReturnType<typeof brief>[]; hint?: string } {
    const current = this.#mustTracker().latest?.window.id
    const known = this.#knownWindows
    const fresh = known ? this.#otherWindows.filter((w) => !known.has(w.id)) : []
    this.#knownWindows = new Set([
      ...(known ?? []),
      ...(current ? [current] : []),
      ...this.#otherWindows.map((w) => w.id),
    ])
    return fresh.length ? { newWindows: fresh.map(brief), hint: NEW_WINDOW } : {}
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
      otherWindows: this.#otherWindows,
      sensitiveTarget: isSensitive(run.targetId),
      allowClipboard: config.policy.allowClipboard,
      textPending: this.#textPending,
      sentBeforeResume: this.#sentBeforeResume,
      ...(signal ? { signal } : {}),
      task: (id) => this.#registeredTask(run, id),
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
      // 실제 마우스를 쓰지 않는 실행은 사용자가 PC를 함께 쓰는 것이 정상이다
      ...(run.physicalInput && driver.pointer
        ? { pointer: async () => driver.pointer?.({ deadlineMs: QUERY_MS }).catch(() => undefined) }
        : {}),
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

  /** 웹 대상이면 전용 브라우저를 먼저 켠다 */
  async #prepare(targetId: string, how: { fresh?: boolean } = {}): Promise<void> {
    await this.#d.driver.prepare?.(targetId, { deadlineMs: PREPARE_MS, ...how }).catch((error: unknown) => {
      throw new Error(reasonOf(error) ?? '대상을 준비하지 못했습니다.')
    })
    const caps = await this.#d.driver.capabilities({ deadlineMs: QUERY_MS })
    if (!caps.sessionReady) throw new Error(`화면을 조작할 수 없습니다: ${caps.problem ?? '원인 미상'}`)
  }

  #newTracker(targetId: string): ObservationTracker {
    const { context } = this.#d.config
    return new ObservationTracker(
      targetId,
      {
        maxElements: context.maxElements,
        maxBytes: context.maxTextBytes,
        maxDeltaBytes: Math.floor(context.maxTextBytes / 2),
        maxDeltas: 20,
      },
      () => this.#d.newId('obs'),
    )
  }

  #attach(runId: string, targetId: string): void {
    this.#runId = runId
    this.#switched = undefined
    this.#lookedAtApp = false
    this.#unchecked = false
    this.#tracker = this.#newTracker(targetId)
    this.#otherWindows = []
    this.#knownWindows = undefined
    this.#assistFailures = 0
    this.#toldErrors.clear()
    this.#caseEvidence.clear()
    this.#textPending = false
    this.#stuck = undefined
    this.#invalid.clear()
    this.#repeatRejected = false
    this.#actedThisTurn = false
    this.#stopReason = undefined
    this.#view = undefined
    this.#beatAt = undefined
    this.#askedAt = undefined
    this.#unmet = 0
    this.#captureFailures = 0
    this.#failures.clear()
  }

  /** 창이 없거나 읽지 못하면 보이지 않는 것이다 */
  async #shows(targetId: string, text: string): Promise<boolean> {
    const { driver } = this.#d
    const options = { deadlineMs: QUERY_MS }
    const window = pickWindow(await driver.listWindows(targetId, options).catch(() => []), undefined)
    const tree = window && (await driver.getTree(window.id, options).catch(() => undefined))
    return (
      window !== undefined &&
      tree !== undefined &&
      hasOnScreen({ window, nodes: tree.nodes, texts: tree.texts ?? [] }, text)
    )
  }

  #registeredTask(run: Run, id: string): ReturnType<NonNullable<ActionContext['task']>> {
    const { tests, system, config } = this.#d
    const task = config.test.systemTasks.find((t) => t.id === id)
    // 백업과 복원은 시스템 케이스에만 붙는다. 다른 케이스에서 실행하면 되돌릴 수 없다
    const now = tests?.current(run.runId)
    if (!task || !system || tests?.phase(run.runId) !== 'TEST' || now?.kind !== 'system') return undefined
    // 백업하기 전에 상태를 바꾸거나, 케이스 도중에 복원하지 않는다
    if (now.taskId && id !== now.taskId)
      throw new CuError(
        'INVALID_ARGS',
        `This case runs only the task ${now.taskId}. Other tasks come in later cases. Call cu_act with action run_task and taskId ${now.taskId}`,
      )
    if (!now.taskId && (task.role ?? 'task') !== 'task')
      throw new CuError('INVALID_ARGS', 'Backup and restore have their own cases')
    const text = `${task.id}: ${task.description}\n${[task.command, ...(task.args ?? [])].join(' ')}`
    return { text, run: () => system.run(task) }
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

  #move(to: RunState, reason?: string, verifiedBy?: 'user' | 'code'): void {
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

export const doneWhenLine = (text: string): string =>
  `The goal is done only when the window shows this text: ${JSON.stringify(text)}`

const plain = (text: string) => text.replace(/\s+/g, ' ').trim().toLocaleLowerCase()

/** 암호 입력란의 값은 보지 않는다 */
function hasOnScreen(
  { window, nodes, texts }: { window: WindowInfo; nodes: Iterable<TreeNode>; texts: string[] },
  text: string,
): boolean {
  const all = [window.title, ...texts, ...[...nodes].flatMap((n) => (n.visible && !n.secure ? [n.name, n.value] : []))]
  return all.some((t) => t && plain(t).includes(plain(text)))
}

/** CuError의 설명에서 코드를 뺀 것 */
const reasonOf = (error: unknown): string | undefined =>
  error instanceof Error ? error.message.replace(/^[A-Z_]+: /, '') : undefined

/** 32K에서도 오류 10개가 컨텍스트를 차지하지 않게 한다 */
const cut = (text: string) => (text.length > 160 ? `${text.slice(0, 159)}…` : text)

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

/** 앞 값이 그대로 남고 뒤에 붙었을 때만 참이다. 앱이 값을 꾸몄거나 전체를 선택하고 넣은 것은 아니다 */
function appended(before: TreeNode | undefined, after: TreeNode | undefined, text: string): boolean {
  if (before?.role !== 'textfield' || before.secure || after?.secure || !before.value) return false
  const plain = (value: string) => value.replace(/\r\n?/g, '\n').normalize('NFC')
  return after?.value !== undefined && plain(after.value) === plain(before.value + text)
}
