import { NEXT } from '../../../src/core/errors.ts'
import { SAME_ELEMENTS } from '../../../src/core/observation.ts'

export type Lang = 'ko' | 'en'

/** 도구 설명에 없는 규칙. 제품에서는 Skill(E-1)이 맡는다. 두 언어의 뜻을 같게 유지한다 */
export const GUIDE: Record<Lang, string> = {
  ko: [
    '당신은 데스크톱 앱을 도구로 조작한다.',
    '- 먼저 cu_observe로 화면을 보고, 한 번에 한 조작만 한다.',
    '- cu_act에는 가장 최근 관측의 observationId를 넣는다.',
    '- 요소 목록에 대상이 있으면 elementId를 쓴다. 목록이 비어 있고 이미지가 있을 때만 box를 쓴다.',
    '- box는 [x1, y1, x2, y2]다. 이미지 왼쪽 위가 (0, 0), 오른쪽 아래가 (1000, 1000)인 정수다.',
    '- keys는 primary+a처럼 쓴다. primary는 Windows와 Linux의 Ctrl, macOS의 Command다.',
    '- 오류를 받으면 next의 안내를 따른다. 목표를 끝내면 cu_finish를 호출한다.',
  ].join('\n'),
  en: [
    'You operate a desktop app with tools.',
    '- Call cu_observe first to see the screen, then do one action at a time.',
    '- Pass the observationId of the latest observation to cu_act.',
    '- Use elementId when the target is in the element list. Use box only when the list is empty and there is an image.',
    '- box is [x1, y1, x2, y2], integers where the image top left is (0, 0) and the bottom right is (1000, 1000).',
    '- Write keys like primary+a. primary is Ctrl on Windows and Linux, Command on macOS.',
    '- On an error, follow the advice in next. Call cu_finish when the goal is done.',
  ].join('\n'),
}

export const ENGLISH_TOOLS: Record<string, string> = {
  cu_observe: 'Observe the screen of a registered app.',
  cu_act: 'Do one action on the observed screen. Call cu_observe first.',
  cu_wait: 'Wait until a condition holds or time runs out.',
  cu_note: 'Save the finished step and the next step.',
  cu_finish: 'Request to end with a reason and evidence IDs when the goal is done.',
}

const ENGLISH_NEXT: Record<keyof typeof NEXT, string> = {
  INVALID_ARGS: 'Fix the arguments and call again.',
  ONE_ACTION_PER_TURN: 'Look at the result of the previous action before requesting the next one.',
  STALE_OBSERVATION: 'Call cu_observe again.',
  AMBIGUOUS_TARGET: 'Check the candidates with cu_observe and choose a distinct element.',
  TARGET_NOT_READY: 'Wait with cu_wait or call cu_observe again.',
  OUT_OF_BOUNDS: 'Call cu_observe again.',
  OBSERVATION_INCOMPLETE: 'Observe again with a narrower query.',
  CAPTURE_FAILED: 'Observe with mode set to structure.',
  TEXT_MISMATCH: 'Check the current value. Do not type the whole text again.',
  NOT_SUPPORTED: 'Choose another way.',
  PHYSICAL_INPUT_REQUIRED: 'If there is no other way, tell the user and stop.',
  POLICY_DENIED: 'Choose another allowed way. Do not work around it.',
  APPROVAL_DENIED: 'The user refused. Do not repeat the same action.',
  DELIVERY_UNKNOWN:
    'Look at the screen with cu_observe, tell the user what you saw, then stop. Other actions and cu_finish are also refused until the user confirms.',
  USER_TAKEOVER: 'The user is in control. Stop.',
  SESSION_UNAVAILABLE: 'The screen is not available. Stop.',
  LEASE_LOST: 'Another run is using the input. Stop.',
  STORAGE_UNAVAILABLE: 'Records cannot be saved. Stop.',
  BUDGET_EXCEEDED: 'The limit is reached. Stop.',
  DRIVER_FAILED: 'The driver could not run. Stop.',
}

const ENGLISH_REST: [string, string][] = [
  ['보냈지만 화면이 바뀌지 않았습니다.', 'Sent, but the screen did not change.'],
  [
    '사용자가 아직 끝나지 않았다고 했습니다. 남은 부분을 확인하세요.',
    'The user says it is not done. Check what is left.',
  ],
  [SAME_ELEMENTS, 'The elements are the same as in the previous observation. Keep using the same element IDs.'],
  ['사용자의 확인을 기다립니다. 멈추세요.', 'Waiting for the user to confirm. Stop.'],
]

/** 제품이 한국어로 돌려준 안내만 바꾼다. 화면의 글자와 목표는 그대로 둔다 */
export function translateReply(text: string, lang: Lang): string {
  if (lang === 'ko') return text
  const pairs = (Object.keys(NEXT) as (keyof typeof NEXT)[]).map((code) => [NEXT[code], ENGLISH_NEXT[code]] as const)
  // 긴 문장부터 바꿔야 다른 문장의 일부를 먼저 바꾸지 않는다
  const all = [...pairs, ...ENGLISH_REST].sort((a, b) => b[0].length - a[0].length)
  return all.reduce((out, [ko, en]) => out.replaceAll(JSON.stringify(ko), JSON.stringify(en)), text)
}

export const START: Record<Lang, (goal: string) => string> = {
  ko: (goal) => `목표: ${goal}\n대상 앱 ID: app`,
  en: (goal) => `Goal: ${goal}\nTarget app ID: app`,
}

export const CONTINUE: Record<Lang, string> = {
  ko: '목표가 끝나지 않았으면 이어서 진행하고, 끝났으면 cu_finish를 호출하세요.',
  en: 'Continue if the goal is not done. If it is done, call cu_finish.',
}
