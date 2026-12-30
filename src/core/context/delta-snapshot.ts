export interface Element {
  id: string
  role: string
  label: string
  enabled: boolean
  value?: string
}

export interface Delta {
  changes: Element[]
  removed: string[]
}

export function diff(before: readonly Element[], after: readonly Element[]): Delta {
  const old = new Map(before.map((e) => [e.id, JSON.stringify(e)]))
  const now = new Set(after.map((e) => e.id))
  return {
    changes: after.filter((e) => old.get(e.id) !== JSON.stringify(e)),
    removed: before.filter((e) => !now.has(e.id)).map((e) => e.id),
  }
}

/** 모델이 볼 수 없는 화면을 기준으로 한 변경분은 해석할 수 없으므로 전체를 다시 보낸다 */
export function needsFull(state: { baseVisible: boolean; deltasSinceFull: number; maxDeltas: number }): boolean {
  return !state.baseVisible || state.deltasSinceFull >= state.maxDeltas
}
