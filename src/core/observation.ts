import { type Element, needsFull, prioritize, same } from './context/delta-snapshot.ts'
import type { ImageTransform } from './coordinates.ts'
import { CuError } from './errors.ts'
import type { Tree, TreeNode, WindowInfo } from './ports.ts'

export interface Limits {
  maxElements: number
  maxBytes: number
  maxDeltaBytes: number
  maxDeltas: number
}

export interface Observation {
  id: string
  targetId: string
  window: WindowInfo
  revision: number
  complete: boolean
  nodes: Map<string, TreeNode>
  elements: Element[]
  /** 이름 있는 행 안에 든 요소의 ID */
  cells: ReadonlySet<string>
  texts: string[]
  /** 화면이 같은지 비교하는 값 */
  signature: string
  /** 이 관측까지 화면이 줄곧 똑같았던 앞 관측의 ID */
  sameAs: ReadonlySet<string>
  transform?: ImageTransform
}

const MAX_LABEL = 80
const MAX_TEXTS = 15
/** 요소를 밀어내지 않도록 글자에 쓰는 몫 */
const TEXT_SHARE = 0.15
/** 빈 변경분만 보내면 모델이 요소가 없는 화면으로 읽는다 */
export const SAME_ELEMENTS = 'Elements are the same as in the previous observation. Keep using their IDs.'
const clip = (text: string) => (text.length > MAX_LABEL ? `${text.slice(0, MAX_LABEL - 1)}…` : text)

/** 바뀔 수 있는 값, 좌표, 순번은 신원에 쓰지 않는다 */
const identity = (node: TreeNode) => JSON.stringify([node.role, node.nativeId ?? '', node.name])

const wholeScreen = (window: WindowInfo, tree: Tree) =>
  JSON.stringify([
    [window.id, window.pid, window.title, window.bounds],
    tree.nodes
      .filter((n) => n.visible)
      .map((n) => [n.role, n.nativeId, n.name, n.enabled, n.secure ? undefined : n.value, n.bounds]),
    tree.texts,
  ])

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length

/** 한 대상의 관측을 이어서 관리한다. 같은 요소는 관측이 바뀌어도 같은 ID를 유지해야 변경분을 만들 수 있다. */
export class ObservationTracker {
  #latest: Observation | undefined
  /** 마지막 화면 전체. 끝까지 읽지 못했으면 같다고 볼 수 없어 비운다 */
  #screen: string | undefined
  /** 모델이 ID를 알고 있는 요소 */
  #told = new Set<string>()
  /** 직전에 보낸 화면의 모든 요소. 보내지 못한 요소의 변화도 알아내는 데 쓴다 */
  #last: Map<string, Element> | undefined
  #lastTexts: string[] = []
  #ids = new Map<string, string>()
  #nextId = 1
  #revision = 0
  #baseVisible = false
  #deltas = 0
  #scale = 1
  readonly #targetId: string
  readonly #limits: Limits
  readonly #newId: () => string

  constructor(targetId: string, limits: Limits, newId: () => string) {
    this.#targetId = targetId
    this.#limits = limits
    this.#newId = newId
  }

  get latest(): Observation | undefined {
    return this.#latest
  }

  /** 컨텍스트에서 이전 관측이 정리되었거나 Compact로 사라졌을 때 부른다 */
  forgetBase(): void {
    this.#baseVisible = false
  }

  /** 컨텍스트가 부족하면 다음 관측부터 절반만 보낸다 */
  setTight(tight: boolean): void {
    this.#scale = tight ? 0.5 : 1
  }

  record(window: WindowInfo, tree: Tree, transform?: ImageTransform): Observation {
    if (tree.windowId !== window.id) throw new CuError('STALE_OBSERVATION')
    const seen = new Map<string, number>()
    const nodes = new Map<string, TreeNode>()
    const elements: Element[] = []
    const cells = new Set<string>()
    for (const node of tree.nodes) {
      if (!node.visible) continue
      const base = identity(node)
      const ordinal = seen.get(base) ?? 0
      seen.set(base, ordinal + 1)
      const id = this.#elementId(`${window.id}|${ordinal}|${base}`)
      nodes.set(id, node)
      if (node.inRow) cells.add(id)
      elements.push({
        id,
        role: node.role,
        label: clip(node.name),
        enabled: node.enabled,
        ...(node.value !== undefined && !node.secure ? { value: clip(node.value) } : {}),
      })
    }
    const texts = (tree.texts ?? []).map(clip)
    // signature는 길면 자른 이름과 값으로 만들어 뒤쪽이 바뀐 것을 놓친다
    const screen = tree.complete ? wholeScreen(window, tree) : undefined
    const previous = this.#latest
    const sameAs = previous && screen !== undefined && screen === this.#screen ? [...previous.sameAs, previous.id] : []
    this.#screen = screen
    this.#latest = {
      id: this.#newId(),
      targetId: this.#targetId,
      window,
      revision: ++this.#revision,
      complete: tree.complete,
      nodes,
      elements,
      cells,
      texts,
      signature: JSON.stringify([window.id, window.title, elements, texts]),
      sameAs: new Set(sameAs),
      ...(transform ? { transform } : {}),
    }
    return this.#latest
  }

  /** 입력을 보낸 뒤에는 화면이 같아 보여도 앞 관측의 ID를 받지 않는다 */
  forgetSame(): void {
    if (this.#latest) this.#latest = { ...this.#latest, sameAs: new Set() }
  }

  /** 모델에 보낼 결과. 제한을 넘으면 중요한 것부터 담고 truncated를 표시한다. */
  render(observation: Observation, query?: string): Record<string, unknown> {
    const head = {
      observationId: observation.id,
      targetId: observation.targetId,
      revision: observation.revision,
      window: { id: observation.window.id, title: clip(observation.window.title) },
      complete: observation.complete,
    }
    if (query) {
      const needle = query.toLocaleLowerCase()
      const found = observation.elements.filter((e) =>
        `${e.role} ${e.label} ${e.value ?? ''}`.toLocaleLowerCase().includes(needle),
      )
      const texts = this.#fitTexts(observation.texts.filter((t) => t.toLocaleLowerCase().includes(needle)))
      const { items, truncated } = this.#fit({ ...head, ...texts }, 'elements', found, this.#limits.maxBytes)
      // 일부만 보여 주므로 다음 변경분의 기준으로 쓰지 않는다
      this.#baseVisible = false
      return { ...head, query, elements: items, ...texts, truncated }
    }

    const { elements } = observation
    const last = this.#last
    const fresh = new Set(last ? elements.filter((e) => !same(last.get(e.id), e)).map((e) => e.id) : [])
    const oldTexts = this.#lastTexts
    this.#last = new Map(elements.map((e) => [e.id, e]))
    this.#lastTexts = observation.texts
    const canDelta = !needsFull({
      baseVisible: this.#baseVisible,
      deltasSinceFull: this.#deltas,
      maxDeltas: this.#limits.maxDeltas,
    })
    this.#baseVisible = true
    if (canDelta) {
      const delta = this.#delta(head, observation, fresh, { elements: last, texts: oldTexts })
      if (delta) return delta
    }

    const texts = this.#fitTexts(observation.texts)
    const chosen = this.#fit(
      { ...head, ...texts },
      'elements',
      prioritize(elements, fresh, observation.cells),
      this.#limits.maxBytes,
    )
    this.#told = new Set(chosen.items.map((e) => e.id))
    this.#deltas = 0
    // 화면에 있는 순서가 뜻을 가지므로 고른 뒤에는 원래 순서로 보낸다
    const items = elements.filter((e) => this.#told.has(e.id))
    return { ...head, elements: items, ...texts, truncated: chosen.truncated }
  }

  /** 모델에 알려 준 요소를 기준으로 달라진 것만 만든다. 제한을 넘으면 없다 */
  #delta(
    head: object,
    { elements, cells, texts }: Observation,
    fresh: ReadonlySet<string>,
    old: { elements: ReadonlyMap<string, Element> | undefined; texts: string[] },
  ): Record<string, unknown> | undefined {
    const now = new Set(elements.map((e) => e.id))
    const removed = [...this.#told].filter((id) => !now.has(id))
    const unknown = elements.filter((e) => !this.#told.has(e.id))
    // 목록이 걸러지면 남은 항목은 새것이 아니어도 모델은 처음 본다. 없어진 만큼 같은 역할로 채운다
    const gone = new Map<string, number>()
    for (const id of removed) {
      const role = old.elements?.get(id)?.role ?? ''
      gone.set(role, (gone.get(role) ?? 0) + 1)
    }
    const wanted = new Set(fresh)
    for (const { id, role } of unknown) {
      const left = gone.get(role) ?? 0
      if (left === 0 || wanted.has(id)) continue
      wanted.add(id)
      gone.set(role, left - 1)
    }
    const max = this.#limits.maxElements * this.#scale
    const room = max - (this.#told.size - removed.length)
    const count = Math.min(max, Math.max(room, unknown.filter((e) => wanted.has(e.id)).length))
    const added = new Set(
      prioritize(unknown, wanted, cells)
        .slice(0, count)
        .map((e) => e.id),
    )
    const changes = elements.filter((e) => added.has(e.id) || (this.#told.has(e.id) && fresh.has(e.id)))
    const newTexts = this.#fitTexts(texts.filter((t) => !old.texts.includes(t)))
    const goneTexts = this.#fitTexts(old.texts.filter((t) => !texts.includes(t))).texts
    const unchanged = changes.length + removed.length === 0 && !newTexts.texts && !goneTexts
    const delta = {
      ...head,
      changes,
      removed,
      ...newTexts,
      ...(goneTexts ? { removedTexts: goneTexts } : {}),
      ...(unchanged ? { note: SAME_ELEMENTS } : {}),
      truncated: unknown.length > added.size,
    }
    if (bytes(delta) > this.#limits.maxDeltaBytes) return undefined
    for (const id of removed) this.#told.delete(id)
    for (const id of added) this.#told.add(id)
    this.#deltas++
    return delta
  }

  #fitTexts(all: string[]): { texts?: string[] } {
    const texts: string[] = []
    let used = 0
    for (const text of all.slice(0, MAX_TEXTS)) {
      used += bytes(text) + 1
      if (used > this.#limits.maxBytes * TEXT_SHARE * this.#scale) break
      texts.push(text)
    }
    return texts.length > 0 ? { texts } : {}
  }

  #fit(head: object, key: string, all: Element[], maxBytes: number): { items: Element[]; truncated: boolean } {
    const items: Element[] = []
    let used = bytes({ ...head, [key]: [], truncated: false })
    for (const element of all) {
      used += bytes(element) + 1
      const full = items.length >= this.#limits.maxElements * this.#scale || used > maxBytes * this.#scale
      if (full) return { items, truncated: true }
      items.push(element)
    }
    return { items, truncated: false }
  }

  #elementId(key: string): string {
    const known = this.#ids.get(key)
    if (known) return known
    const id = `e${this.#nextId++}`
    this.#ids.set(key, id)
    return id
  }
}

/**
 * 새 트리에서 같은 요소를 다시 찾는다. 하나로 정해지지 않으면 조작하지 않는다.
 * 목록의 행은 이름이 없고 글자가 값에만 있을 수 있다(G21). `byValue`이면 여럿일 때 관측한 값으로 좁힌다.
 * `byPlace`이면 그래도 여럿일 때 자리가 같은 것을 고른다. 다른 것을 골라도 해가 없는 조작에만 쓴다.
 */
export function refind(node: TreeNode, tree: Tree, { byValue = false, byPlace = false } = {}): TreeNode {
  const alike = tree.nodes.filter((n) => identity(n) === identity(node))
  const narrow = byValue && alike.length > 1 && !node.secure && node.value?.trim()
  const valued = narrow ? alike.filter((n) => !n.secure && n.value === node.value) : alike
  const place = byPlace && valued.length > 1 && node.bounds && JSON.stringify(node.bounds)
  const found = place ? valued.filter((n) => JSON.stringify(n.bounds) === place) : valued
  if (alike.length > 1 && found.length !== 1) throw new CuError('AMBIGUOUS_TARGET')
  const only = found[0]
  if (!only) throw new CuError(tree.complete ? 'STALE_OBSERVATION' : 'OBSERVATION_INCOMPLETE')
  if (!only.visible || !only.enabled) throw new CuError('TARGET_NOT_READY')
  return only
}
