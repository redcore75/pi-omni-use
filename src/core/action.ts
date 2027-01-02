import type { ActArgs } from '../schemas/tools.ts'
import { assertClickable, boxCenterToWindowPoint, type Box, screenPoint } from './coordinates.ts'
import { CuError, type ErrorCode, isErrorCode } from './errors.ts'
import { type Observation, refind } from './observation.ts'
import { decide } from './policy.ts'
import type {
  ActionRequest,
  Clock,
  CommandResult,
  DesktopDriver,
  Place,
  Point,
  Tree,
  TreeNode,
  WindowInfo,
} from './ports.ts'
import type { ActionStatus, Run, RunStore, SentAction } from './run.ts'

const ACTION_MS = 10_000
const LAUNCH_MS = 30_000
const RELEASE_MS = 3_000
const QUERY_MS = 5_000
const SETTLE_TRIES = 4
const SETTLE_MS = 300
const APPROVAL_MS = 60_000
/** 손이 닿아 살짝 흔들린 것은 넘긴다 */
const MOVED = 5
export const MAX_REPEATS = 3

export interface ActionContext {
  run: Run
  epoch: number
  observation: Observation | undefined
  /** 마지막 관측에서 보지 않은 창. focus_window로만 고를 수 있다 */
  otherWindows: readonly WindowInfo[]
  sensitiveTarget: boolean
  allowClipboard: boolean
  /** 확인되지 않은 입력이 남아 있으면 제출 키를 막는다 */
  textPending: boolean
  /** 멈추기 전에 보냈지만 모델의 메모에 없는 조작. 다시 요청하면 사용자에게 묻고, 허용하면 뺀다 */
  sentBeforeResume: SentAction[]
  signal?: AbortSignal
  store: RunStore
  driver: DesktopDriver
  clock: Clock
  hash(text: string): string
  newId(prefix: string): string
  /** 등록한 작업. 등록하지 않은 ID이거나 지금 실행할 수 없으면 없다 */
  task?(id: string): { text: string; run(): Promise<CommandResult> } | undefined
  /** 사용자에게 묻는다. 물을 수 없으면 undefined */
  approve(request: { window: string; action: string; effect: string; timeoutMs: number }): Promise<boolean | undefined>
  /** 새 화면을 읽어 최신 관측으로 만든다 */
  observe(): Promise<Observation>
  /** 보내기 직전에 누르거나 입력할 화면 좌표를 알린다 */
  onPoint?(at: Point): Promise<void>
  /** 마우스의 현재 위치. 실제 마우스를 쓰는 실행에서만 있다. 읽지 못하면 undefined */
  pointer?(): Promise<Point | undefined>
}

export interface ActionOutcome {
  actionId: string
  status: ActionStatus
  delivery: 'not_sent' | 'verified' | 'unverified' | 'uncertain'
  error?: ErrorCode
  after?: Observation
  /** 보내는 순간 마우스가 움직이거나 다른 창이 끼어들었다고 드라이버가 답했다 */
  interrupted?: boolean
  /** 보낸 뒤 사용자가 마우스를 움직였다 */
  takenOver?: boolean
  /** 등록한 작업의 결과 */
  result?: CommandResult
}

/**
 * 입력을 보내는 유일한 경로. 순서는 표준 아키텍처 2장을 따른다.
 * 보내기 전의 실패는 CuError로 던지고, 보낸 뒤에는 던지지 않고 결과로 돌려준다.
 */
export async function performAction(args: ActArgs, ctx: ActionContext): Promise<ActionOutcome> {
  const { store, clock, run } = ctx
  checkArgs(args)
  if (args.action === 'run_task') return performTask(args, ctx)
  if (args.action === 'open_app' && args.appId !== run.targetId) throw new CuError('POLICY_DENIED')
  if (args.action === 'key' && args.keys?.toLowerCase() === 'enter' && ctx.textPending)
    throw new CuError('TEXT_MISMATCH')

  const before = args.action === 'open_app' ? undefined : latest(args, ctx)
  const other = ctx.otherWindows.find((w) => w.id === args.windowId)
  const window = args.action === 'focus_window' && other ? other : before?.window
  const nodes = [args.elementId, args.toElementId].flatMap((id) => (id ? [lookup(before, id)] : []))
  const place = before && resolve(args, before)
  // 보낼 수 없는 조작은 승인을 묻기 전에 거부한다
  if (before && pressesByMouse(args, run)) for (const node of nodes) assertClickable(node.bounds, before.window.bounds)

  const fingerprint = ctx.hash(
    JSON.stringify([
      run.runId,
      args.action,
      args.keys,
      args.text,
      args.box,
      args.toBox,
      args.direction,
      args.amount,
      ids(nodes),
      // 이름이 같은 다른 행을 누른 것은 반복이 아니다. 해시로만 남긴다
      nodes.map((n) => (n.secure ? undefined : n.value)),
      before?.signature,
    ]),
  )
  if (store.repeatCount(run.runId, fingerprint) >= MAX_REPEATS) throw new CuError('NOT_SUPPORTED', '같은 조작 반복')

  const what = [args.action, ...nodes.map((n) => `"${shown(n)}"`), args.keys].filter(Boolean).join(' ')
  const approvalId = await askIfNeeded(args, ctx, nodes, before, fingerprint, what)
  const actionId = ctx.newId('a')
  const prepared = store.prepareAction(
    {
      actionId,
      requestId: ctx.newId('req'),
      runId: run.runId,
      kind: args.action,
      target: {
        window: window?.title ?? args.appId,
        elements: ids(nodes),
        ...(args.box ? { box: args.box } : {}),
        ...(args.keys ? { keys: args.keys.toLowerCase() } : {}),
      },
      fingerprint,
      ...(before ? { observationId: before.id } : {}),
      ...(args.text !== undefined ? { inputRedacted: `length=${args.text.length}` } : {}),
      ...(approvalId ? { approvalId } : {}),
    },
    ctx.epoch,
    clock.now(),
  )
  if (!prepared.ok) throw new CuError(prepared.code)

  const notSent = (code: ErrorCode): ActionOutcome => {
    store.settleAction(actionId, 'PREPARED', 'ERROR', clock.now(), { delivery: 'not_sent', errorCode: code })
    return { actionId, status: 'ERROR', delivery: 'not_sent', error: code }
  }
  let request: ActionRequest | undefined
  let at: Point | undefined
  // 여기부터 보내기 직전까지는 이 프로그램이 마우스를 움직이지 않는다
  const mouse = await ctx.pointer?.()
  try {
    // 화살표가 움직이는 동안 화면이 바뀔 수 있으므로 다시 확인하기 전에 가리킨다
    const from = place?.from
    const spot = from && 'windowPoint' in from ? from.windowPoint : nodes[0]?.bounds
    at = before && screenPoint(spot, before.window.bounds)
    if (at) await ctx.onPoint?.(at)
    if (window && window === other) request = await recheckWindow(ctx, other)
    else if (before && place) request = await recheck(args, ctx, before, nodes, place, approvalId !== undefined)
    if (hasMoved(mouse, await ctx.pointer?.())) return notSent('USER_TAKEOVER')
    if (ctx.signal?.aborted) return notSent('SESSION_UNAVAILABLE')
  } catch (error) {
    return notSent(error instanceof CuError ? error.code : 'DRIVER_FAILED')
  }
  if (!store.markSent(actionId, ctx.epoch, clock.now())) return notSent('LEASE_LOST')

  // 여기부터는 취소 신호를 넘기지 않는다. 보낸 입력의 결과를 확정하는 것이 먼저다
  const options = { requestId: actionId, physicalInput: run.physicalInput }
  const result = await (
    request && window
      ? ctx.driver.act(window.id, request, { ...options, deadlineMs: ACTION_MS })
      : ctx.driver.openApp(run.targetId, { ...options, deadlineMs: LAUNCH_MS })
  ).catch(() => ({ delivery: 'uncertain' as const, errorCode: undefined }))

  const settle = (from: ActionStatus, status: ActionStatus, error?: ErrorCode, after?: Observation): ActionOutcome => {
    store.settleAction(actionId, from, status, clock.now(), {
      delivery: result.delivery,
      progress: status === 'VERIFIED',
      ...(error ? { errorCode: error } : {}),
      ...(after ? { observationId: after.id } : {}),
    })
    return { actionId, status, delivery: result.delivery, ...(error ? { error } : {}), ...(after ? { after } : {}) }
  }
  // 스크롤은 늦게 먹어도 해가 없다. 드라이버가 방해받았다고 답했으면 막아 두지 않고 새 화면으로 결과를 정한다
  let interrupted = args.action === 'scroll' && result.errorCode === 'TARGET_NOT_READY'
  if (result.delivery === 'uncertain' && !interrupted) {
    // 드래그가 도중에 끊기면 버튼이 눌린 채 남을 수 있다. 떼지 못했으면 실행을 멈춘다
    const released =
      args.action !== 'drag' ||
      (await ctx.driver.releaseAll({ deadlineMs: RELEASE_MS }).then(
        () => true,
        () => false,
      ))
    return settle('SENT', 'UNKNOWN', released ? 'DELIVERY_UNKNOWN' : 'SESSION_UNAVAILABLE')
  }
  if (result.delivery === 'not_sent') {
    return settle('SENT', 'ERROR', isErrorCode(result.errorCode) ? result.errorCode : 'DRIVER_FAILED')
  }
  store.settleAction(actionId, 'SENT', 'EXECUTED', clock.now(), { delivery: result.delivery })

  // 드라이버가 끝났으므로 여기부터 화면을 확인하는 동안에도 마우스는 사용자만 움직인다
  const rest = ctx.pointer?.()
  // 다른 창이 덮은 순간에 보낸 스크롤도 드라이버가 보냈다고 답할 때가 있다(검증 기록 41장). 창이 비키기 전에 바로 본다
  if (args.action === 'scroll' && run.physicalInput && !interrupted && before) {
    const { id, bounds } = before.window
    const spot = at ?? screenPoint(bounds, bounds)
    const covered = spot && ctx.driver.covered?.(id, spot, { deadlineMs: QUERY_MS })
    interrupted = (await covered?.catch(() => false)) ?? false
  }

  const outcome = await confirm()
  return hasMoved(await rest, await ctx.pointer?.()) ? { ...outcome, takenOver: true } : outcome

  // 드라이버의 성공 반환은 증거가 아니다. 새 관측에서 달라진 것을 확인한다
  async function confirm(): Promise<ActionOutcome> {
    const typed = args.action === 'type' ? { text: args.text ?? '', node: nodes[0] } : undefined
    let after: Observation | undefined
    for (let i = 0; i < SETTLE_TRIES; i++) {
      if (i > 0) await clock.sleep(SETTLE_MS)
      after = await ctx.observe().catch(() => undefined)
      if (after && (typed ? hasText(after, typed.text, typed.node) : after.signature !== before?.signature)) {
        return settle('EXECUTED', 'VERIFIED', undefined, after)
      }
    }
    if (!after) return settle('EXECUTED', 'UNKNOWN', 'DELIVERY_UNKNOWN')
    if (!interrupted) return settle('EXECUTED', 'FAILED', typed ? 'TEXT_MISMATCH' : undefined, after)
    // 이유를 기록해 두어야 같은 조작을 되풀이한 횟수에서 뺄 수 있다. 모델에는 오류가 아니라 안내로 알린다
    const { error: _, ...failed } = settle('EXECUTED', 'FAILED', 'TARGET_NOT_READY', after)
    return { ...failed, interrupted }
  }
}

/** 사용자가 등록한 작업을 승인받아 실행한다. 제한 시간을 넘기면 어디까지 됐는지 알 수 없다 */
async function performTask(args: ActArgs, ctx: ActionContext): Promise<ActionOutcome> {
  const { store, clock, run } = ctx
  const id = args.taskId ?? ''
  const task = ctx.task?.(id)
  if (!task) throw new CuError('POLICY_DENIED')
  // 결과를 모르는 작업이 있으면 승인을 묻지 않는다
  if (store.unknownActions(run.runId).length > 0) throw new CuError('DELIVERY_UNKNOWN')
  const fingerprint = ctx.hash(JSON.stringify([run.runId, args.action, id]))
  if (store.repeatCount(run.runId, fingerprint) >= MAX_REPEATS) throw new CuError('NOT_SUPPORTED', '같은 작업 반복')
  const approvalId = await askIfNeeded(args, ctx, [], undefined, fingerprint, task.text)
  const actionId = ctx.newId('a')
  const prepared = store.prepareAction(
    {
      actionId,
      requestId: ctx.newId('req'),
      runId: run.runId,
      kind: args.action,
      target: { task: id },
      fingerprint,
      ...(approvalId ? { approvalId } : {}),
    },
    ctx.epoch,
    clock.now(),
  )
  if (!prepared.ok) throw new CuError(prepared.code)
  if (ctx.signal?.aborted || !store.markSent(actionId, ctx.epoch, clock.now())) {
    const error = ctx.signal?.aborted ? 'SESSION_UNAVAILABLE' : 'LEASE_LOST'
    store.settleAction(actionId, 'PREPARED', 'ERROR', clock.now(), { delivery: 'not_sent', errorCode: error })
    return { actionId, status: 'ERROR', delivery: 'not_sent', error }
  }

  const result = await task.run().catch(() => ({ started: true, exitCode: null, output: '' }))
  const [status, delivery, error]: [ActionStatus, ActionOutcome['delivery'], ErrorCode | undefined] = !result.started
    ? ['ERROR', 'not_sent', 'NOT_SUPPORTED']
    : result.exitCode === null
      ? ['UNKNOWN', 'uncertain', 'DELIVERY_UNKNOWN']
      : [result.exitCode === 0 ? 'VERIFIED' : 'FAILED', 'verified', undefined]
  const more = { delivery, progress: status === 'VERIFIED', ...(error ? { errorCode: error } : {}) }
  if (status === 'VERIFIED' || status === 'FAILED') {
    store.settleAction(actionId, 'SENT', 'EXECUTED', clock.now(), { delivery })
    store.settleAction(actionId, 'EXECUTED', status, clock.now(), more)
  } else store.settleAction(actionId, 'SENT', status, clock.now(), more)
  return { actionId, status, delivery, result, ...(error ? { error } : {}) }
}

/** 어느 한쪽이라도 읽지 못했으면 움직였다고 보지 않는다 */
const hasMoved = (a: Point | undefined, b: Point | undefined): boolean =>
  a !== undefined && b !== undefined && Math.hypot(a.x - b.x, a.y - b.y) > MOVED

function checkArgs(args: ActArgs): void {
  const need = (ok: unknown, hint: string) => {
    if (!ok) throw new CuError('INVALID_ARGS', `${args.action} needs ${hint}`)
  }
  const start = Number(args.elementId !== undefined) + Number(args.box !== undefined)
  const end = Number(args.toElementId !== undefined) + Number(args.toBox !== undefined)
  if (args.action !== 'open_app' && args.action !== 'run_task') need(args.observationId, 'observationId')
  switch (args.action) {
    case 'click':
    case 'double_click':
    case 'right_click':
      return need(start === 1, 'either elementId or box')
    case 'type':
      need(args.text && !args.box, 'elementId and text, not box')
      return need(args.elementId, 'one more argument: missing elementId. Use the ID of the text field, such as e1')
    case 'key':
      return need(args.keys, 'keys')
    case 'scroll':
      need(!args.box, 'elementId, not box')
      need(args.elementId, 'one more argument: missing elementId. Use the ID of any item inside the list to scroll')
      return need(args.direction, 'one more argument: missing direction (up, down, left or right)')
    case 'drag':
      return need(start === 1 && end === 1, 'elementId and toElementId')
    case 'focus_window':
      return need(args.windowId, 'windowId')
    case 'open_app':
      return need(args.appId, 'appId')
    case 'run_task':
      return need(args.taskId, 'taskId')
    default:
      return args.action satisfies never
  }
}

function latest(args: ActArgs, { observation, otherWindows }: ActionContext): Observation {
  const id = args.observationId ?? ''
  // 좌표는 모델이 본 이미지가 마지막 관측의 것이어야 한다
  const byPoint = args.box !== undefined || args.toBox !== undefined
  const known = observation?.id === id || (!byPoint && observation?.sameAs.has(id))
  if (!observation || !known) throw new CuError('STALE_OBSERVATION')
  const other = args.action === 'focus_window' && otherWindows.some((w) => w.id === args.windowId)
  if (args.windowId && args.windowId !== observation.window.id && !other) throw new CuError('STALE_OBSERVATION')
  return observation
}

function lookup(observation: Observation | undefined, id: string): TreeNode {
  const node = observation?.nodes.get(id)
  if (!node) throw new CuError('STALE_OBSERVATION')
  return node
}

/** 승인을 물을 때 보일 이름. 이름이 없으면 값으로 무엇을 누르는지 알린다 */
function shown(node: TreeNode): string {
  if (node.name.trim() || node.secure) return node.name
  const value = (node.value ?? '').replace(/\s+/g, ' ').trim()
  return value.length > MAX_SHOWN ? `${value.slice(0, MAX_SHOWN)}…` : value
}

const ids = (nodes: TreeNode[]) => nodes.map((n) => ({ role: n.role, name: n.name, nativeId: n.nativeId }))

/** 좌표는 보내기 전에 미리 계산해 창 밖이면 기록도 남기지 않고 거부한다 */
function resolve(args: ActArgs, observation: Observation): { from?: Place; to?: Place } {
  const point = (box: Box | undefined): Place | undefined => {
    if (!box) return undefined
    if (!observation.transform)
      throw new CuError(
        'INVALID_ARGS',
        'box needs a latest observation with an image. Call cu_observe with mode visual first',
      )
    return { windowPoint: boxCenterToWindowPoint(box, observation.transform) }
  }
  const from = point(args.box)
  const to = point(args.toBox)
  return { ...(from ? { from } : {}), ...(to ? { to } : {}) }
}

async function askIfNeeded(
  args: ActArgs,
  ctx: ActionContext,
  nodes: TreeNode[],
  before: Observation | undefined,
  fingerprint: string,
  what: string,
): Promise<string | undefined> {
  const verdict = decide({
    args,
    nodes,
    sensitiveTarget: ctx.sensitiveTarget,
    browserUi: before?.window.browserUi === true,
    allowClipboard: ctx.allowClipboard,
  })
  if (verdict.kind === 'deny') throw new CuError('POLICY_DENIED')
  const repeated = ctx.sentBeforeResume.find((sent) => isRepeat(sent, args, nodes))
  if (verdict.kind === 'allow' && !repeated) return undefined
  const effect = [
    ...(repeated ? ['멈추기 전에 이미 보낸 조작과 같음. 허용하면 두 번 실행될 수 있음'] : []),
    ...(verdict.kind === 'approve' ? [verdict.effect] : []),
  ].join('. ')

  const { store, clock, run } = ctx
  if (!store.transition(run.runId, 'RUNNING', 'WAIT_APPROVAL', clock.now())) throw new CuError('SESSION_UNAVAILABLE')
  const answer = await ctx.approve({
    window: before?.window.title ?? run.targetId,
    action: what,
    effect,
    timeoutMs: APPROVAL_MS,
  })
  // 물을 수 없는 환경에서는 승인으로 보지 않고 WAIT_APPROVAL에 머문다
  if (answer === undefined) throw new CuError('APPROVAL_DENIED')
  const approvalId = ctx.newId('ap')
  store.saveApproval({
    approvalId,
    runId: run.runId,
    actionHash: fingerprint,
    scope: effect,
    decision: answer ? 'APPROVED' : 'DENIED',
    expiresAt: clock.now() + APPROVAL_MS,
    ...(before ? { observationId: before.id } : {}),
  })
  // 기다리는 동안 사용자가 멈췄으면 상태가 이미 바뀌어 있다
  if (!store.transition(run.runId, 'WAIT_APPROVAL', 'RUNNING', clock.now())) throw new CuError('SESSION_UNAVAILABLE')
  if (!answer) throw new CuError(repeated ? 'ALREADY_DONE' : 'APPROVAL_DENIED')
  if (repeated) ctx.sentBeforeResume.splice(ctx.sentBeforeResume.indexOf(repeated), 1)
  return approvalId
}

const MAX_SHOWN = 80
/** 모델이 스크롤 양을 빠뜨렸을 때 쓰는 값 */
const SCROLL_STEPS = 3

/** 되풀이해도 바뀌는 것이 없는 조작 */
const HARMLESS = new Set(['scroll', 'focus_window', 'open_app'])

/** 모델은 재개하면 보낸 조작을 새 요청으로 다시 만들 수 있다. 안내 문구만으로는 막지 못했다(검증 기록 17.2) */
function isRepeat(sent: SentAction, args: ActArgs, nodes: TreeNode[]): boolean {
  if (sent.kind !== args.action || HARMLESS.has(sent.kind)) return false
  if (args.action === 'run_task') return sent.target.task === args.taskId
  if (JSON.stringify(sent.target.elements ?? []) !== JSON.stringify(ids(nodes))) return false
  if (args.action === 'key') return sent.target.keys === args.keys?.toLowerCase()
  if (args.action !== 'type') return true
  // 입력한 글자는 저장하지 않으므로 글자 수와 지금 화면으로 판단한다. 값을 읽을 수 없으면 묻는다
  const value = nodes[0]?.value
  const text = args.text ?? ''
  return sent.textLength === text.length && (value === undefined || normalize(value).includes(normalize(text)))
}

async function recheckWindow(ctx: ActionContext, wanted: WindowInfo): Promise<ActionRequest> {
  const windows = await ctx.driver.listWindows(ctx.run.targetId, { deadlineMs: QUERY_MS })
  if (!windows.some((w) => w.id === wanted.id && w.pid === wanted.pid)) throw new CuError('STALE_OBSERVATION')
  return { kind: 'focus_window' }
}

/** 관측과 전송 사이에 화면이 바뀌었는지 다시 확인하고 드라이버 요청을 만든다 */
async function recheck(
  args: ActArgs,
  ctx: ActionContext,
  before: Observation,
  nodes: TreeNode[],
  place: { from?: Place; to?: Place },
  approved: boolean,
): Promise<ActionRequest> {
  const query = { deadlineMs: QUERY_MS }
  const windows = await ctx.driver.listWindows(ctx.run.targetId, query)
  const window = windows.find((w) => w.id === before.window.id)
  // 창 번호는 다른 프로그램에 다시 쓰일 수 있다
  if (!window || window.pid !== before.window.pid) throw new CuError('STALE_OBSERVATION')
  if (window.minimized) throw new CuError('TARGET_NOT_READY')
  const byPoint = place.from !== undefined || place.to !== undefined
  if (byPoint && !sameBounds(window, before.window)) throw new CuError('STALE_OBSERVATION')

  const tree = await ctx.driver.getTree(window.id, query)
  if ((approved || byPoint) && !sameScreen(tree, before)) throw new CuError('STALE_OBSERVATION')
  // 입력 결과는 역할과 이름이 같은 요소에서 찾으므로 그런 요소가 여럿이면 입력하지 않는다
  const byValue = args.action !== 'type'
  // 같은 목록의 어느 칸으로 보내도 스크롤되므로, 내용이 같은 칸이 여럿이면 자리로 고른다
  const byPlace = args.action === 'scroll'
  const fresh = nodes.map((node) => refind(node, tree, { byValue, byPlace }))
  if (pressesByMouse(args, ctx.run)) for (const node of fresh) assertClickable(node.bounds, window.bounds)
  return toRequest(args, { from: place.from ?? ref(fresh[0]), to: place.to ?? ref(fresh.at(-1)) })
}

/** 요소의 자리를 실제 마우스로 누르는 조작 */
const PRESSES = new Set<ActArgs['action']>(['click', 'double_click', 'right_click', 'drag'])
const pressesByMouse = (args: ActArgs, run: { physicalInput: boolean }) => run.physicalInput && PRESSES.has(args.action)

const ref = (node: TreeNode | undefined): Place | undefined => node && { ref: node.ref }

const sameBounds = (a: WindowInfo, b: WindowInfo) => JSON.stringify(a.bounds) === JSON.stringify(b.bounds)

function sameScreen(tree: Tree, before: Observation): boolean {
  const key = (n: TreeNode) => JSON.stringify([n.role, n.nativeId, n.name, n.enabled, n.secure ? undefined : n.value])
  const now = tree.nodes.filter((n) => n.visible).map(key)
  return JSON.stringify(now) === JSON.stringify([...before.nodes.values()].map(key))
}

function toRequest(args: ActArgs, at: { from: Place | undefined; to: Place | undefined }): ActionRequest {
  const must = <T>(value: T | undefined): T => {
    if (value === undefined) throw new CuError('INVALID_ARGS')
    return value
  }
  const element = at.from && 'ref' in at.from ? { ref: at.from.ref } : {}
  switch (args.action) {
    case 'click':
    case 'double_click':
    case 'right_click':
      return { kind: args.action, at: must(at.from) }
    case 'type':
      return { kind: 'type', text: must(args.text), ...element }
    case 'key':
      return { kind: 'key', keys: must(args.keys).toLowerCase(), ...element }
    case 'scroll':
      return { kind: 'scroll', direction: must(args.direction), amount: args.amount ?? SCROLL_STEPS, ...element }
    case 'drag':
      return { kind: 'drag', from: must(at.from), to: must(at.to) }
    case 'focus_window':
      return { kind: 'focus_window' }
    case 'open_app':
    case 'run_task':
      throw new CuError('INVALID_ARGS')
    default:
      return args.action satisfies never
  }
}

const normalize = (value: string) => value.replace(/\r\n?/g, '\n').normalize('NFC')

function hasText(after: Observation, text: string, target: TreeNode | undefined): boolean {
  const same = (n: TreeNode) =>
    !target || (n.role === target.role && n.nativeId === target.nativeId && n.name === target.name)
  return [...after.nodes.values()].some((n) => {
    const value = same(n) && n.value !== undefined ? normalize(n.value) : ''
    return value.includes(normalize(text)) && (!target || value !== normalize(target.value ?? ''))
  })
}
