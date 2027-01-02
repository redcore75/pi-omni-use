import type { ErrorCode } from './errors.ts'
import type { Delivery, WebError } from './ports.ts'

export type RunState =
  | 'RUNNING'
  | 'VERIFYING'
  | 'COMPACTING'
  | 'RETRY_WAIT'
  | 'WAIT_APPROVAL'
  | 'PAUSED'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'DEADLINE'
  | 'FAILED'

export type ActionStatus = 'PREPARED' | 'SENT' | 'EXECUTED' | 'VERIFIED' | 'FAILED' | 'ERROR' | 'UNKNOWN'

const STOP = ['PAUSED', 'CANCELLED', 'DEADLINE', 'FAILED'] as const

/** 원천: 상태정의 1장. 여기에 없는 전이는 거부한다 */
export const TRANSITIONS: Record<RunState, readonly RunState[]> = {
  RUNNING: ['VERIFYING', 'COMPACTING', 'RETRY_WAIT', 'WAIT_APPROVAL', ...STOP],
  VERIFYING: ['COMPLETED', 'RUNNING', 'WAIT_APPROVAL', ...STOP],
  COMPACTING: ['RUNNING', ...STOP],
  RETRY_WAIT: ['RUNNING', ...STOP],
  WAIT_APPROVAL: ['RUNNING', 'COMPLETED', ...STOP],
  PAUSED: ['RUNNING', 'CANCELLED', 'DEADLINE', 'FAILED'],
  COMPLETED: [],
  CANCELLED: [],
  DEADLINE: [],
  FAILED: [],
}

export const isEnded = (state: RunState): boolean => TRANSITIONS[state].length === 0

export interface Run {
  runId: string
  goal: string
  /** 완료 조건. 끝났을 때 창에 보여야 할 글자다 */
  doneWhen?: string
  state: RunState
  stateReason: string | null
  targetId: string
  configHash: string
  environment: 'local' | 'docker'
  dataRoot: string
  physicalInput: boolean
  deadlineAt: number
  maxActions: number
  actionCount: number
  resumeStreak: number
  noProgressStreak: number
  /** 모델 서버 장애로 이어서 다시 요청한 횟수 */
  transientRetries: number
  leaseEpoch: number | null
}

export type NewRun = Pick<
  Run,
  | 'runId'
  | 'goal'
  | 'doneWhen'
  | 'targetId'
  | 'configHash'
  | 'environment'
  | 'dataRoot'
  | 'physicalInput'
  | 'deadlineAt'
  | 'maxActions'
>

export interface NewAction {
  actionId: string
  requestId: string
  runId: string
  observationId?: string
  kind: string
  /** 조작 대상. 입력 텍스트를 넣지 않는다 */
  target: Record<string, unknown>
  fingerprint: string
  /** 길이와 hash처럼 원문을 되찾을 수 없는 값만 */
  inputRedacted?: string
  /** 정책이 승인을 요구한 조작이면 필수. 한 번만 쓸 수 있다 */
  approvalId?: string
}

export interface Approval {
  approvalId: string
  runId: string
  actionHash: string
  observationId?: string
  scope: string
  decision: 'APPROVED' | 'DENIED' | 'EXPIRED'
  expiresAt: number
}

export interface OpenAction {
  actionId: string
  kind: string
  target: Record<string, unknown>
  status: ActionStatus
}

/** 앱에 전달된 조작. 입력 텍스트는 저장하지 않으므로 글자 수만 있다 */
export interface SentAction {
  kind: string
  target: Record<string, unknown>
  textLength?: number
  /** 화면에서 결과를 확인했는지 */
  verified: boolean
}

export interface Checkpoint {
  goal: string
  targetId: string
  doneSteps: string[]
  nextStep: string
}

export interface Artifact {
  artifactId: string
  runId: string
  kind: 'image' | 'tree' | 'log' | 'report'
  /** 실행을 시작할 때의 저장 위치 기준. runs/<run_id>/로 시작한다 */
  relativePath: string
  sha256: string
  bytes: number
  protected: boolean
}

export interface RunHistory {
  createdAt: number
  endedAt: number | null
  verifiedBy: string | null
  actions: {
    at: number
    kind: string
    target: Record<string, unknown>
    input: string | null
    status: ActionStatus
    errorCode: string | null
  }[]
  errors: { code: string; count: number }[]
  evidence: (Pick<Artifact, 'artifactId' | 'kind' | 'relativePath' | 'protected'> & {
    observationId: string
    at: number
  })[]
}

export interface ResumeLimits {
  maxConsecutiveResumes: number
  maxNoProgress: number
}

/** 상태와 조작 기록. 한 메서드가 한 트랜잭션이다 */
export interface RunStore {
  createRun(run: NewRun, now: number): void
  getRun(runId: string): Run | undefined
  openRuns(): Run[]
  /** 표에 없거나 그사이 상태가 바뀌었으면 false */
  transition(
    runId: string,
    from: RunState,
    to: RunState,
    now: number,
    more?: { reason?: string; verifiedBy?: 'code' | 'model' | 'user' },
  ): boolean
  reserveContinuation(
    runId: string,
    now: number,
    limits: ResumeLimits,
  ): { allowed: true } | { allowed: false; reason: string }
  /** 모델 서버 장애 뒤 다시 요청한 횟수. 답을 받으면 0으로 되돌린다 */
  setTransientRetries(runId: string, count: number, now: number): void
  acquireLease(runId: string, pid: number, now: number, ttlMs: number): number | undefined
  releaseLease(runId: string, epoch: number): void
  recordObservation(o: {
    observationId: string
    runId: string
    targetId: string
    windowId: string
    mode: 'structure' | 'visual'
    contentHash: string
    complete: boolean
    artifactId?: string
    now: number
  }): void
  /** 이 관측들의 증거를 실행 중 정리에서 지우지 않는다. 이 실행의 관측이 아니면 무시한다 */
  protectEvidence(runId: string, observationIds: readonly string[]): void
  /** 상태, 예산, 미확정 조작, lease를 확인하고 PREPARED를 기록한다 */
  prepareAction(action: NewAction, epoch: number, now: number): { ok: true } | { ok: false; code: ErrorCode }
  saveApproval(approval: Approval): void
  markSent(actionId: string, epoch: number, now: number): boolean
  settleAction(
    actionId: string,
    from: ActionStatus,
    to: ActionStatus,
    now: number,
    more?: { delivery?: Delivery; errorCode?: string; observationId?: string; progress?: boolean },
  ): boolean
  /** 조작 없이도 진전이 있었다. 이어 가기를 센 횟수를 되돌린다 */
  noteProgress(runId: string, now: number): void
  unknownActions(runId: string): OpenAction[]
  /** 같은 조작이 화면 변화 없이 연속으로 몇 번 있었는지. 방해받아 먹지 않은 것은 10번 이어질 때까지 세지 않는다 */
  repeatCount(runId: string, fingerprint: string): number
  saveCheckpoint(runId: string, checkpoint: Checkpoint, now: number): void
  latestCheckpoint(runId: string): Checkpoint | undefined
  /** 마지막 체크포인트 뒤에 전달된 조작을 오래된 순서로. 모델의 메모에는 아직 없다 */
  sentSinceCheckpoint(runId: string): SentAction[]
  addEvent(runId: string, type: string, level: 'debug' | 'info' | 'warn' | 'error', payload: object, now: number): void
  /** 같은 오류는 횟수만 더한다 */
  recordWebErrors(runId: string, caseId: string | undefined, errors: readonly WebError[]): void
  /** 이전 프로세스가 남긴 실행을 정리한다. 자동으로 이어 가지 않는다 */
  recover(now: number): string[]
  close(): void
}
