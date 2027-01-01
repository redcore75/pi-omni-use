export interface ContextTotals {
  requests: number
  inputTokens: number
  peakInputTokens: number
  /** 요약으로 바꾼 도구 결과와, 그중 이미지가 있던 것 */
  pruned: number
  prunedImages: number
  compactions: number
}

const empty = (): ContextTotals => ({
  requests: 0,
  inputTokens: 0,
  peakInputTokens: 0,
  pruned: 0,
  prunedImages: 0,
  compactions: 0,
})

/** 실행 하나의 컨텍스트 사용량. 메모리에만 두며 Pi를 다시 시작하면 처음부터 센다 */
export class ContextMetrics {
  #runId: string | undefined
  #totals = empty()

  /** 실행이 바뀌면 새로 센다 */
  of(runId: string | undefined): ContextTotals {
    if (runId !== this.#runId) this.#totals = empty()
    this.#runId = runId
    return this.#totals
  }

  answered(runId: string | undefined, inputTokens: number): void {
    const totals = this.of(runId)
    totals.requests++
    totals.inputTokens += inputTokens
    totals.peakInputTokens = Math.max(totals.peakInputTokens, inputTokens)
  }

  pruned(runId: string | undefined, results: readonly { hadImage: boolean }[]): void {
    const totals = this.of(runId)
    totals.pruned += results.length
    totals.prunedImages += results.filter((r) => r.hadImage).length
  }

  compacted(runId: string | undefined): void {
    this.of(runId).compactions++
  }
}
