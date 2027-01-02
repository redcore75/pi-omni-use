import { KEYS } from '../core/policy.ts'
import { ActParams } from '../schemas/tools.ts'

type Args = Record<string, unknown>

const ACTIONS: readonly string[] = ActParams.properties.action.enum
/** 요소 하나만 지정하는 조작. 드래그는 어느 쪽인지 알 수 없어 뺀다 */
const ONE_ELEMENT = new Set(['click', 'double_click', 'right_click', 'type', 'key', 'scroll'])
const ELEMENT_ID = /^e\d+$/
/** 혼자 누르는 키의 이름. 보조 키는 들어 있지 않다 */
const KEY_NAMES = new Set([...KEYS].map((keys) => keys.split('+').at(-1)!))
const SEVERITY: Record<string, string> = {
  ...{ BLOCKER: 'HIGH', CRITICAL: 'HIGH', MAJOR: 'HIGH', SEVERE: 'HIGH' },
  ...{ MINOR: 'LOW', TRIVIAL: 'LOW' },
}

const isObject = (value: unknown): value is Args => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * 모델이 인수의 이름이나 자리를 틀렸지만 뜻이 하나뿐일 때만 바로잡는다. 값은 만들거나 추측하지 않는다.
 * 바로잡은 호출도 관측 확인, 정책, 승인을 똑같이 거친다.
 */
export function repairAct(raw: unknown): unknown {
  if (!isObject(raw)) return raw
  const args = lift(raw)
  if (typeof args.action !== 'string' || !ACTIONS.includes(args.action)) {
    throw new Error(
      `action must be plain text, one of: ${ACTIONS.join(', ')}. Put the other arguments next to it, not inside it. ` +
        'Example: {"action": "type", "observationId": "obs-1", "elementId": "e2", "text": "hello"}',
    )
  }
  const strays = Object.keys(args).filter((name) => !(name in ActParams.properties))
  const named = strays.filter((name) => typeof args[name] === 'string' && ELEMENT_ID.test(args[name]))
  const missing = args.elementId === undefined && args.box === undefined && ONE_ELEMENT.has(args.action)
  if (missing && named.length === 1) args.elementId = args[named[0]!]
  if (args.action === 'key' && typeof args.keys === 'string') {
    args.keys = /^ +$/.test(args.keys) ? 'space' : args.keys.trim().replace(/\s*\+\s*/g, '+')
    if (isSeveral(args.keys as string))
      throw new Error(
        'keys takes one key or one shortcut, such as backspace or primary+a. Press one now, then call cu_act again for the next.',
      )
  }
  return args
}

/** `{"action": {"type": "type", "elementId": "e2"}}`처럼 통째로 넣은 것을 꺼낸다. 바깥과 값이 다르면 그대로 둔다 */
function lift(raw: Args): Args {
  const inner = raw.action
  if (!isObject(inner)) return { ...raw }
  const from = typeof inner.action === 'string' ? 'action' : 'type'
  const { [from]: action, ...rest } = inner
  if (typeof action !== 'string' || !ACTIONS.includes(action)) return { ...raw }
  const clash = Object.keys(rest).some((name) => name in raw && raw[name] !== rest[name])
  return clash ? { ...raw } : { ...raw, ...rest, action }
}

/** 이름 있는 키가 둘 이상이면 여러 번 누르려는 것이다. 모르는 키는 정책이 판단하게 넘긴다 */
function isSeveral(keys: string): boolean {
  const names = keys.toLowerCase().split(/[^a-z]+/)
  return names.filter((name) => KEY_NAMES.has(name)).length > 1
}

/** 우선순위는 1~3이다. 더 큰 수는 가장 나중이라는 뜻이다 */
export function repairPlan(raw: unknown): unknown {
  if (!isObject(raw) || typeof raw.priority !== 'number' || raw.priority <= 3) return raw
  return { ...raw, priority: 3 }
}

/** 심각도를 다른 말로 적은 것 때문에 판정을 잃지 않는다. 모르는 말은 빼서 기본값을 쓴다 */
export function repairVerdict(raw: unknown): unknown {
  if (!isObject(raw) || typeof raw.severity !== 'string') return raw
  const { severity, ...rest } = raw
  const said = raw.severity.trim().toUpperCase()
  const known = ['HIGH', 'MEDIUM', 'LOW'].includes(said) ? said : SEVERITY[said]
  return known ? { ...rest, severity: known } : rest
}
