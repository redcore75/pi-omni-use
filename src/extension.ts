import { type ExtensionAPI, VERSION } from '@earendil-works/pi-coding-agent'
import { selectPrunes } from './core/context/context-pruner.ts'
import { heldNotice } from './pi-adapter/notices.ts'
import { registerCommands, registerDoctor } from './pi-adapter/commands.ts'
import { unsupportedPiReason } from './pi-adapter/compat.ts'
import { wireContext } from './pi-adapter/context.ts'
import { wireEvents } from './pi-adapter/events.ts'
import { modelProblem, normalizeBox } from './pi-adapter/model.ts'
import { type Overrides, Session } from './pi-adapter/session.ts'
import { registerTools } from './pi-adapter/tools.ts'

export default function extension(pi: ExtensionAPI): void {
  assemble(pi, {})
}

/** 구현을 조립한다. overrides는 시험에서 드라이버와 저장 위치를 바꿀 때만 쓴다 */
export function assemble(pi: ExtensionAPI, overrides: Overrides, version = VERSION): Session {
  const session = new Session(pi, overrides)
  registerDoctor(pi, session)

  const problem = unsupportedPiReason(version)
  if (problem) {
    pi.on('session_start', (_event, ctx) => ctx.ui.notify(problem, 'error'))
    return session
  }

  registerTools(pi, {
    cu_observe: (args, { ctx }) =>
      session.call(ctx, (c) => c.observe(session.config ? normalizeBox(args, ctx.model, session.config) : args)),
    cu_act: (args, { ctx, signal }) =>
      session.call(ctx, (c) => c.act(session.config ? normalizeBox(args, ctx.model, session.config) : args, signal)),
    cu_wait: (args, { ctx, signal }) => session.call(ctx, (c) => c.wait(args, signal)),
    cu_note: (args, { ctx }) => session.call(ctx, (c) => c.note(args)),
    cu_finish: (args, { ctx }) => session.call(ctx, (c) => c.finish(args)),
    cu_docs: (args, { ctx }) => session.call(ctx, (c) => c.docs(args)),
    cu_plan: (args, { ctx }) => session.call(ctx, (c) => c.plan(args)),
    cu_verdict: (args, { ctx }) => session.call(ctx, (c) => c.verdict(args)),
  })
  registerCommands(pi, session)

  const isActive = () => session.isActive()
  const runId = () => session.controller?.run?.runId
  wireEvents(pi, {
    restrictsTools: () => session.restrictsTools(),
    reserveContinuation: async () => (await session.controller?.reserveContinuation()) ?? { allowed: false },
    modelFailed: () => session.controller?.modelFailed() ?? true,
    modelRetried: () => session.controller?.modelRetried(),
    modelAnswered: () => session.controller?.modelAnswered(),
    modelAsked: () => session.controller?.modelAsked(),
    modelDone: () => session.controller?.modelDone(),
    recordSettled: async (aborted) => {
      await session.controller?.recordSettled(aborted)
      session.settled()
    },
  })
  wireContext(pi, {
    isActive,
    selectPrunes: overrides.selectPrunes ?? selectPrunes,
    answered: (inputTokens) => session.metrics.answered(runId(), inputTokens),
    pruned: (results) => session.metrics.pruned(runId(), results),
    maxImages: () => session.config?.context.maxImages ?? 1,
    forgetBase: () => session.controller?.forgetBase(),
    setTight: (tight) => session.controller?.setTight(tight),
    summary: () => session.controller?.summary(),
    compactStarted: () => session.controller?.compactStarted(),
    compactEnded: (ok, reason) => {
      if (ok && isActive()) session.metrics.compacted(runId())
      session.controller?.compactEnded(ok, reason)
    },
  })

  pi.on('session_start', (_event, ctx) => {
    if (!session.hasState()) return
    session.store().recover(Date.now())
    session.cleanUp(ctx)
    const open = session.store().openRuns()
    const paused = open.filter((run) => run.state === 'PAUSED')
    // 자동으로 이어 가지 않고 알리기만 한다
    if (paused[0]) ctx.ui.notify(`멈춘 실행이 있습니다: ${paused[0].goal}\n/cu-resume ${paused[0].runId}`, 'info')
    const held = open.find((run) => run.state !== 'PAUSED')
    if (held) ctx.ui.notify(`${heldNotice(held)}\n/cu-resume ${held.runId}`, 'info')
  })
  pi.on('turn_start', () => session.controller?.newTurn())
  pi.on('tool_execution_end', (event) => {
    // 실행 함수는 예외를 던지지 않으므로 오류는 스키마에 맞지 않은 호출이다
    if (!event.isError || !event.toolName.startsWith('cu_') || !isActive()) return
    // 뒤에는 받은 인수가 붙는다. 어떤 잘못인지는 앞의 두 줄에 있다
    const why = textOf((event.result as { content?: unknown } | undefined)?.content).split('\n', 2)
    session.controller?.recordInvalidCall([event.toolName, ...why].join(' '))
  })
  // 켜지지 않은 도구는 Pi가 이름만 알리고 끝내므로 쓸 수 있는 도구를 알린다
  pi.on('message_end', ({ message }) => {
    if (message.role !== 'toolResult' || !message.isError || !message.toolName.startsWith('cu_') || !isActive()) return
    if (textOf(message.content) !== `Tool ${message.toolName} not found`) return
    const usable = pi.getActiveTools().filter((name) => name.startsWith('cu_'))
    // 할 일을 다시 적으면 그 앞의 관측과 조작 결과가 끝난 일로 정리된다
    const next = `${message.toolName} cannot be used at this step. Use only: ${usable.join(', ')}. Continue your current task from where you are. Do not repeat actions you already did.`
    const text = JSON.stringify({ ok: false, next })
    return { message: { ...message, content: [{ type: 'text' as const, text }] } }
  })
  pi.on('model_select', (event, ctx) => {
    const reason = isActive() ? modelProblem(event.model) : undefined
    if (!reason) return
    session.controller?.pause('model')
    ctx.abort()
    ctx.ui.notify(`실행을 멈췄습니다. ${reason}`, 'warning')
  })
  pi.on('session_shutdown', () => session.close())
  return session
}

function textOf(content: unknown): string {
  const parts = Array.isArray(content) ? (content as { type?: string; text?: string }[]) : []
  return parts.map((part) => (part.type === 'text' ? (part.text ?? '') : '')).join('')
}
