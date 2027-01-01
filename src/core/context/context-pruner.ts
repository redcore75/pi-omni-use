import type { Pressure } from './token-budget.ts'

const MARK = '[pruned]'

export interface ResultEntry {
  entryId: string
  text: string
  hasImage: boolean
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
  return results
    .filter((r) => r.entryId !== latest && !r.text.startsWith(MARK))
    .filter((r) => (r.hasImage ? !keep.has(r.entryId) || level !== 'images_only' : level !== 'images_only'))
    .map((r) => ({
      entryId: r.entryId,
      summary: `${MARK} ${brief(r.text)}`,
      dropsObservation: /"observationId"/.test(r.text),
      hadImage: r.hasImage,
    }))
}

function brief(text: string): string {
  try {
    const { ok, error, actionId, observationId } = JSON.parse(text) as Record<string, unknown>
    return JSON.stringify({ ok, error, actionId, observationId })
  } catch {
    return 'earlier result'
  }
}
