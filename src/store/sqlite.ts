import { DatabaseSync, type SQLInputValue, type SQLOutputValue } from 'node:sqlite'
import {
  type ActionStatus,
  type Approval,
  type Artifact,
  type Checkpoint,
  type NewAction,
  type NewRun,
  type OpenAction,
  type ResumeLimits,
  type Run,
  type RunHistory,
  type RunState,
  type RunStore,
  type SentAction,
  TRANSITIONS,
  isEnded,
} from '../core/run.ts'
import type { WebError } from '../core/ports.ts'
import { init } from './migrations/001-init.ts'
import { tests } from './migrations/002-tests.ts'
import { SqliteTestStore } from './tests.ts'

const MIGRATIONS = [init, tests]
type Row = Record<string, SQLOutputValue>

const text = (value: SQLOutputValue | undefined) => String(value ?? '')
const num = (value: SQLOutputValue | undefined) => Number(value ?? 0)

/** 방해받은 조작도 이어서 이만큼이면 되풀이로 본다 */
const MAX_INTERRUPTED = 10

export class SqliteStore implements RunStore {
  readonly #db: DatabaseSync
  readonly tests: SqliteTestStore

  constructor(path: string) {
    this.#db = new DatabaseSync(path)
    this.tests = new SqliteTestStore(this.#db, (work) => this.#tx(work))
    try {
      this.#db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 2000; PRAGMA synchronous = FULL;`)
      this.#migrate()
    } catch (error) {
      this.#db.close()
      throw error
    }
  }

  #migrate(): void {
    this.#tx(() => {
      const version = num(this.#get('PRAGMA user_version')?.user_version)
      if (version > MIGRATIONS.length) {
        throw new Error(`state.db 버전 ${version}은 이 프로그램보다 새 버전입니다. 프로그램을 업데이트하세요.`)
      }
      for (const sql of MIGRATIONS.slice(version)) this.#db.exec(sql)
      this.#db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`)
    })
  }

  #tx<T>(work: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  #get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.#db.prepare(sql).get(...params)
  }

  #run(sql: string, ...params: SQLInputValue[]): boolean {
    return this.#db.prepare(sql).run(...params).changes === 1
  }

  createRun(run: NewRun, now: number): void {
    this.#run(
      `INSERT INTO runs (run_id, goal_json, state, target_id, config_hash, environment, data_root,
        physical_input, deadline_at, max_actions, created_at, updated_at)
       VALUES (?, ?, 'RUNNING', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      run.runId,
      JSON.stringify({ text: run.goal, doneWhen: run.doneWhen }),
      run.targetId,
      run.configHash,
      run.environment,
      run.dataRoot,
      run.physicalInput ? 1 : 0,
      run.deadlineAt,
      run.maxActions,
      now,
      now,
    )
  }

  getRun(runId: string): Run | undefined {
    const row = this.#get('SELECT * FROM runs WHERE run_id = ?', runId)
    return row && toRun(row)
  }

  openRuns(): Run[] {
    const rows = this.#db.prepare('SELECT * FROM runs WHERE ended_at IS NULL ORDER BY created_at DESC').all()
    return rows.map(toRun)
  }

  transition(
    runId: string,
    from: RunState,
    to: RunState,
    now: number,
    more: { reason?: string; verifiedBy?: 'code' | 'model' | 'user' } = {},
  ): boolean {
    if (!TRANSITIONS[from].includes(to)) return false
    return this.#run(
      `UPDATE runs SET state = ?, state_reason = ?, verified_by = ?, updated_at = ?, ended_at = ?
       WHERE run_id = ? AND state = ?`,
      to,
      more.reason ?? null,
      more.verifiedBy ?? null,
      now,
      isEnded(to) ? now : null,
      runId,
      from,
    )
  }

  reserveContinuation(
    runId: string,
    now: number,
    limits: ResumeLimits,
  ): { allowed: true } | { allowed: false; reason: string } {
    return this.#tx(() => {
      const run = this.getRun(runId)
      if (!run || run.state !== 'RUNNING') return { allowed: false, reason: 'not_running' }
      if (now >= run.deadlineAt || run.actionCount >= run.maxActions) return { allowed: false, reason: 'budget' }
      if (this.unknownActions(runId).length > 0) return { allowed: false, reason: 'unknown_action' }
      if (run.resumeStreak >= limits.maxConsecutiveResumes) return { allowed: false, reason: 'resume_limit' }
      if (run.noProgressStreak >= limits.maxNoProgress) return { allowed: false, reason: 'no_progress' }
      this.#run(
        `UPDATE runs SET resume_streak = resume_streak + 1, no_progress_streak = no_progress_streak + 1,
         updated_at = ? WHERE run_id = ?`,
        now,
        runId,
      )
      return { allowed: true }
    })
  }

  setTransientRetries(runId: string, count: number, now: number): void {
    this.#run('UPDATE runs SET transient_retries = ?, updated_at = ? WHERE run_id = ?', count, now, runId)
  }

  acquireLease(runId: string, pid: number, now: number, ttlMs: number): number | undefined {
    return this.#tx(() => {
      const row = this.#get('SELECT epoch, holder_run_id, expires_at FROM input_lease WHERE id = 1')
      const mine = row?.holder_run_id === runId
      if (!mine && row?.holder_run_id != null && num(row.expires_at) > now) return undefined
      // 기한만 연장할 때는 epoch를 유지한다. 만료된 뒤 다시 잡으면 이전 epoch의 요청을 막아야 한다
      const extend = mine && num(row?.expires_at) > now
      const epoch = num(row?.epoch) + (extend ? 0 : 1)
      this.#run(
        'UPDATE input_lease SET epoch = ?, holder_run_id = ?, holder_pid = ?, expires_at = ? WHERE id = 1',
        epoch,
        runId,
        pid,
        now + ttlMs,
      )
      this.#run('UPDATE runs SET lease_epoch = ? WHERE run_id = ?', epoch, runId)
      return epoch
    })
  }

  releaseLease(runId: string, epoch: number): void {
    this.#run(
      `UPDATE input_lease SET holder_run_id = NULL, holder_pid = NULL, expires_at = 0
       WHERE id = 1 AND holder_run_id = ? AND epoch = ?`,
      runId,
      epoch,
    )
  }

  #holdsLease(runId: string, epoch: number, now: number): boolean {
    return (
      this.#get(
        'SELECT 1 FROM input_lease WHERE id = 1 AND holder_run_id = ? AND epoch = ? AND expires_at > ?',
        runId,
        epoch,
        now,
      ) !== undefined
    )
  }

  recordObservation(o: Parameters<RunStore['recordObservation']>[0]): void {
    this.#run(
      `INSERT INTO observations (observation_id, run_id, target_id, window_id, mode, revision, content_hash,
        complete, artifact_id, created_at)
       VALUES (?, ?, ?, ?, ?,
        (SELECT COALESCE(MAX(revision), 0) + 1 FROM observations WHERE run_id = ? AND target_id = ?), ?, ?, ?, ?)`,
      o.observationId,
      o.runId,
      o.targetId,
      o.windowId,
      o.mode,
      o.runId,
      o.targetId,
      o.contentHash,
      o.complete ? 1 : 0,
      o.artifactId ?? null,
      o.now,
    )
  }

  protectEvidence(runId: string, observationIds: readonly string[]): void {
    for (const id of observationIds) {
      this.#run(
        `UPDATE artifacts SET protected = 1 WHERE run_id = ? AND artifact_id =
          (SELECT artifact_id FROM observations WHERE observation_id = ? AND run_id = ?)`,
        runId,
        id,
        runId,
      )
    }
  }

  addArtifact(a: Artifact, retentionUntil: number): void {
    this.#run(
      `INSERT INTO artifacts (artifact_id, run_id, kind, relative_path, sha256, bytes, protected, retention_until)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (relative_path) DO UPDATE SET sha256 = excluded.sha256, bytes = excluded.bytes`,
      a.artifactId,
      a.runId,
      a.kind,
      a.relativePath,
      a.sha256,
      a.bytes,
      a.protected ? 1 : 0,
      retentionUntil,
    )
  }

  removeArtifact(artifactId: string): void {
    this.#run('DELETE FROM artifacts WHERE artifact_id = ?', artifactId)
  }

  artifacts(runId: string): Artifact[] {
    return this.#db.prepare('SELECT * FROM artifacts WHERE run_id = ? ORDER BY rowid').all(runId).map(toArtifact)
  }

  /** 실행 중에 지워도 되는 캡처와 트리. 오래된 순서다. 관측 방식마다 최신 하나는 모델이 아직 보고 있을 수 있어 뺀다 */
  disposableArtifacts(runId: string): Artifact[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM artifacts WHERE run_id = ? AND protected = 0 AND kind IN ('image', 'tree')
           AND artifact_id NOT IN (SELECT artifact_id FROM observations WHERE artifact_id IS NOT NULL AND rowid IN
             (SELECT MAX(rowid) FROM observations WHERE run_id = ? GROUP BY mode))
         ORDER BY rowid`,
      )
      .all(runId, runId)
    return rows.map(toArtifact)
  }

  /** runId가 없으면 모든 실행의 합 */
  evidenceBytes(runId?: string): number {
    const sum = 'SELECT COALESCE(SUM(bytes), 0) AS n FROM artifacts'
    return num((runId ? this.#get(`${sum} WHERE run_id = ?`, runId) : this.#get(sum))?.n)
  }

  /** 정리를 판단할 실행. 오래된 순서다. 결과를 모르는 조작이 있거나 끝나지 않았으면 keep이다 */
  runsForCleanup(): { runId: string; dataRoot: string; at: number; keep: boolean }[] {
    const rows = this.#db
      .prepare(
        `SELECT run_id, data_root, COALESCE(ended_at, updated_at) AS at, state, ended_at IS NULL
           OR EXISTS (SELECT 1 FROM actions a WHERE a.run_id = r.run_id AND a.status = 'UNKNOWN') AS keep
         FROM runs r WHERE ended_at IS NOT NULL OR state = 'PAUSED' ORDER BY at`,
      )
      .all()
    return rows.map((row) => ({
      runId: text(row.run_id),
      dataRoot: text(row.data_root),
      at: num(row.at),
      keep: num(row.keep) === 1,
    }))
  }

  deleteRun(runId: string): void {
    this.#run('DELETE FROM runs WHERE run_id = ?', runId)
  }

  latestRun(): Run | undefined {
    const row = this.#get('SELECT * FROM runs ORDER BY created_at DESC, rowid DESC LIMIT 1')
    return row && toRun(row)
  }

  /** 보고서에 적을 기록. 입력한 글자는 저장하지 않으므로 글자 수만 있다 */
  history(runId: string): RunHistory | undefined {
    const row = this.#get('SELECT created_at, ended_at, verified_by FROM runs WHERE run_id = ?', runId)
    if (!row) return undefined
    const all = (sql: string) => this.#db.prepare(sql).all(runId)
    return {
      createdAt: num(row.created_at),
      endedAt: row.ended_at === null ? null : num(row.ended_at),
      verifiedBy: row.verified_by === null ? null : text(row.verified_by),
      actions: all('SELECT * FROM actions WHERE run_id = ? ORDER BY rowid').map((a) => ({
        at: num(a.created_at),
        kind: text(a.kind),
        target: JSON.parse(text(a.target_json)) as Record<string, unknown>,
        input: a.input_redacted === null ? null : text(a.input_redacted),
        status: text(a.status) as ActionStatus,
        errorCode: a.error_code === null ? null : text(a.error_code),
      })),
      errors: all(
        `SELECT json_extract(payload_redacted, '$.code') AS code, COUNT(*) AS n FROM events
         WHERE run_id = ? AND type = 'tool_error' GROUP BY code ORDER BY n DESC, code`,
      ).map((e) => ({ code: text(e.code), count: num(e.n) })),
      evidence: all(
        `SELECT a.artifact_id, a.kind, a.relative_path, a.protected, MIN(o.created_at) AS at, o.observation_id
         FROM artifacts a JOIN observations o USING (artifact_id) WHERE a.run_id = ? GROUP BY a.artifact_id
         ORDER BY a.rowid`,
      ).map((e) => ({
        artifactId: text(e.artifact_id),
        kind: text(e.kind) as Artifact['kind'],
        relativePath: text(e.relative_path),
        protected: num(e.protected) === 1,
        observationId: text(e.observation_id),
        at: num(e.at),
      })),
    }
  }

  prepareAction(action: NewAction, epoch: number, now: number): ReturnType<RunStore['prepareAction']> {
    return this.#tx(() => {
      const run = this.getRun(action.runId)
      if (!run || run.state !== 'RUNNING') return { ok: false, code: 'SESSION_UNAVAILABLE' }
      if (now >= run.deadlineAt || run.actionCount >= run.maxActions) return { ok: false, code: 'BUDGET_EXCEEDED' }
      if (this.unknownActions(action.runId).length > 0) return { ok: false, code: 'DELIVERY_UNKNOWN' }
      if (!this.#holdsLease(action.runId, epoch, now)) return { ok: false, code: 'LEASE_LOST' }
      if (action.approvalId && !this.#usable(action.approvalId, action.fingerprint, now)) {
        return { ok: false, code: 'STALE_OBSERVATION' }
      }
      this.#run(
        `INSERT INTO actions (action_id, run_id, request_id, observation_id, kind, target_json, fingerprint,
          input_redacted, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PREPARED', ?, ?)`,
        action.actionId,
        action.runId,
        action.requestId,
        action.observationId ?? null,
        action.kind,
        JSON.stringify(action.target),
        action.fingerprint,
        action.inputRedacted ?? null,
        now,
        now,
      )
      if (action.approvalId) {
        this.#run('UPDATE approvals SET used_by_action = ? WHERE approval_id = ?', action.actionId, action.approvalId)
      }
      this.#run('UPDATE runs SET action_count = action_count + 1, updated_at = ? WHERE run_id = ?', now, action.runId)
      return { ok: true }
    })
  }

  #usable(approvalId: string, actionHash: string, now: number): boolean {
    return (
      this.#get(
        `SELECT 1 FROM approvals WHERE approval_id = ? AND action_hash = ? AND decision = 'APPROVED'
         AND used_by_action IS NULL AND expires_at > ?`,
        approvalId,
        actionHash,
        now,
      ) !== undefined
    )
  }

  saveApproval(a: Approval): void {
    this.#run(
      `INSERT INTO approvals (approval_id, run_id, action_hash, observation_id, scope, decision, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      a.approvalId,
      a.runId,
      a.actionHash,
      a.observationId ?? null,
      a.scope,
      a.decision,
      a.expiresAt,
    )
  }

  markSent(actionId: string, epoch: number, now: number): boolean {
    return this.#tx(() => {
      const row = this.#get(
        `SELECT a.run_id FROM actions a JOIN runs r USING (run_id)
         WHERE a.action_id = ? AND a.status = 'PREPARED' AND r.state = 'RUNNING' AND r.deadline_at > ?`,
        actionId,
        now,
      )
      if (!row || !this.#holdsLease(text(row.run_id), epoch, now)) return false
      return this.#run(`UPDATE actions SET status = 'SENT', updated_at = ? WHERE action_id = ?`, now, actionId)
    })
  }

  settleAction(
    actionId: string,
    from: ActionStatus,
    to: ActionStatus,
    now: number,
    more: Parameters<RunStore['settleAction']>[4] = {},
  ): boolean {
    return this.#tx(() => {
      const changed = this.#run(
        `UPDATE actions SET status = ?, delivery = COALESCE(?, delivery), error_code = COALESCE(?, error_code),
          verified_observation_id = COALESCE(?, verified_observation_id), updated_at = ?
         WHERE action_id = ? AND status = ?`,
        to,
        more.delivery ?? null,
        more.errorCode ?? null,
        more.observationId ?? null,
        now,
        actionId,
        from,
      )
      if (changed && more.progress) {
        this.#run(
          `UPDATE runs SET resume_streak = 0, no_progress_streak = 0, updated_at = ?
           WHERE run_id = (SELECT run_id FROM actions WHERE action_id = ?)`,
          now,
          actionId,
        )
      }
      return changed
    })
  }

  noteProgress(runId: string, now: number): void {
    this.#run('UPDATE runs SET resume_streak = 0, no_progress_streak = 0, updated_at = ? WHERE run_id = ?', now, runId)
  }

  unknownActions(runId: string): OpenAction[] {
    const rows = this.#db
      .prepare(`SELECT * FROM actions WHERE run_id = ? AND status = 'UNKNOWN' ORDER BY created_at`)
      .all(runId)
    return rows.map((row) => ({
      actionId: text(row.action_id),
      kind: text(row.kind),
      target: JSON.parse(text(row.target_json)) as Record<string, unknown>,
      status: 'UNKNOWN',
    }))
  }

  repeatCount(runId: string, fingerprint: string): number {
    const rows = this.#db
      .prepare('SELECT fingerprint, status, error_code FROM actions WHERE run_id = ? ORDER BY rowid DESC LIMIT ?')
      .all(runId, MAX_INTERRUPTED)
    const end = rows.findIndex((row) => row.fingerprint !== fingerprint || row.status === 'VERIFIED')
    // 계속 방해받으면 끝없이 되풀이하지 않게 모두 센다
    if (end === -1 && rows.length === MAX_INTERRUPTED) return rows.length
    const same = end === -1 ? rows : rows.slice(0, end)
    return same.filter((row) => row.status !== 'FAILED' || row.error_code !== 'TARGET_NOT_READY').length
  }

  saveCheckpoint(runId: string, checkpoint: Checkpoint, now: number): void {
    this.#run(
      `INSERT INTO checkpoints (run_id, seq, phase, summary_json, outstanding_action, created_at)
       VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM checkpoints WHERE run_id = ?), 'run', ?, ?, ?)`,
      runId,
      runId,
      JSON.stringify(checkpoint),
      this.unknownActions(runId)[0]?.actionId ?? null,
      now,
    )
  }

  latestCheckpoint(runId: string): Checkpoint | undefined {
    const row = this.#get('SELECT summary_json FROM checkpoints WHERE run_id = ? ORDER BY seq DESC LIMIT 1', runId)
    return row && (JSON.parse(text(row.summary_json)) as Checkpoint)
  }

  sentSinceCheckpoint(runId: string): SentAction[] {
    // 시각이 같으면 넣는다. 빠뜨리면 같은 입력이 두 번 갈 수 있다
    const rows = this.#db
      .prepare(
        `SELECT kind, target_json, input_redacted, status FROM actions
         WHERE run_id = ? AND (status = 'VERIFIED' OR (status = 'FAILED' AND delivery <> 'uncertain'))
           AND created_at >= (SELECT COALESCE(MAX(created_at), 0) FROM checkpoints WHERE run_id = ?)
         ORDER BY rowid`,
      )
      .all(runId, runId)
    return rows.map((row) => {
      const length = /^length=(\d+)$/.exec(row.input_redacted === null ? '' : text(row.input_redacted))?.[1]
      return {
        kind: text(row.kind),
        target: JSON.parse(text(row.target_json)) as Record<string, unknown>,
        ...(length ? { textLength: Number(length) } : {}),
        verified: row.status === 'VERIFIED',
      }
    })
  }

  addEvent(...[runId, type, level, payload, now]: Parameters<RunStore['addEvent']>): void {
    this.#run(
      `INSERT INTO events (run_id, seq, type, level, payload_redacted, created_at)
       VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM events WHERE run_id = ?), ?, ?, ?, ?)`,
      runId,
      runId,
      type,
      level,
      JSON.stringify(payload),
      now,
    )
  }

  recordWebErrors(runId: string, caseId: string | undefined, errors: readonly WebError[]): void {
    this.#tx(() => {
      for (const e of errors)
        this.#run(
          `INSERT INTO web_errors (run_id, case_id, kind, error_key, message, url, count, first_at, last_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (run_id, COALESCE(case_id, ''), error_key)
           DO UPDATE SET count = count + excluded.count, last_at = excluded.last_at`,
          runId,
          caseId ?? null,
          e.kind,
          e.key,
          e.message,
          e.url ?? null,
          e.count,
          e.firstAt,
          e.lastAt,
        )
    })
  }

  webErrors(runId: string): (WebError & { caseId: string | null })[] {
    const rows = this.#db.prepare('SELECT * FROM web_errors WHERE run_id = ? ORDER BY first_at, rowid').all(runId)
    return rows.map((row) => ({
      caseId: row.case_id === null ? null : text(row.case_id),
      kind: text(row.kind) as WebError['kind'],
      key: text(row.error_key),
      message: text(row.message),
      ...(row.url === null ? {} : { url: text(row.url) }),
      count: num(row.count),
      firstAt: num(row.first_at),
      lastAt: num(row.last_at),
    }))
  }

  /** 오류를 수집하지 못한 구간 */
  webGaps(runId: string): { from: number; to: number }[] {
    return this.events(runId, 'web_gap')
  }

  events<T>(runId: string, type: string): T[] {
    return this.#db
      .prepare('SELECT payload_redacted FROM events WHERE run_id = ? AND type = ? ORDER BY seq')
      .all(runId, type)
      .map((row) => JSON.parse(text(row.payload_redacted)) as T)
  }

  recover(now: number): string[] {
    return this.#tx(() => {
      const lease = this.#get('SELECT holder_run_id, expires_at FROM input_lease WHERE id = 1')
      const recovered: string[] = []
      for (const run of this.openRuns()) {
        // lease가 살아 있으면 다른 Pi가 실행 중이므로 건드리지 않는다
        if (lease?.holder_run_id === run.runId && num(lease.expires_at) > now) continue
        const close = this.#db.prepare(
          'UPDATE actions SET status = ?, delivery = ?, updated_at = ? WHERE run_id = ? AND status = ?',
        )
        close.run('ERROR', 'not_sent', now, run.runId, 'PREPARED')
        close.run('UNKNOWN', 'uncertain', now, run.runId, 'SENT')
        // 전달은 됐지만 결과를 확인할 관측이 사라졌다
        close.run('UNKNOWN', 'unverified', now, run.runId, 'EXECUTED')
        if (run.state === 'PAUSED') continue
        this.transition(run.runId, run.state, 'PAUSED', now, { reason: 'restarted' })
        recovered.push(run.runId)
      }
      return recovered
    })
  }

  close(): void {
    this.#db.close()
  }
}

const toArtifact = (row: Row): Artifact => ({
  artifactId: text(row.artifact_id),
  runId: text(row.run_id),
  kind: text(row.kind) as Artifact['kind'],
  relativePath: text(row.relative_path),
  sha256: text(row.sha256),
  bytes: num(row.bytes),
  protected: num(row.protected) === 1,
})

function toRun(row: Row): Run {
  const goal = JSON.parse(text(row.goal_json)) as { text: string; doneWhen?: string }
  return {
    runId: text(row.run_id),
    goal: goal.text,
    ...(goal.doneWhen ? { doneWhen: goal.doneWhen } : {}),
    state: text(row.state) as RunState,
    stateReason: row.state_reason === null ? null : text(row.state_reason),
    targetId: text(row.target_id),
    configHash: text(row.config_hash),
    environment: text(row.environment) as Run['environment'],
    dataRoot: text(row.data_root),
    physicalInput: num(row.physical_input) === 1,
    deadlineAt: num(row.deadline_at),
    maxActions: num(row.max_actions),
    actionCount: num(row.action_count),
    resumeStreak: num(row.resume_streak),
    noProgressStreak: num(row.no_progress_streak),
    transientRetries: num(row.transient_retries),
    leaseEpoch: row.lease_epoch === null ? null : num(row.lease_epoch),
  }
}
