export interface Element {
  id: string
  role: string
  label: string
  enabled: boolean
  value?: string
}

export const same = (a: Element | undefined, b: Element) => JSON.stringify(a) === JSON.stringify(b)

/** 역할마다 먼저 넣는 수. 크게 하면 버튼이 많은 앱에서 버튼이 밀려난다 */
const PER_ROLE = 2

/**
 * 다 보낼 수 없을 때 먼저 보낼 순서. 새로 생기거나 바뀐 요소, 역할별로 앞의 몇 개, 나머지 순이다.
 * 행 안의 칸은 행보다 뒤로 보낸다. 칸이 자리를 차지하면 아래쪽 행이 빠져 모델이 목록의 끝을 잘못 안다(드라이버 매핑 G26).
 * 메뉴와 버튼이 많은 앱에서도 목록 항목과 입력란이 보이게 한다. 쓸 수 없거나 이름이 없는 요소는 뒤로 보낸다.
 */
export function prioritize(
  elements: readonly Element[],
  fresh: ReadonlySet<string>,
  cells: ReadonlySet<string>,
): Element[] {
  const taken = new Map<string, number>()
  const ranked = elements.map((element) => {
    const isFresh = fresh.has(element.id)
    const group = `${isFresh}|${element.role}`
    const count = taken.get(group) ?? 0
    const useful = element.enabled && Boolean(element.label.trim() || element.value)
    if (useful) taken.set(group, count + 1)
    const rank = !useful ? 2 : count < PER_ROLE ? 0 : cells.has(element.id) ? 1.5 : 1
    return { element, rank: rank + (isFresh ? 0 : 3) }
  })
  return ranked.sort((x, y) => x.rank - y.rank).map((r) => r.element)
}

/** 모델이 볼 수 없는 화면을 기준으로 한 변경분은 해석할 수 없으므로 전체를 다시 보낸다 */
export function needsFull(state: { baseVisible: boolean; deltasSinceFull: number; maxDeltas: number }): boolean {
  return !state.baseVisible || state.deltasSinceFull >= state.maxDeltas
}
