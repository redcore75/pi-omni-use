import { accessHelp } from '../cli/doctor.ts'

/** 사용자가 고칠 수 있는 이유로 실행이 멈췄을 때 보여 줄 설명. 나머지는 undefined */
export function pauseNotice(reason: string | null, platform: NodeJS.Platform): string | undefined {
  if (reason === 'ACCESS_DENIED') return `앱을 읽거나 조작할 권한이 없습니다. ${accessHelp(platform)}`
  if (reason === 'SESSION_UNAVAILABLE') return '화면을 쓸 수 없습니다. 화면이 잠겼으면 풀고 /cu-doctor로 확인하세요.'
  if (reason === 'DRIVER_FAILED') return '드라이버가 답하지 않았습니다. /cu-doctor로 확인하세요.'
  return undefined
}
