/** 모델에 돌려주는 오류와 다음 행동. 원천: 인터페이스 명세 2장 */
export const NEXT = {
  INVALID_ARGS: 'Fix the arguments and call again.',
  ONE_ACTION_PER_TURN: 'Read the result of the previous action before requesting the next one.',
  STALE_OBSERVATION: 'Call cu_observe again and use its IDs.',
  AMBIGUOUS_TARGET: 'Check the candidates with cu_observe and choose a distinct element.',
  TARGET_NOT_READY: 'Wait with cu_wait or call cu_observe again.',
  OUT_OF_BOUNDS:
    'The spot is cut off at the edge of the window. Call cu_act with action "scroll", the same elementId and direction "down" (if it is at the bottom), then call cu_observe and try again.',
  OBSERVATION_INCOMPLETE: 'Observe again with a narrower query.',
  CAPTURE_FAILED: 'Observe with mode structure.',
  TEXT_MISMATCH: 'Check the current value. Do not type the whole text again.',
  NOT_SUPPORTED: 'Choose another way.',
  PHYSICAL_INPUT_REQUIRED: 'If there is no other way, tell the user and stop.',
  POLICY_DENIED: 'Choose another allowed way. Do not work around it.',
  APPROVAL_DENIED: 'The user refused. Do not repeat this action.',
  ALREADY_DONE:
    'This was already done before the pause, and it is on the screen. Count it as done and do the next part of the goal.',
  DELIVERY_UNKNOWN:
    'Look at the screen with cu_observe, tell the user what you saw, then stop. Other actions and cu_finish are also refused until the user confirms.',
  USER_TAKEOVER: 'The user is in control. Stop.',
  ACCESS_DENIED: 'The OS does not allow access to this app. Tell the user and stop.',
  SESSION_UNAVAILABLE: 'The screen is not available. Stop.',
  LEASE_LOST: 'Another run is using the input. Stop.',
  STORAGE_UNAVAILABLE: 'Records cannot be saved. Stop.',
  BUDGET_EXCEEDED: 'The limit is reached. Stop.',
  DRIVER_FAILED: 'The driver could not run. Stop.',
  BROWSER_DEBUG_REQUIRED: 'The test browser could not start, so web_debug is not possible. Tell the user.',
} as const

export type ErrorCode = keyof typeof NEXT

/** 조회 실패. 조작 경로에서는 던지지 않고 delivery로 돌려준다 */
export class CuError extends Error {
  readonly code: ErrorCode
  /** 기본 안내 대신 모델에 보낼 다음 행동 */
  readonly next: string
  constructor(code: ErrorCode, detail?: string, next: string = NEXT[code]) {
    super(detail ? `${code}: ${detail}` : code)
    this.code = code
    this.next = next
  }
}

export function isErrorCode(value: string | undefined): value is ErrorCode {
  return value !== undefined && Object.hasOwn(NEXT, value)
}
