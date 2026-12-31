import { diff, type Element, needsFull } from './context/delta-snapshot.ts'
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
  texts: string[]
  /** 화면이 같은지 비교하는 값 */
  signature: string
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

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length

/** 한 대상의 관측을 이어서 관리한다. 같은 요소는 관측이 바뀌어도 같은 ID를 유지해야 변경분을 만들 수 있다. */
export class ObservationTracker {
  #latest: Observation | undefined
  #shown: Element[] = []
  #shownTexts: string[] = []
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
    for (const node of tree.nodes) {
      if (!node.visible) continue
      const base = identity(node)
      const ordinal = seen.get(base) ?? 0
      seen.set(base, ordinal + 1)
      const id = this.#elementId(`${window.id}|${ordinal}|${base}`)
      nodes.set(id, node)
      elements.push({
        id,
        role: node.role,
        label: clip(node.name),
        enabled: node.enabled,
        ...(node.value !== undefined && !node.secure ? { value: clip(node.value) } : {}),
      })
    }
    const texts = (tree.texts ?? []).map(clip)
    this.#latest = {
      id: this.#newId(),
      targetId: this.#targetId,
      window,
      revision: ++this.#revision,
      complete: tree.complete,
      nodes,
      elements,
      texts,
      signature: JSON.stringify([window.id, window.title, elements, texts]),
      ...(transform ? { transform } : {}),
    }
    return this.#latest
  }

  /** 모델에 보낼 결과. 제한을 넘으면 앞에서부터 담고 truncated를 표시한다. */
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

    const texts = this.#fitTexts(observation.texts)
    const full = this.#fit({ ...head, ...texts }, 'elements', observation.elements, this.#limits.maxBytes)
    const wasVisible = this.#baseVisible
    const before = this.#shown
    const oldTexts = new Set(this.#shownTexts)
    this.#shown = full.items
    this.#shownTexts = observation.texts
    this.#baseVisible = true
    if (!needsFull({ baseVisible: wasVisible, deltasSinceFull: this.#deltas, maxDeltas: this.#limits.maxDeltas })) {
      const changed = diff(before, full.items)
      const now = new Set(observation.texts)
      const added = this.#fitTexts(observation.texts.filter((t) => !oldTexts.has(t)))
      const gone = this.#fitTexts([...oldTexts].filter((t) => !now.has(t))).texts
      const same = changed.changes.length + changed.removed.length === 0 && !added.texts && !gone
      const delta = {
        ...head,
        ...changed,
        ...added,
        ...(gone ? { removedTexts: gone } : {}),
        ...(same ? { note: SAME_ELEMENTS } : {}),
        truncated: full.truncated,
      }
      if (bytes(delta) <= this.#limits.maxDeltaBytes) {
        this.#deltas++
        return delta
      }
    }
    this.#deltas = 0
    return { ...head, elements: full.items, ...texts, truncated: full.truncated }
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

/** 새 트리에서 같은 요소를 다시 찾는다. 하나로 정해지지 않으면 조작하지 않는다. */
export function refind(node: TreeNode, tree: Tree): TreeNode {
  const found = tree.nodes.filter((n) => identity(n) === identity(node))
  if (found.length > 1) throw new CuError('AMBIGUOUS_TARGET')
  const only = found[0]
  if (!only) throw new CuError(tree.complete ? 'STALE_OBSERVATION' : 'OBSERVATION_INCOMPLETE')
  if (!only.visible || !only.enabled) throw new CuError('TARGET_NOT_READY')
  return only
}
