/** 모델에 돌려주는 오류와 다음 행동. 원천: 인터페이스 명세 2장 */
export const NEXT = {
  INVALID_ARGS: '인수를 고쳐 다시 호출하세요.',
  ONE_ACTION_PER_TURN: '앞 조작의 결과를 본 뒤 다음 조작을 요청하세요.',
  STALE_OBSERVATION: 'cu_observe를 다시 호출하세요.',
  AMBIGUOUS_TARGET: 'cu_observe로 후보를 확인하고 구분되는 요소를 고르세요.',
  TARGET_NOT_READY: 'cu_wait로 기다리거나 cu_observe를 다시 호출하세요.',
  OUT_OF_BOUNDS: 'cu_observe를 다시 호출하세요.',
  OBSERVATION_INCOMPLETE: 'query로 범위를 좁혀 다시 관측하세요.',
  CAPTURE_FAILED: 'mode를 structure로 바꿔 관측하세요.',
  TEXT_MISMATCH: '현재 값을 확인하세요. 전체를 다시 입력하지 마세요.',
  NOT_SUPPORTED: '다른 방법을 고르세요.',
  PHYSICAL_INPUT_REQUIRED: '다른 방법이 없으면 사용자에게 알리고 멈추세요.',
  POLICY_DENIED: '허용된 다른 방법을 고르세요. 우회하지 마세요.',
  APPROVAL_DENIED: '사용자가 거부했습니다. 같은 조작을 반복하지 마세요.',
  DELIVERY_UNKNOWN:
    'cu_observe로 화면을 확인하고, 본 내용을 사용자에게 알린 뒤 멈추세요. 사용자가 확인하기 전에는 다른 조작과 cu_finish도 거부됩니다.',
  USER_TAKEOVER: '사용자가 조작 중입니다. 멈추세요.',
  SESSION_UNAVAILABLE: '화면을 사용할 수 없습니다. 멈추세요.',
  LEASE_LOST: '다른 실행이 입력을 사용 중입니다. 멈추세요.',
  STORAGE_UNAVAILABLE: '기록을 저장할 수 없습니다. 멈추세요.',
  BUDGET_EXCEEDED: '한도에 도달했습니다. 멈추세요.',
  DRIVER_FAILED: '드라이버를 실행하지 못했습니다. 멈추세요.',
} as const

export type ErrorCode = keyof typeof NEXT

/** 조회 실패. 조작 경로에서는 던지지 않고 delivery로 돌려준다 */
export class CuError extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code)
    this.code = code
  }
}

export function isErrorCode(value: string | undefined): value is ErrorCode {
  return value !== undefined && Object.hasOwn(NEXT, value)
}
