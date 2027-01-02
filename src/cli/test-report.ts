import type { WebError } from '../core/ports.ts'
import type { Run, RunHistory } from '../core/run.ts'
import type { Defect, DocSource, TestCase, TestRun, Verdict } from '../core/test-run.ts'
import { localTime, plain, STATES } from './report.ts'

export interface TestData {
  test: TestRun
  cases: TestCase[]
  defects: Defect[]
  docs: DocSource[]
  /** 플랜을 쓴 뒤에 바뀐 문서 */
  changedDocs: string[]
  webErrors: (WebError & { caseId: string | null })[]
  webGaps: { from: number; to: number }[]
  environment: Record<string, string>
  unrestored: string[]
}

export interface PlanGaps {
  casesWithoutSource: number[]
  sectionsWithoutCase: string[]
  unreadFiles: string[]
}

const KINDS = { web: '웹', desktop: '일반 앱', system: '시스템 앱' }
const VERIFIED = { code: '코드', model: '모델', user: '사용자' }
const SEVERITY = { HIGH: '높음', MEDIUM: '보통', LOW: '낮음' }
const ERRORS: Record<WebError['kind'], string> = {
  javascript: 'JavaScript',
  http: 'HTTP',
  network: '네트워크',
  cors: 'CORS',
  blocked: '브라우저가 막음',
  cancelled: '취소됨',
}
const LONG = 1_000
const ORDER: Verdict[] = ['PASS', 'FAIL', 'BLOCKED', 'REVIEW', 'SKIP']

const list = (items: readonly string[], empty = '없음.') => (items.length ? items.map((i) => `- ${i}`) : [empty])
const long = (text: string) => plain(text, LONG) || '적지 않음'
const section = (title: string, lines: readonly string[]) => [`## ${title}`, '', ...lines, '']

/** 코드가 DB에서 센다. 모델이 적은 숫자는 쓰지 않는다 */
export function countVerdicts(cases: readonly TestCase[]): { text: string; counts: Map<Verdict | 'TODO', number> } {
  const counts = new Map<Verdict | 'TODO', number>()
  for (const c of cases) counts.set(c.verdict ?? 'TODO', (counts.get(c.verdict ?? 'TODO') ?? 0) + 1)
  const text = [...ORDER, 'TODO' as const]
    .filter((v) => counts.has(v))
    .map((v) => `${v === 'TODO' ? '실행하지 않음' : v} ${counts.get(v)}`)
    .join(', ')
  return { text: `전체 ${cases.length}: ${text || '없음'}`, counts }
}

const caseLines = (c: TestCase) => [
  `### ${c.seq}. ${plain(c.title)}`,
  '',
  `- 유형: ${KINDS[c.kind]}, 대상 ${plain(c.targetId)}, 우선순위 ${c.priority}`,
  ...(c.dependsOn ? [`- 선행 케이스: ${c.dependsOn}`] : []),
  `- 절차: ${long(c.steps)}`,
  `- 기대 결과: ${long(c.expected)}`,
  `- 확인 방법: ${c.taskId ? '코드가 등록 작업의 결과를 확인' : c.checkText ? `코드가 창에서 ${plain(JSON.stringify(c.checkText))}을(를) 찾음` : '모델이 화면을 보고 판단'}`,
  `- 근거: ${c.sourceRef ? plain(c.sourceRef) : c.role === 'case' ? '문서 근거 없음(추정)' : '등록한 작업'}`,
]

const planLines = ({ plan }: TestRun) => [
  `- 범위: ${long(plan.scope)}`,
  `- 제외: ${long(plan.outOfScope)}`,
  `- 위험: ${long(plan.risks)}`,
  `- 질문과 가정: ${long(plan.questions)}`,
]

/** 사용자가 확인할 플랜 */
export function buildPlan(
  run: Run,
  test: TestRun,
  cases: readonly TestCase[],
  gaps: PlanGaps,
  notes: string[],
): string {
  return [
    '# 테스트 플랜',
    '',
    `- 요청: ${plain(run.goal, LONG)}`,
    ...planLines(test),
    `- 종료 조건: 모든 케이스를 판정하거나 ${localTime(run.deadlineAt)} 또는 조작 ${run.maxActions}회에 도달`,
    '',
    ...section(
      '확인할 것',
      list([
        ...notes,
        ...(gaps.casesWithoutSource.length ? [`문서 근거가 없는 케이스: ${gaps.casesWithoutSource.join(', ')}`] : []),
        ...gaps.sectionsWithoutCase.map((s) => `케이스가 없는 문서 항목: ${plain(s)}`),
        ...gaps.unreadFiles.map((f) => `읽지 못했거나 읽지 않은 파일: ${plain(f)}`),
      ]),
    ),
    '## 케이스',
    '',
    ...cases.flatMap((c) => [...caseLines(c), '']),
  ].join('\n')
}

/** 끝나지 않은 실행도 그때까지의 결과로 만든다 */
export function buildTestReport(
  run: Run,
  history: RunHistory,
  data: TestData,
  exported: readonly string[] = [],
): string {
  const { test, cases, defects, docs } = data
  const { text, counts } = countVerdicts(cases)
  const complete = run.state === 'COMPLETED' && !counts.has('TODO')
  const byCase = new Map(cases.map((c) => [c.caseId, c]))
  const errors = (caseId: string | null) =>
    data.webErrors
      .filter((e) => e.caseId === caseId)
      .map((e) => `${ERRORS[e.kind]}: ${plain(e.message)}${e.url ? ` ${plain(e.url)}` : ''} (${e.count}회)`)
  const reason = run.stateReason ? `, 이유 ${plain(run.stateReason)}` : ''
  return [
    '# 테스트 보고서',
    '',
    ...(complete ? [] : ['**미완료.** 아래는 지금까지의 결과다.', '']),
    `- 결과: ${text}`,
    `- 요청: ${plain(run.goal, LONG)}`,
    `- 실행 상태: ${STATES[run.state]}${reason}`,
    `- 시작: ${localTime(history.createdAt)}`,
    `- 끝: ${history.endedAt === null ? '끝나지 않음' : localTime(history.endedAt)}`,
    `- 대상: ${plain([...new Set(cases.map((c) => c.targetId))].join(', ') || run.targetId)}`,
    ...Object.entries(data.environment).map(([name, value]) => `- ${plain(name)}: ${plain(value)}`),
    `- 실행 ID: ${run.runId}${test.retryOf ? `, 다시 실행한 테스트 ${test.retryOf}` : ''}`,
    '',
    '판정의 "코드"는 프로그램이 화면의 글자나 작업 결과로 확인한 것이고, "모델"은 모델이 화면을 보고 판단한 것이다.',
    '',
    ...section('플랜', planLines(test)),
    ...section(
      '케이스별 판정',
      cases.length
        ? [
            '| 번호 | 케이스 | 유형 | 판정 | 확인 | 실제 결과 | 근거 |',
            '|---|---|---|---|---|---|---|',
            ...cases.map((c) => {
              const last = c.attempts.at(-1)
              const runs = c.attempts.length > 1 ? ` (${c.attempts.map((a) => a.verdict).join(', ')})` : ''
              const cells = [
                `${c.seq}${c.added ? ' 추가됨' : ''}`,
                plain(c.title),
                KINDS[c.kind],
                `${c.verdict ?? '실행하지 않음'}${runs}`,
                last ? VERIFIED[last.verifiedBy] : '',
                plain(last?.actual ?? ''),
                plain(c.sourceRef ?? ''),
              ]
              return `| ${cells.join(' | ')} |`
            }),
          ]
        : ['케이스가 없다.'],
    ),
    '## 발견한 문제',
    '',
    ...(defects.length ? [] : ['없음.', '']),
    ...defects.flatMap((d, i) => {
      const c = byCase.get(d.caseId)
      return [
        `### 문제 ${i + 1}. ${plain(c?.title ?? '')}`,
        '',
        `- ID: ${d.defectId}`,
        `- 발견: ${localTime(d.foundAt)}, 케이스 ${c?.seq ?? '?'}, 대상 ${plain(c?.targetId ?? '')}`,
        `- 심각도(모델의 제안): ${SEVERITY[d.severity]}`,
        `- 재현 절차: ${long(c?.steps ?? '')}`,
        `- 기대 결과: ${long(c?.expected ?? '')}`,
        `- 실제 결과: ${long(d.actual)}`,
        ...(c?.sourceRef ? [`- 문서와 다른 부분: ${plain(c.sourceRef)}`] : []),
        ...errors(d.caseId).map((e) => `- 웹 오류: ${e}`),
        `- 증거: ${d.evidenceIds.map((id) => plain(id)).join(', ') || '없음'}`,
        '- 원인: 확인하지 않음',
        '',
      ]
    }),
    ...section('웹 오류', [
      ...list([
        ...errors(null).map((e) => `케이스 밖: ${e}`),
        ...cases.flatMap((c) => errors(c.caseId).map((e) => `케이스 ${c.seq}: ${e}`)),
      ]),
      ...data.webGaps.map(
        (g) => `- ${localTime(g.from)}부터 ${localTime(g.to)}까지는 연결이 끊겨 오류를 수집하지 못함`,
      ),
    ]),
    ...section(
      '실행하지 못한 것',
      list([
        ...cases
          .filter((c) => c.verdict === null || c.verdict === 'BLOCKED')
          .map((c) => `케이스 ${c.seq}: ${plain(c.attempts.at(-1)?.actual ?? '실행하기 전에 끝남')}`),
        ...docs.filter((d) => d.status !== 'READ').map((d) => `읽지 못했거나 읽지 않은 문서: ${plain(d.path)}`),
        ...data.changedDocs.map((path) => `플랜을 쓴 뒤 바뀐 문서: ${plain(path)}`),
        ...data.unrestored.map((id) => `복원하지 못한 작업: ${plain(id)}. 직접 실행해야 한다`),
      ]),
    ),
    ...section(
      '다음에 할 일',
      list([
        ...(counts.has('FAIL')
          ? [`문제를 고친 뒤 \`/cu-test --retry ${run.runId}\`로 실패한 케이스부터 다시 실행`]
          : []),
        ...(counts.has('REVIEW') ? ['REVIEW 케이스는 사람이 증거를 보고 판정'] : []),
        ...(counts.has('BLOCKED') ? ['BLOCKED의 원인을 해결하고 다시 실행'] : []),
      ]),
    ),
    ...section(
      '증거',
      list([
        ...cases.flatMap((c) =>
          c.attempts.flatMap((a) =>
            a.evidenceIds.length
              ? [`케이스 ${c.seq}, ${a.attempt}번째: ${a.evidenceIds.map((id) => plain(id)).join(', ')}`]
              : [],
          ),
        ),
        ...exported.map((name) => `내보낸 캡처: [${name}](${name})`),
      ]),
    ),
  ].join('\n')
}
