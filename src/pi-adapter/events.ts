import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

export type Continuation = { allowed: false } | { allowed: true; instruction: string }

/** 실행 상태를 가진 쪽이 구현한다 */
export interface RunHooks {
  /** cu_*가 아닌 도구를 막아야 하는지 */
  restrictsTools(): boolean
  reserveContinuation(): Promise<Continuation>
  recordSettled(aborted: boolean): Promise<void>
  /** 모델 요청이 오류로 끝났다. 더 요청하면 안 되면 false */
  modelFailed(): boolean
  modelRetried(): void
  modelAnswered(): void
  /** 모델에 요청을 보낸다 */
  modelAsked(): void
  /** 모델의 답이 끝났거나 중단됐다 */
  modelDone(): void
}

export function wireEvents(pi: ExtensionAPI, run: RunHooks): void {
  pi.on('tool_call', (event) => {
    if (run.restrictsTools() && !event.toolName.startsWith('cu_')) {
      return { block: true, reason: 'Only cu_* tools can be used while Computer Use is running.' }
    }
  })

  pi.on('agent_before_settle', async (event, ctx) => {
    if (event.outcome !== 'completed' || event.continue) return
    // event.context.canContinue는 안내문을 넣기 전 상태라 정상 종료 뒤에는 항상 거짓이다. 조건으로 쓰지 않는다
    if (ctx.hasPendingMessages() || event.context.pendingMessages.length > 0) return
    const decision = await run.reserveContinuation()
    if (!decision.allowed) return
    return {
      // entries를 돌려주면 앞선 확장의 제안을 통째로 바꾸므로 먼저 펼친다
      entries: [
        ...event.entries,
        { type: 'custom_message', customType: 'cu-resume', content: decision.instruction, display: false },
      ],
      continue: true,
    }
  })

  // 다시 요청하는 것은 Pi의 자동 재시도에 맡긴다. 여기서도 요청하면 한 장애에 요청이 몇 배로 늘어난다
  pi.on('agent_end', (event, ctx) => {
    run.modelDone()
    const last = event.messages.findLast((message) => message.role === 'assistant')
    if (last?.stopReason === 'error' && !run.modelFailed()) ctx.abort()
  })
  pi.on('agent_start', () => run.modelRetried())
  pi.on('turn_start', () => run.modelAsked())
  pi.on('message_end', (event) => {
    const { message } = event
    if (message.role === 'assistant') run.modelDone()
    if (message.role === 'assistant' && message.stopReason !== 'error' && message.stopReason !== 'aborted')
      run.modelAnswered()
  })

  pi.on('agent_settled', (event) => run.recordSettled(event.aborted))
}
