import { accessHelp } from '../cli/doctor.ts'
import type { ContextTotals } from '../core/context/context-metrics.ts'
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
  if (reason === 'STORAGE_UNAVAILABLE')
    return '증거를 저장할 수 없습니다. 저장 위치가 연결됐는지, 디스크 여유가 충분한지 확인하세요.'
  if (reason === 'CAPTURE_FAILED') return '화면 캡처가 잇따라 실패했습니다. /cu-doctor로 확인하세요.'
  if (reason === 'USER_TAKEOVER') return '조작하는 동안 마우스가 움직여 제어권을 넘겼습니다.'
  if (reason === 'model_error') return '모델 서버가 답하지 않습니다. 서버가 켜져 있는지 확인하세요.'
  if (reason === 'model_timeout')
    return '모델의 답이 너무 오래 끝나지 않아 요청을 중단했습니다. 느린 모델이면 설정의 run.modelTimeoutSeconds를 늘리세요.'
  if (reason === 'BROWSER_DEBUG_REQUIRED')
    return '전용 브라우저를 쓸 수 없습니다. 상세 웹 테스트 결과로 보고하지 않습니다.'
  if (reason === 'browser_window')
    return '브라우저가 띄운 창을 처리하지 못했습니다. 전용 브라우저에서 그 창을 직접 닫거나 선택하세요.'
  if (reason === 'plan') return '테스트 플랜을 확인받지 못했습니다. 이어서 하면 플랜을 고쳐 다시 묻습니다.'
  if (reason === 'locked') return '화면이 잠겼습니다.'
  if (reason === 'slept') return 'PC가 절전에서 돌아왔습니다.'
  return undefined
}

/** 잠금이나 절전이 끝났을 때의 질문 */
export const backTitle = (reason: string | null): string =>
  `${reason === 'locked' ? '화면 잠금이 풀렸습니다.' : '절전에서 돌아왔습니다.'} 이어서 진행할까요?`

/** 정리하지 못한 것이 있을 때만 */
export function cleanupNotice({ kept, full }: { kept: string[]; full: boolean }): string | undefined {
  const lines = [
    ...(kept.length
      ? [`보존 기간이 지났지만 끝나지 않았거나 결과를 모르는 조작이 있어 지우지 않은 실행: ${kept.join(', ')}`]
      : []),
    ...(full ? ['증거가 전체 용량 한도를 넘었습니다. 멈춘 실행은 /cu-resume 뒤 /cu-stop으로 끝내면 정리됩니다.'] : []),
  ]
  return lines.join('\n') || undefined
}

const count = (n: number) => n.toLocaleString('en-US')

export const usageLine = (t: ContextTotals): string =>
  `모델 요청 ${t.requests}회, 입력 토큰 평균 ${count(Math.round(t.inputTokens / Math.max(1, t.requests)))} 최대 ${count(t.peakInputTokens)}, 정리 ${t.pruned}건(이미지 ${t.prunedImages}), Compact ${t.compactions}회`
