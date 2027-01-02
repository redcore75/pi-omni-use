import type { Run, RunHistory } from '../core/run.ts'

export const STATES: Record<Run['state'], string> = {
  RUNNING: '진행 중',
  VERIFYING: '완료 확인 중',
  COMPACTING: '진행 중',
  RETRY_WAIT: '모델 서버를 기다리는 중',
  WAIT_APPROVAL: '사용자의 답을 기다리는 중',
  PAUSED: '멈춤',
  COMPLETED: '완료',
  CANCELLED: '사용자가 끝냄',
  DEADLINE: '한도에 도달해 끝남',
  FAILED: '실패',
}
const RESULTS: Record<RunHistory['actions'][number]['status'], string> = {
  PREPARED: '보내지 않음',
  SENT: '결과 모름',
  EXECUTED: '결과 모름',
  VERIFIED: '화면에서 확인',
  FAILED: '화면에서 확인하지 못함',
  ERROR: '보내지 않음',
  UNKNOWN: '결과 모름',
}
const VERIFIERS: Record<string, string> = { user: '사용자 확인', model: '모델 확인', code: '코드 확인' }
const MAX_TEXT = 200

/**
 * 화면과 모델에서 온 글자를 보고서에 넣는 유일한 길이다.
 * 그대로 넣으면 표가 깨지거나 화면 속 문구가 링크와 외부 이미지로 바뀔 수 있다.
 */
export function plain(text: string, max = MAX_TEXT): string {
  const line = text.replace(/[\s\p{Cc}]+/gu, ' ').trim()
  const short = line.length > max ? `${line.slice(0, max)}…` : line
  return short.replace(/[\\`*_{}[\]<>()#+!|~&:]/g, (c) => `&#${c.codePointAt(0)};`)
}

const pad = (n: number) => String(n).padStart(2, '0')
export function localTime(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function targetOf({ target, input }: RunHistory['actions'][number]): string {
  const elements = Array.isArray(target.elements) ? (target.elements as { role?: string; name?: string }[]) : []
  const names = elements.map((e) => `${e.role ?? ''} "${e.name ?? ''}"`.trim()).join(' -> ')
  const length = /^length=(\d+)$/.exec(input ?? '')?.[1]
  return [names, typeof target.keys === 'string' ? target.keys : '', length ? `${length}글자` : '']
    .filter(Boolean)
    .join(', ')
}

/** 입력한 글자와 캡처 내용은 넣지 않는다. 내보낸 캡처는 파일 이름으로 가리킨다 */
export function buildReport(
  run: Run,
  history: RunHistory,
  doneSteps: readonly string[],
  exported: readonly string[] = [],
): string {
  const verified = history.verifiedBy ? ` (${VERIFIERS[history.verifiedBy] ?? history.verifiedBy})` : ''
  const reason = run.stateReason ? `, 이유 ${plain(run.stateReason)}` : ''
  const section = (title: string, lines: string[], empty: string) => [
    `## ${title}`,
    '',
    ...(lines.length ? lines : [empty]),
    '',
  ]
  return [
    '# Computer Use 실행 보고서',
    '',
    `- 목표: ${plain(run.goal)}`,
    `- 결과: ${STATES[run.state]}${verified}${reason}`,
    `- 앱: ${plain(run.targetId)}`,
    `- 시작: ${localTime(history.createdAt)}`,
    `- 끝: ${history.endedAt === null ? '끝나지 않음' : localTime(history.endedAt)}`,
    `- 조작: ${run.actionCount}/${run.maxActions}`,
    `- 실제 마우스와 키보드: ${run.physicalInput ? '허용' : '허용하지 않음'}`,
    `- 실행 ID: ${run.runId}`,
    '',
    ...section(
      '끝낸 단계',
      doneSteps.map((step, i) => `${i + 1}. ${plain(step)}`),
      '모델이 적은 단계가 없다.',
    ),
    ...section(
      '조작',
      history.actions.length
        ? [
            '| 시각 | 조작 | 대상 | 결과 | 오류 |',
            '|---|---|---|---|---|',
            ...history.actions.map(
              (a) =>
                `| ${localTime(a.at)} | ${plain(a.kind)} | ${plain(targetOf(a))} | ${RESULTS[a.status]} | ${a.errorCode ?? ''} |`,
            ),
          ]
        : [],
      '보낸 조작이 없다.',
    ),
    ...section(
      '도구 오류',
      history.errors.map((e) => `- ${plain(e.code)}: ${e.count}회`),
      '없음.',
    ),
    ...section(
      '증거',
      history.evidence.length
        ? [
            '캡처와 화면 글자는 이 보고서에 넣지 않았다. 보존 기간이 지나거나 용량이 차면 지워질 수 있다.',
            '',
            '| 시각 | 종류 | 증거 ID |',
            '|---|---|---|',
            ...history.evidence.map(
              (e) => `| ${localTime(e.at)} | ${e.kind === 'image' ? '캡처' : '화면 구조'} | ${e.artifactId} |`,
            ),
          ]
        : [],
      '남은 증거가 없다.',
    ),
    ...(exported.length
      ? section(
          '함께 내보낸 캡처',
          exported.map((name) => `- [${name}](${name})`),
          '',
        )
      : []),
  ].join('\n')
}
