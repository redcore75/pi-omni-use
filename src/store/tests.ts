import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite'
import type {
  Attempt,
  Defect,
  DocSource,
  NewCase,
  PlanInfo,
  TestCase,
  TestPhase,
  TestRun,
  TestStore,
  Verdict,
} from '../core/test-run.ts'

type Row = Record<string, SQLOutputValue>
const text = (value: SQLOutputValue | undefined) => String(value ?? '')
const num = (value: SQLOutputValue | undefined) => Number(value ?? 0)
const list = (value: SQLOutputValue | undefined) => JSON.parse(text(value)) as string[]

/** 테스트 프로세스의 표. 연결과 마이그레이션은 SqliteStore가 맡는다 */
export class SqliteTestStore implements TestStore {
  readonly #db: DatabaseSync
  readonly #tx: <T>(work: () => T) => T

  constructor(db: DatabaseSync, tx: <T>(work: () => T) => T) {
    this.#db = db
    this.#tx = tx
  }

  #all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.#db.prepare(sql).all(...params)
  }

  #run(sql: string, ...params: SQLInputValue[]): boolean {
    return this.#db.prepare(sql).run(...params).changes === 1
  }

  createTest(test: TestRun): void {
    this.#run(
      'INSERT INTO test_runs (run_id, phase, docs_dir, plan_json, retry_of) VALUES (?, ?, ?, ?, ?)',
      test.runId,
      test.phase,
      test.docsDir,
      JSON.stringify(test.plan),
      test.retryOf,
    )
  }

  getTest(runId: string): TestRun | undefined {
    const [row] = this.#all('SELECT * FROM test_runs WHERE run_id = ?', runId)
    if (!row) return undefined
    return {
      runId,
      phase: text(row.phase) as TestPhase,
      docsDir: row.docs_dir === null ? null : text(row.docs_dir),
      plan: JSON.parse(text(row.plan_json)) as PlanInfo,
      retryOf: row.retry_of === null ? null : text(row.retry_of),
    }
  }

  setPhase(runId: string, from: TestPhase, to: TestPhase): boolean {
    return this.#run('UPDATE test_runs SET phase = ? WHERE run_id = ? AND phase = ?', to, runId, from)
  }

  savePlan(runId: string, plan: PlanInfo): void {
    this.#run('UPDATE test_runs SET plan_json = ? WHERE run_id = ?', JSON.stringify(plan), runId)
  }

  saveDocs(runId: string, docs: readonly DocSource[]): void {
    this.#tx(() => {
      for (const doc of docs)
        this.#run(
          'INSERT INTO doc_sources (run_id, relative_path, sha256, bytes, read_status) VALUES (?, ?, ?, ?, ?)',
          runId,
          doc.path,
          doc.sha256,
          doc.bytes,
          doc.status,
        )
    })
  }

  markRead(runId: string, path: string): void {
    this.#run(
      `UPDATE doc_sources SET read_status = 'READ' WHERE run_id = ? AND relative_path = ? AND read_status = 'UNREAD'`,
      runId,
      path,
    )
  }

  docs(runId: string): DocSource[] {
    return this.#all('SELECT * FROM doc_sources WHERE run_id = ? ORDER BY rowid', runId).map((row) => ({
      path: text(row.relative_path),
      sha256: text(row.sha256),
      bytes: num(row.bytes),
      status: text(row.read_status) as DocSource['status'],
    }))
  }

  addCase(runId: string, caseId: string, c: NewCase): TestCase {
    this.#run(
      `INSERT INTO test_cases (case_id, run_id, seq, title, kind, target_id, priority, steps, expected, check_text, source_ref,
        depends_on, role, task_id, added)
       VALUES (?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM test_cases WHERE run_id = ?), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      caseId,
      runId,
      runId,
      c.title,
      c.kind,
      c.targetId,
      c.priority,
      c.steps,
      c.expected,
      c.checkText ?? null,
      c.sourceRef ?? null,
      c.dependsOn ?? null,
      c.role ?? 'case',
      c.taskId ?? null,
      c.added ? 1 : 0,
    )
    const added = this.cases(runId).find((item) => item.caseId === caseId)
    if (!added) throw new Error('케이스를 저장하지 못했습니다.')
    return added
  }

  removeCase(caseId: string): void {
    this.#run('DELETE FROM test_cases WHERE case_id = ?', caseId)
  }

  cases(runId: string): TestCase[] {
    const attempts = this.#all(
      'SELECT a.* FROM case_attempts a JOIN test_cases c USING (case_id) WHERE c.run_id = ? ORDER BY a.attempt',
      runId,
    )
    return this.#all('SELECT * FROM test_cases WHERE run_id = ? ORDER BY seq', runId).map((row) => ({
      caseId: text(row.case_id),
      runId,
      seq: num(row.seq),
      title: text(row.title),
      kind: text(row.kind) as TestCase['kind'],
      targetId: text(row.target_id),
      priority: num(row.priority) as TestCase['priority'],
      steps: text(row.steps),
      expected: text(row.expected),
      ...(row.check_text === null ? {} : { checkText: text(row.check_text) }),
      ...(row.source_ref === null ? {} : { sourceRef: text(row.source_ref) }),
      ...(row.depends_on === null ? {} : { dependsOn: num(row.depends_on) }),
      ...(row.task_id === null ? {} : { taskId: text(row.task_id) }),
      role: text(row.role) as TestCase['role'],
      added: num(row.added) === 1,
      status: text(row.status) as TestCase['status'],
      verdict: row.verdict === null ? null : (text(row.verdict) as Verdict),
      startedAt: row.started_at === null ? null : num(row.started_at),
      attempts: attempts
        .filter((a) => a.case_id === row.case_id)
        .map((a) => ({
          attempt: num(a.attempt),
          verdict: text(a.verdict) as Verdict,
          verifiedBy: text(a.verified_by) as Attempt['verifiedBy'],
          actual: text(a.actual),
          evidenceIds: list(a.evidence_json),
          startedAt: num(a.started_at),
          endedAt: num(a.ended_at),
        })),
    }))
  }

  startCase(caseId: string, now: number): void {
    this.#run(
      `UPDATE test_cases SET status = 'DOING', started_at = ? WHERE case_id = ? AND status <> 'DONE'`,
      now,
      caseId,
    )
  }

  endAttempt(caseId: string, a: Omit<Attempt, 'attempt' | 'startedAt'>, verdict: Verdict | null): void {
    this.#tx(() => {
      this.#run(
        `INSERT INTO case_attempts (case_id, attempt, verdict, verified_by, actual, evidence_json, started_at, ended_at)
         VALUES (?, (SELECT COALESCE(MAX(attempt), 0) + 1 FROM case_attempts WHERE case_id = ?), ?, ?, ?, ?,
          (SELECT COALESCE(started_at, ?) FROM test_cases WHERE case_id = ?), ?)`,
        caseId,
        caseId,
        a.verdict,
        a.verifiedBy,
        a.actual,
        JSON.stringify(a.evidenceIds),
        a.endedAt,
        caseId,
        a.endedAt,
      )
      this.#run(
        'UPDATE test_cases SET status = ?, verdict = ? WHERE case_id = ?',
        verdict ? 'DONE' : 'TODO',
        verdict,
        caseId,
      )
    })
  }

  addDefect(runId: string, d: Defect): void {
    this.#run(
      `INSERT INTO defects (defect_id, run_id, case_id, severity, actual, evidence_json, found_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      d.defectId,
      runId,
      d.caseId,
      d.severity,
      d.actual,
      JSON.stringify(d.evidenceIds),
      d.foundAt,
    )
  }

  defects(runId: string): Defect[] {
    return this.#all('SELECT * FROM defects WHERE run_id = ? ORDER BY rowid', runId).map((row) => ({
      defectId: text(row.defect_id),
      caseId: text(row.case_id),
      severity: text(row.severity) as Defect['severity'],
      actual: text(row.actual),
      evidenceIds: list(row.evidence_json),
      foundAt: num(row.found_at),
    }))
  }

  taskDone(runId: string, taskId: string, since: number): boolean {
    return (
      this.#all(
        `SELECT 1 FROM actions WHERE run_id = ? AND kind = 'run_task' AND status = 'VERIFIED'
          AND json_extract(target_json, '$.task') = ? AND created_at >= ? LIMIT 1`,
        runId,
        taskId,
        since,
      ).length > 0
    )
  }

  taskUnchecked(runId: string, since: number): boolean {
    return (
      this.#all(
        `SELECT 1 FROM actions a WHERE a.run_id = ? AND a.kind = 'run_task' AND a.created_at >= ?
          AND a.delivery IS NOT 'not_sent' AND NOT EXISTS (
            SELECT 1 FROM observations o WHERE o.run_id = a.run_id AND o.window_id = 'system' AND o.complete = 1
              AND o.created_at > a.updated_at) LIMIT 1`,
        runId,
        since,
      ).length > 0
    )
  }
}
