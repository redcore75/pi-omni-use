import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

export type Continuation = { allowed: false } | { allowed: true; instruction: string }

/** 실행 상태를 가진 쪽이 구현한다 */
export interface RunHooks {
  /** cu_*가 아닌 도구를 막아야 하는지 */
  restrictsTools(): boolean
  reserveContinuation(): Promise<Continuation>
  recordSettled(aborted: boolean): Promise<void>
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

  pi.on('agent_settled', (event) => run.recordSettled(event.aborted))
}
