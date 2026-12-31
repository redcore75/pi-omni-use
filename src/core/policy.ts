import type { ActArgs } from '../schemas/tools.ts'
import type { TreeNode } from './ports.ts'

export type Verdict = { kind: 'allow' } | { kind: 'deny' } | { kind: 'approve'; effect: string }

/** 화면이나 문서 내용을 앱 밖으로 내보내거나 다른 앱에 닿지 않는 키만 허용한다 */
export const KEYS = new Set([
  ...['enter', 'tab', 'shift+tab', 'escape', 'space', 'backspace', 'delete', 'home', 'end', 'pageup', 'pagedown'],
  ...['up', 'down', 'left', 'right', 'shift+up', 'shift+down', 'shift+left', 'shift+right'],
  ...['primary+a', 'primary+s', 'primary+z', 'primary+shift+z', 'primary+y', 'primary+f', 'primary+n', 'primary+o'],
])
const CLIPBOARD_KEYS = new Set(['primary+c', 'primary+x', 'primary+v'])

/** 버튼의 의미를 항상 알 수는 없다. 이름으로 드러난 경우만 잡고, 이름이 없으면 불확실로 본다 */
const RISKY =
  /결제|구매|주문|송금|이체|전송|보내기|제출|삭제|제거|지우기|초기화|권한|허용|동의|pay|buy|purchase|order|checkout|transfer|send|submit|delete|remove|erase|reset|allow|grant|agree/i

export interface PolicyInput {
  args: ActArgs
  /** 요소로 지정한 대상. 좌표로 지정했으면 없다 */
  nodes: TreeNode[]
  /** 터미널처럼 입력마다 승인받을 대상 */
  sensitiveTarget: boolean
  allowClipboard: boolean
}

export function decide({ args, nodes, sensitiveTarget, allowClipboard }: PolicyInput): Verdict {
  if (nodes.some((node) => node.secure)) return { kind: 'deny' }
  if (args.action === 'key') {
    const keys = args.keys?.toLowerCase() ?? ''
    if (!KEYS.has(keys) && !(allowClipboard && CLIPBOARD_KEYS.has(keys))) return { kind: 'deny' }
    if (keys === 'enter' || keys === 'delete') return { kind: 'approve', effect: '제출이나 삭제가 실행될 수 있음' }
  }
  // 실제 키보드로 입력하면 줄바꿈이 Enter가 되어 메시지가 전송될 수 있다
  if (args.action === 'type' && /[\r\n\t]/.test(args.text ?? '')) {
    return { kind: 'approve', effect: '줄바꿈이나 탭이 제출로 처리될 수 있음' }
  }
  if (sensitiveTarget) return { kind: 'approve', effect: '시스템에 영향을 줄 수 있는 앱에 입력' }
  if (args.box || args.toBox) return { kind: 'approve', effect: '이름을 알 수 없는 위치를 조작' }
  const presses = args.action === 'click' || args.action === 'double_click' || args.action === 'drag'
  if (presses && nodes.some((node) => !node.name.trim())) {
    return { kind: 'approve', effect: '이름이 없는 요소를 조작' }
  }
  if (presses && nodes.some((node) => RISKY.test(node.name))) {
    return { kind: 'approve', effect: '되돌리기 어려운 작업일 수 있음' }
  }
  return { kind: 'allow' }
}
