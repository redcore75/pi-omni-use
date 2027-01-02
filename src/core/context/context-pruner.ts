import type { Pressure } from './token-budget.ts'

const MARK = '[pruned]'

export interface ResultEntry {
  entryId: string
  text: string
  hasImage: boolean
  /** 모델이 지금 할 일을 적은 결과. 이 앞의 것은 끝난 일이다 */
  hasTask?: boolean
}

export interface Prune {
  entryId: string
  summary: string
  /** 변경분의 기준이 되던 관측이 사라졌는지 */
  dropsObservation: boolean
  hadImage: boolean
}

/** 오래된 순서로 받은 cu_* 결과 중 요약으로 바꿀 것을 고른다. 가장 최근 결과는 바꾸지 않는다. */
export function selectPrunes(results: readonly ResultEntry[], level: Pressure, maxImages: number): Prune[] {
  const imageIds = results.filter((r) => r.hasImage).map((r) => r.entryId)
  const keep = new Set(imageIds.slice(-maxImages))
  const latest = results.at(-1)?.entryId
  const task = results.findLastIndex((r) => r.hasTask)
  return results
    .filter((r, i) => r.entryId !== latest && i !== task && !r.text.startsWith(MARK))
    .filter(
      (r) =>
        results.indexOf(r) < task ||
        (r.hasImage ? !keep.has(r.entryId) || level !== 'images_only' : level !== 'images_only'),
    )
    .map((r) => ({
      entryId: r.entryId,
      summary: `${MARK} ${brief(r.text)}`,
      dropsObservation: /"observationId"/.test(r.text),
      hadImage: r.hasImage,
    }))
}

function brief(text: string): string {
  try {
    const { ok, error, actionId, observationId, recorded } = JSON.parse(text) as Record<string, unknown>
    return JSON.stringify({ ok, error, actionId, observationId, recorded })
  } catch {
    return 'earlier result'
  }
}
