/** 페이지의 구조를 읽는다. 입력을 보내지 않는다 */
import type { CDPSession } from 'playwright-core'
import type { Rect, TreeNode } from '../../core/ports.ts'

/** 페이지가 바꿀 수 없는 별도 실행 공간의 이름 */
const WORLD = 'pi-omni-use'
const MAX_NODES = 1_500

const ROLES: Record<string, string> = { textbox: 'textfield', searchbox: 'textfield', MenuListOption: 'option' }
const INTERACTIVE = new Set([
  ...['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option', 'switch'],
  ...['menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'slider', 'spinbutton', 'treeitem', 'Date', 'DateTime'],
  ...['ColorWell', 'InputTime', 'DisclosureTriangle'],
])
const EDITABLE = /^(textbox|searchbox|spinbutton|combobox)$/

interface AxNode {
  nodeId: string
  parentId?: string
  ignored?: boolean
  role?: { value?: string }
  name?: { value?: string }
  value?: { value?: string | number }
  properties?: { name: string; value: { value?: unknown } }[]
  backendDOMNodeId?: number
}

interface Facts {
  /** 화면에 보이는 부분. 보이지 않으면 없다 */
  rect: [number, number, number, number] | null
  secure: boolean
  id: string
  select: boolean
  /** 같은 문단의 글자를 잇는 번호 */
  block: number
}

export interface PageInfo {
  title: string
  width: number
  height: number
  left: number
  top: number
  ratio: number
  /** 세로로 얼마나 내렸는지(%). 내릴 것이 없으면 없다 */
  scrolled: number | null
}

export interface FrameContent {
  nodes: (Omit<TreeNode, 'ref' | 'bounds'> & { backendId: number; select: boolean; rect: Facts['rect'] })[]
  texts: string[]
  complete: boolean
}

export async function isolated(cdp: CDPSession, frameId: string): Promise<number> {
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', { frameId, worldName: WORLD })
  return executionContextId
}

export async function pageInfo(cdp: CDPSession, frameId: string): Promise<PageInfo> {
  const { result } = await cdp.send('Runtime.evaluate', {
    contextId: await isolated(cdp, frameId),
    returnByValue: true,
    expression: `(${readInfo})()`,
  })
  return result.value as PageInfo
}

const readInfo = `() => {
  const root = document.scrollingElement || document.documentElement
  const room = root.scrollHeight - innerHeight
  return {
    title: document.title, width: innerWidth, height: innerHeight, ratio: devicePixelRatio,
    left: screenX + Math.max(0, (outerWidth - innerWidth) / 2), top: screenY + Math.max(0, outerHeight - innerHeight),
    scrolled: room > 1 ? Math.round((root.scrollTop / room) * 100) : null,
  }
}`

/** 접근성 트리에는 화면 밖과 비밀번호 칸이 구분되지 않아 따로 읽는다. 값은 돌려주지 않는다 */
const readFacts = `function (...nodes) {
  const SECRET = /^(one-time-code|current-password|new-password|cc-number|cc-csc)$/
  const clip = (rect, el) => {
    let [x1, y1, x2, y2] = [rect.left, rect.top, rect.right, rect.bottom]
    const cut = (r) => { x1 = Math.max(x1, r.left); y1 = Math.max(y1, r.top); x2 = Math.min(x2, r.right); y2 = Math.min(y2, r.bottom) }
    let fixed = false
    for (let at = el; at && at !== document.documentElement && at !== document.body; at = at.parentElement || (at.getRootNode().host ?? null)) {
      const style = getComputedStyle(at)
      if (at !== el && !fixed && style.overflow !== 'visible') cut(at.getBoundingClientRect())
      if (style.position === 'fixed') fixed = true
    }
    cut({ left: 0, top: 0, right: innerWidth, bottom: innerHeight })
    return x2 - x1 >= 1 && y2 - y1 >= 1 ? [x1, y1, x2 - x1, y2 - y1] : null
  }
  const blocks = new Map()
  return nodes.map((node) => {
    const el = node.nodeType === 1 ? node : node.parentElement
    if (!el || !el.isConnected) return { rect: null, secure: false, id: '', select: false, block: -1 }
    const range = document.createRange()
    if (node.nodeType !== 1) range.selectNode(node)
    const box = node.nodeType === 1 ? node.getBoundingClientRect() : range.getBoundingClientRect()
    const shown = el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
    // 모양을 바꾼 선택 상자는 실제 칸을 투명하게 두고 이름표만 보인다
    const label = el.labels && el.labels[0]
    const proxy = !shown && /^(checkbox|radio)$/.test(el.type) && label && label.checkVisibility()
    let block = el
    while (block.parentElement && getComputedStyle(block).display.startsWith('inline')) block = block.parentElement
    if (!blocks.has(block)) blocks.set(block, blocks.size)
    const hints = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/)
    return {
      rect: shown ? clip(box, el) : proxy ? clip(label.getBoundingClientRect(), label) : null,
      secure: el.type === 'password' || hints.some((h) => SECRET.test(h)),
      id: node.nodeType === 1 ? el.id : '',
      select: el.tagName === 'SELECT',
      block: blocks.get(block),
    }
  })
}`

/** 프레임 하나의 요소와 글자 */
export async function readFrame(cdp: CDPSession, frameId: string): Promise<FrameContent> {
  const { nodes: all } = (await cdp.send('Accessibility.getFullAXTree', { frameId })) as { nodes: AxNode[] }
  const byId = new Map(all.map((n) => [n.nodeId, n]))
  const role = (n: AxNode) => n.role?.value ?? ''
  const prop = (n: AxNode, name: string) => n.properties?.find((p) => p.name === name)?.value.value
  const interactive = (n: AxNode) =>
    !n.ignored &&
    (INTERACTIVE.has(role(n)) || (prop(n, 'focusable') === true && !/^(RootWebArea|Iframe|dialog)$/.test(role(n))))
  /** 이름 있는 요소 안의 글자는 이미 이름으로 알린다. 입력란 안의 글자는 값이다 */
  const inside = (n: AxNode): boolean => {
    for (let at = byId.get(n.parentId ?? ''); at; at = byId.get(at.parentId ?? ''))
      if (interactive(at) && (at.name?.value || EDITABLE.test(role(at)))) return true
    return false
  }
  const wanted = all.filter((n) => {
    if (n.backendDOMNodeId === undefined || n.ignored) return false
    // 닫힌 선택 목록의 항목은 화면에 없다
    if (role(n) === 'MenuListOption' || (role(n) === 'option' && inPopup(n, byId))) return false
    return interactive(n) || (role(n) === 'StaticText' && !inside(n))
  })
  const taken = wanted.slice(0, MAX_NODES)
  const facts = await factsOf(cdp, frameId, taken)

  const nodes: FrameContent['nodes'] = []
  const texts = new Map<number, string>()
  for (const [i, n] of taken.entries()) {
    const fact = facts[i]
    if (!fact?.rect || n.backendDOMNodeId === undefined) continue
    const name = String(n.name?.value ?? '').trim()
    if (role(n) === 'StaticText') {
      if (name) texts.set(fact.block, [texts.get(fact.block), name].filter(Boolean).join(' '))
      continue
    }
    const value = fact.secure ? undefined : valueOf(role(n), n, prop)
    nodes.push({
      backendId: n.backendDOMNodeId,
      role: ROLES[role(n)] ?? role(n).toLowerCase(),
      name,
      enabled: prop(n, 'disabled') !== true,
      visible: true,
      select: fact.select,
      rect: fact.rect,
      ...(fact.id ? { nativeId: fact.id } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(fact.secure ? { secure: true } : {}),
    })
  }
  return { nodes, texts: [...texts.values()], complete: wanted.length <= MAX_NODES }
}

function inPopup(n: AxNode, byId: ReadonlyMap<string, AxNode>): boolean {
  const parent = byId.get(n.parentId ?? '')
  return parent?.role?.value === 'MenuListPopup' || parent?.role?.value === 'combobox'
}

/** 눌러서 달라지는 상태도 값으로 알려야 조작이 통했는지 확인할 수 있다 */
function valueOf(role: string, n: AxNode, prop: (n: AxNode, name: string) => unknown): string | undefined {
  const checked = prop(n, 'checked') ?? prop(n, 'pressed')
  if (checked !== undefined)
    return checked === 'true' || checked === true ? 'on' : checked === 'mixed' ? 'mixed' : 'off'
  if (n.value?.value !== undefined) return String(n.value.value)
  if (EDITABLE.test(role)) return ''
  if (prop(n, 'selected') === true) return 'selected'
  const expanded = prop(n, 'expanded')
  return expanded === undefined ? undefined : expanded ? 'expanded' : 'collapsed'
}

async function factsOf(cdp: CDPSession, frameId: string, nodes: AxNode[]): Promise<(Facts | undefined)[]> {
  if (nodes.length === 0) return []
  const contextId = await isolated(cdp, frameId)
  const objectGroup = WORLD
  const objects = await Promise.all(
    nodes.map((n) =>
      cdp
        .send('DOM.resolveNode', {
          backendNodeId: n.backendDOMNodeId ?? 0,
          executionContextId: contextId,
          objectGroup,
        })
        // 읽는 사이에 사라진 요소다
        .then(({ object }) => object.objectId)
        .catch(() => undefined),
    ),
  )
  const known = objects.flatMap((objectId, i) => (objectId ? [{ objectId, i }] : []))
  const facts: (Facts | undefined)[] = nodes.map(() => undefined)
  if (known.length === 0) return facts
  const { result } = await cdp.send('Runtime.callFunctionOn', {
    functionDeclaration: readFacts,
    executionContextId: contextId,
    arguments: known.map(({ objectId }) => ({ objectId })),
    returnByValue: true,
  })
  for (const [at, fact] of ((result.value ?? []) as Facts[]).entries()) {
    const i = known[at]?.i
    if (i !== undefined) facts[i] = fact
  }
  await cdp.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {})
  return facts
}

export const toRect = ([x, y, width, height]: [number, number, number, number], page: Rect, scale: number): Rect => ({
  x: page.x + x * scale,
  y: page.y + y * scale,
  width: width * scale,
  height: height * scale,
  unit: page.unit,
})
