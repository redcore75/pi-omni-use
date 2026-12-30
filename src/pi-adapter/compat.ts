/** 계약 시험을 통과한 Pi 버전. 올릴 때 tests/integration을 다시 실행한다. */
export const SUPPORTED_PI = '1.12.0'

export function unsupportedPiReason(version: string): string | undefined {
  if (version === SUPPORTED_PI) return undefined
  return `pi-omni-use는 Pi ${SUPPORTED_PI}에서만 검증했습니다. 현재 버전: ${version || '알 수 없음'}`
}
