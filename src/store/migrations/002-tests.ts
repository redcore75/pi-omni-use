/** v0.2의 상세 웹 테스트와 테스트 프로세스. 기존 표는 바꾸지 않는다 */
export const tests = `
CREATE TABLE test_runs (
  run_id TEXT PRIMARY KEY REFERENCES runs(run_id) ON DELETE CASCADE,
  phase TEXT NOT NULL CHECK (phase IN ('PLAN','TEST','DONE')),
  docs_dir TEXT,
  plan_json TEXT NOT NULL,
  retry_of TEXT
) STRICT;

CREATE TABLE doc_sources (
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  relative_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  read_status TEXT NOT NULL CHECK (read_status IN ('UNREAD','READ','TOO_LARGE','UNSUPPORTED')),
  PRIMARY KEY (run_id, relative_path)
) STRICT;

CREATE TABLE test_cases (
  case_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('web','desktop','system')),
  target_id TEXT NOT NULL,
  priority INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 3),
  steps TEXT NOT NULL,
  expected TEXT NOT NULL,
  check_text TEXT,
  source_ref TEXT,
  depends_on INTEGER,
  role TEXT NOT NULL DEFAULT 'case' CHECK (role IN ('case','backup','restore')),
  task_id TEXT,
  added INTEGER NOT NULL DEFAULT 0 CHECK (added IN (0,1)),
  status TEXT NOT NULL DEFAULT 'TODO' CHECK (status IN ('TODO','DOING','DONE')),
  verdict TEXT CHECK (verdict IN ('PASS','FAIL','BLOCKED','SKIP','REVIEW')),
  started_at INTEGER,
  UNIQUE (run_id, seq)
) STRICT;

CREATE TABLE case_attempts (
  case_id TEXT NOT NULL REFERENCES test_cases(case_id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('PASS','FAIL','BLOCKED','SKIP','REVIEW')),
  verified_by TEXT NOT NULL CHECK (verified_by IN ('code','model','user')),
  actual TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  PRIMARY KEY (case_id, attempt)
) STRICT;

CREATE TABLE defects (
  defect_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  case_id TEXT NOT NULL REFERENCES test_cases(case_id) ON DELETE CASCADE,
  severity TEXT NOT NULL CHECK (severity IN ('HIGH','MEDIUM','LOW')),
  actual TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  found_at INTEGER NOT NULL
) STRICT;

CREATE TABLE web_errors (
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  case_id TEXT REFERENCES test_cases(case_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('javascript','http','network','cors','blocked','cancelled')),
  error_key TEXT NOT NULL,
  message TEXT NOT NULL,
  url TEXT,
  count INTEGER NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX web_errors_key ON web_errors(run_id, COALESCE(case_id, ''), error_key);
`
