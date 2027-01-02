/** 테스트 프로세스의 기록. 플랜, 케이스, 시도, 문제를 저장한다 */
import type { DocsArgs, PlanArgs, VerdictArgs } from '../schemas/tools.ts'

export type Verdict = 'PASS' | 'FAIL' | 'BLOCKED' | 'SKIP' | 'REVIEW'
export type TestPhase = 'PLAN' | 'TEST' | 'DONE'
export type CaseKind = 'web' | 'desktop' | 'system'
export type Severity = 'HIGH' | 'MEDIUM' | 'LOW'
export type Verifier = 'code' | 'model' | 'user'

/** 모델이 적은 플랜의 머리말 */
export interface PlanInfo {
  scope: string
  outOfScope: string
  risks: string
  questions: string
}

export interface TestRun {
  runId: string
  phase: TestPhase
  docsDir: string | null
  plan: PlanInfo
  /** 이전 실행의 케이스를 다시 실행하면 그 실행 */
  retryOf: string | null
}

export interface NewCase {
  title: string
  kind: CaseKind
  /** 조작할 대상. 시스템 케이스도 창을 볼 때 쓴다 */
  targetId: string
  /** 1이 가장 먼저 */
  priority: 1 | 2 | 3
  steps: string
  expected: string
  /** 통과했을 때 화면에 보여야 할 글자. 있으면 코드가 확인한다 */
  checkText?: string
  /** `order.md#주문-취소` 형식 */
  sourceRef?: string
  /** 먼저 통과해야 하는 케이스의 번호 */
  dependsOn?: number
  role?: 'case' | 'backup' | 'restore'
  /** 백업과 복원 케이스가 실행할 등록 작업 */
  taskId?: string
  /** 플랜을 확인받은 뒤에 더한 케이스 */
  added?: boolean
}

export interface Attempt {
  attempt: number
  verdict: Verdict
  verifiedBy: Verifier
  /** 실제로 본 결과 */
  actual: string
  evidenceIds: string[]
  startedAt: number
  endedAt: number
}

export interface TestCase extends NewCase {
  caseId: string
  runId: string
  seq: number
  role: 'case' | 'backup' | 'restore'
  added: boolean
  status: 'TODO' | 'DOING' | 'DONE'
  verdict: Verdict | null
  startedAt: number | null
  attempts: Attempt[]
}

export interface Defect {
  defectId: string
  caseId: string
  severity: Severity
  actual: string
  evidenceIds: string[]
  foundAt: number
}

export type ReadStatus = 'UNREAD' | 'READ' | 'TOO_LARGE' | 'UNSUPPORTED'

export interface DocSource {
  path: string
  sha256: string
  bytes: number
  status: ReadStatus
}

export interface TestStore {
  createTest(test: TestRun): void
  getTest(runId: string): TestRun | undefined
  setPhase(runId: string, from: TestPhase, to: TestPhase): boolean
  savePlan(runId: string, plan: PlanInfo): void
  saveDocs(runId: string, docs: readonly DocSource[]): void
  markRead(runId: string, path: string): void
  docs(runId: string): DocSource[]
  addCase(runId: string, caseId: string, added: NewCase): TestCase
  removeCase(caseId: string): void
  cases(runId: string): TestCase[]
  startCase(caseId: string, now: number): void
  /** 시도를 기록한다. verdict가 null이면 케이스를 한 번 더 실행한다 */
  endAttempt(caseId: string, attempt: Omit<Attempt, 'attempt' | 'startedAt'>, verdict: Verdict | null): void
  addDefect(runId: string, defect: Defect): void
  defects(runId: string): Defect[]
  /** 이 케이스에서 등록 작업이 성공한 적이 있는지 */
  taskDone(runId: string, taskId: string, since: number): boolean
  /** 등록 작업을 보낸 뒤에 끝까지 실행한 점검이 없는지. 시각이 같으면 점검하지 않은 것으로 본다 */
  taskUnchecked(runId: string, since: number): boolean
}

export interface TestStart {
  docsDir?: string
  /** 이 실행의 케이스를 다시 실행한다 */
  retryOf?: string
}

/** 모델의 판정과 코드가 확인한 것 */
export interface Judged {
  args: VerdictArgs
  /** 이 케이스를 실행하는 동안 얻은 관측 */
  evidenceIds: string[]
  /** 케이스의 대상 창을 읽었는지 */
  seen: boolean
  /** checkText가 창에 보이는지. 적지 않았으면 없다 */
  shown?: boolean
  /** 등록한 작업을 실행한 뒤에 등록한 점검으로 확인하지 않았는지 */
  unchecked?: boolean
}

/** 플랜, 케이스의 순서와 판정. 조작과 실행 상태는 controller가 맡는다 */
export interface TestFlow {
  begin(runId: string, start: TestStart): void
  phase(runId: string): TestPhase | undefined
  docs(runId: string, args: DocsArgs): object
  /** submitted이면 사용자에게 플랜을 확인받을 차례다 */
  plan(runId: string, args: PlanArgs): { body: { ok: boolean }; submitted: boolean }
  approve(runId: string): void
  /** 실행할 케이스. 선행 케이스가 통과하지 못한 것은 BLOCKED로 적고 넘어간다. 남은 것이 없으면 없다 */
  next(runId: string): TestCase | undefined
  /** 케이스를 실행할 수 없어 코드가 막는다 */
  block(caseId: string, why: string): void
  current(runId: string): TestCase | undefined
  /** 지금 케이스에서 작업을 보낸 뒤 아직 점검하지 않았는지. 재개할 때 쓴다 */
  unchecked(runId: string): boolean
  /** 모델에 보낼 지금 할 일 */
  instruction(runId: string): string
  /** verdict가 없으면 기록하지 않은 것이다 */
  judge(runId: string, judged: Judged): { verdict?: Verdict; repeat?: boolean; next?: string }
  /** 백업했지만 복원하지 않은 등록 작업 */
  unrestored(runId: string): string[]
}

/** 실행한 횟수마다 결과가 다르면 사람이 확인해야 한다 */
export function finalVerdict(verdicts: readonly Verdict[]): Verdict {
  const last = verdicts.at(-1) ?? 'REVIEW'
  return verdicts.every((v) => v === last) ? last : 'REVIEW'
}
