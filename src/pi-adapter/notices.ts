import { accessHelp } from '../cli/doctor.ts'
import type { Run } from '../core/run.ts'

/** 입력 lease가 살아 있는 실행. Pi가 강제로 끝난 직후에는 다른 Pi가 실행 중인지 구분할 수 없다 */
export const heldNotice = (run: Run): string =>
  `다른 Pi가 진행 중이거나 방금 끊긴 실행이 있습니다: ${run.goal}\n끊긴 실행이면 30초 뒤에 이어서 할 수 있습니다.`

/** 한도에 도달해 끝났을 때 보여 줄 부분 결과 */
export function deadlineNotice(run: Run, doneSteps: readonly string[]): string {
  const limit = run.stateReason === 'budget' ? '조작 수 한도' : '시간 한도'
  return [
    `${limit}에 도달해 실행을 끝냈습니다. 작업이 덜 끝났을 수 있습니다.`,
    `목표: ${run.goal}`,
    `조작 ${run.actionCount}/${run.maxActions}, 끝낸 단계: ${doneSteps.join(', ') || '기록 없음'}`,
  ].join('\n')
}

/** 사용자가 고칠 수 있는 이유로 실행이 멈췄을 때 보여 줄 설명. 나머지는 undefined */
export function pauseNotice(reason: string | null, platform: NodeJS.Platform): string | undefined {
  if (reason === 'ACCESS_DENIED') return `앱을 읽거나 조작할 권한이 없습니다. ${accessHelp(platform)}`
  if (reason === 'SESSION_UNAVAILABLE') return '화면을 쓸 수 없습니다. 화면이 잠겼으면 풀고 /cu-doctor로 확인하세요.'
  if (reason === 'DRIVER_FAILED') return '드라이버가 답하지 않았습니다. /cu-doctor로 확인하세요.'
  return undefined
}
