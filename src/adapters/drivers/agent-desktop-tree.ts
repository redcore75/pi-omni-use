/** 드라이버가 답한 화면 구조를 읽는다. 프로세스를 띄우거나 입력을 보내지 않는다 */
import type { Rect, TreeNode } from '../../core/ports.ts'

export type Json = Record<string, unknown>
export const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
export const str = (value: unknown) => (typeof value === 'string' ? value : '')

const childrenOf = (node: Json): Json[] => (Array.isArray(node.children) ? node.children.filter(isObject) : [])

const statesOf = (node: Json): string[] => (Array.isArray(node.states) ? node.states.map(str) : [])

const canScroll = (node: Json) => Array.isArray(node.available_actions) && node.available_actions.includes('Scroll')

const isSecure = (node: Json) => /secure|password/i.test([str(node.role), ...statesOf(node)].join(' '))

const isHidden = (node: Json) => statesOf(node).some((state) => state === 'offscreen' || state === 'hidden')

const isFolded = (node: Json) => isObject(node.bounds) && node.bounds.height === 0

export function rectOf(value: unknown, unit: Rect['unit']): Rect | undefined {
  if (!isObject(value)) return undefined
  const { x, y, width, height } = value
  if (![x, y, width, height].every((n) => typeof n === 'number' && Number.isFinite(n))) return undefined
  return { x: Number(x), y: Number(y), width: Number(width), height: Number(height), unit }
}

const ROW = /^(option|listitem|row|treeitem)$/

/** 이름도 값도 없는 행은 안의 글자로 구분한다(드라이버 매핑 G18). 조작할 수 있는 칸의 글자는 따로 알린다 */
function rowText(node: Json): string {
  if (!ROW.test(str(node.role)) || str(node.name).trim() || str(node.value).trim()) return ''
  const inner = (child: Json): string[] => {
    if (isSecure(child) || isHidden(child) || str(child.ref_id)) return []
    const own = child.role === 'statictext' && !isFolded(child) ? [clean(str(child.name) || str(child.value))] : []
    return [...own, ...childrenOf(child).flatMap(inner)]
  }
  return childrenOf(node).flatMap(inner).filter(Boolean).join(' ')
}

/** 아이콘 글꼴과 줄바꿈을 뺀다 */
const clean = (text: string) => text.replace(/[\p{Co}\s]+/gu, ' ').trim()

/** 조작할 수 있는 요소. seen은 참조에서 드라이버의 원래 값을 찾는 표다 */
export function nodesIn(tree: Json, unit: Rect['unit']): { nodes: TreeNode[]; seen: Map<string, Json> } {
  const nodes: TreeNode[] = []
  const seen = new Map<string, Json>()
  const visit = (node: Json, inRow: boolean) => {
    const ref = str(node.ref_id)
    const name = rowText(node) || str(node.name)
    // 이름이 있으면 안의 칸보다 먼저 알린다
    const row = ROW.test(str(node.role)) && name.trim() !== ''
    const bounds = rectOf(node.bounds, unit)
    if (ref) {
      seen.set(ref, node)
      nodes.push({
        ref,
        role: str(node.role),
        name,
        enabled: !statesOf(node).includes('disabled'),
        visible: !isHidden(node),
        ...(str(node.native_id) ? { nativeId: str(node.native_id) } : {}),
        ...(typeof node.value === 'string' ? { value: node.value } : {}),
        ...(bounds ? { bounds } : {}),
        ...(isSecure(node) ? { secure: true } : {}),
        // 트리의 하위 항목도 행이다
        ...(inRow && !row ? { inRow: true } : {}),
      })
    }
    for (const child of childrenOf(node)) visit(child, inRow || row)
  }
  visit(tree, false)
  return { nodes, seen }
}

/**
 * 요소를 감싼 가장 가까운 스크롤 영역. 없으면 스크롤할 수 있다고 알리는 상위 요소다(드라이버 매핑 G23).
 * 같은 요소가 여럿이고 영역이 하나로 정해지지 않으면 찾지 않은 것으로 한다
 */
export function scrollAreaOf(tree: Json, target: Json): string | undefined {
  // 단위는 비교에 영향을 주지 않는다
  const key = (n: Json) => JSON.stringify([n.role, n.name, n.native_id, rectOf(n.bounds, 'pixel')])
  const found: (string | undefined)[] = []
  const visit = (node: Json, area?: string, table?: string) => {
    if (key(node) === key(target)) found.push(area ?? table)
    const own = str(node.ref_id) || undefined
    const inside = node.role === 'scrollarea' ? own : area
    const children = childrenOf(node)
    const lists = children.filter(canScroll)
    // 스크롤 막대는 옆에 있는 목록을 움직인다
    const beside = lists.length === 1 ? str(lists[0]?.ref_id) || undefined : undefined
    const outer = canScroll(node) ? own : table
    for (const child of children) visit(child, inside, child.role === 'scrollbar' ? (beside ?? outer) : outer)
  }
  visit(tree)
  return new Set(found).size === 1 ? found[0] : undefined
}

/**
 * X11의 일부 목록은 화면 밖의 행을 숨김 표시 없이 위치만 빼고 준다(드라이버 매핑 G24).
 * 역할이 같은 형제에는 위치가 있을 때만 화면 밖으로 본다. 위치를 아예 알리지 않는 앱이 있기 때문이다
 */
export function markUndrawn(node: Json, outside = false): void {
  const children = childrenOf(node)
  const drawn = new Set(children.filter((c) => isObject(c.bounds)).map((c) => c.role))
  for (const child of children) {
    const hidden = !isObject(child.bounds) && (outside || drawn.has(child.role))
    if (hidden) child.states = [...statesOf(child), 'offscreen']
    markUndrawn(child, hidden)
  }
}

/** 버튼 안의 글자처럼 이름 있는 요소에 든 것과 아이콘 글꼴은 뺀다 */
export function textsIn(node: Json): string[] {
  if (isSecure(node)) return []
  if (str(node.ref_id) && (str(node.name) || rowText(node))) return []
  const text = clean(str(node.name) || str(node.value))
  const own =
    !str(node.ref_id) && node.role === 'statictext' && !isHidden(node) && !isFolded(node) && text ? [text] : []
  return [...own, ...childrenOf(node).flatMap(textsIn)]
}
