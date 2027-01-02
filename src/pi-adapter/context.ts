import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import type { Prune, ResultEntry, selectPrunes } from '../core/context/context-pruner.ts'
import { TASK_KEY } from '../core/controller.ts'
import { pressure } from '../core/context/token-budget.ts'

export interface ContextHooks {
  isActive(): boolean
  /** 오래된 결과 중 요약으로 바꿀 것을 고른다 */
  selectPrunes: typeof selectPrunes
  answered(inputTokens: number): void
  pruned(results: readonly Prune[]): void
  maxImages(): number
  forgetBase(): void
  setTight(tight: boolean): void
  summary(): string | undefined
  compactStarted(): void
  compactEnded(ok: boolean, reason?: string): void
}

export function wireContext(pi: ExtensionAPI, run: ContextHooks): void {
  let restore = false

  pi.on('message_end', ({ message }) => {
    if (!run.isActive() || message.role !== 'assistant') return
    const { input, cacheRead, cacheWrite } = message.usage
    run.answered(input + cacheRead + cacheWrite)
  })
  pi.on('turn_end', (event, ctx) => {
    if (!run.isActive()) return
    const results: ResultEntry[] = event.context.contextEntries.flatMap(({ sourceEntry, messages }) =>
      messages.flatMap((message) => {
        if (message.role !== 'toolResult' || !message.toolName.startsWith('cu_')) return []
        const text = message.content.map((part) => (part.type === 'text' ? part.text : '')).join('')
        const hasImage = message.content.some((part) => part.type === 'image')
        return [{ entryId: sourceEntry.id, text, hasImage, hasTask: text.includes(TASK_KEY) }]
      }),
    )
    const level = pressure(ctx.getContextUsage()?.percent)
    run.setTight(level === 'tight')
    const prunes = run.selectPrunes(results, level, run.maxImages())
    if (prunes.length === 0) return
    run.pruned(prunes)
    if (prunes.some((p) => p.dropsObservation)) run.forgetBase()
    return {
      entries: [
        ...event.entries,
        ...prunes.map((p) => ({
          type: 'context_edit' as const,
          targetId: p.entryId,
          replacement: { content: [{ type: 'text' as const, text: p.summary }] },
        })),
      ],
    }
  })

  pi.on('session_before_compact', () => run.compactStarted())
  pi.on('session_compact', () => {
    restore = run.isActive()
    run.compactEnded(true)
  })
  pi.on('session_compact_failed', (event) =>
    run.compactEnded(false, event.aborted ? 'compact_aborted' : 'compact_failed'),
  )

  // 새 요청을 보내지 않고, Pi가 다음에 보내는 요청 끝에 현재 상태만 덧붙인다
  pi.on('context', (event) => {
    if (!restore || !run.isActive()) return
    const summary = run.summary()
    if (!summary) return
    const state = { role: 'custom' as const, customType: 'cu-state', content: summary, display: false }
    return { messages: [...event.messages, { ...state, timestamp: Date.now() }] }
  })
}
