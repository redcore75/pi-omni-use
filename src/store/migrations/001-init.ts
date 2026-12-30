/** 적용한 뒤에는 고치지 않는다. 바꿀 때는 다음 번호의 파일을 추가한다 */
export const init = `
CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  goal_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN (
    'RUNNING','VERIFYING','COMPACTING','RETRY_WAIT','WAIT_APPROVAL',
    'PAUSED','COMPLETED','CANCELLED','DEADLINE','FAILED')),
  state_reason TEXT,
  target_id TEXT NOT NULL,
  config_hash TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('local','docker')),
  data_root TEXT NOT NULL,
  physical_input INTEGER NOT NULL DEFAULT 0 CHECK (physical_input IN (0,1)),
  deadline_at INTEGER NOT NULL,
  max_actions INTEGER NOT NULL,
  action_count INTEGER NOT NULL DEFAULT 0,
  resume_streak INTEGER NOT NULL DEFAULT 0,
  no_progress_streak INTEGER NOT NULL DEFAULT 0,
  transient_retries INTEGER NOT NULL DEFAULT 0,
  lease_epoch INTEGER,
  verified_by TEXT CHECK (verified_by IN ('code','model','user')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER
) STRICT;

CREATE TABLE tasks (
  task_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES tasks(task_id),
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('TODO','DOING','DONE','BLOCKED')),
  goal_predicate TEXT,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE artifacts (
  artifact_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('image','tree','log','report')),
  relative_path TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  protected INTEGER NOT NULL DEFAULT 0 CHECK (protected IN (0,1)),
  retention_until INTEGER NOT NULL
) STRICT;

CREATE TABLE observations (
  observation_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  target_id TEXT NOT NULL,
  window_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('structure','visual')),
  revision INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  complete INTEGER NOT NULL CHECK (complete IN (0,1)),
  transform_json TEXT,
  artifact_id TEXT REFERENCES artifacts(artifact_id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (run_id, target_id, revision)
) STRICT;

CREATE TABLE actions (
  action_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  request_id TEXT NOT NULL UNIQUE,
  observation_id TEXT REFERENCES observations(observation_id),
  kind TEXT NOT NULL,
  target_json TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  input_redacted TEXT,
  status TEXT NOT NULL CHECK (status IN (
    'PREPARED','SENT','EXECUTED','VERIFIED','FAILED','ERROR','UNKNOWN')),
  delivery TEXT CHECK (delivery IN ('not_sent','verified','unverified','uncertain')),
  error_code TEXT,
  verified_observation_id TEXT REFERENCES observations(observation_id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX actions_run_status ON actions(run_id, status);

CREATE TABLE approvals (
  approval_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  action_hash TEXT NOT NULL,
  observation_id TEXT REFERENCES observations(observation_id),
  scope TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('PENDING','APPROVED','DENIED','EXPIRED')),
  expires_at INTEGER NOT NULL,
  used_by_action TEXT UNIQUE REFERENCES actions(action_id)
) STRICT;

CREATE TABLE checkpoints (
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  phase TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  outstanding_action TEXT REFERENCES actions(action_id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, seq)
) STRICT;

CREATE TABLE events (
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('debug','info','warn','error')),
  payload_redacted TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, seq)
) STRICT;

CREATE TABLE input_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  epoch INTEGER NOT NULL,
  holder_run_id TEXT REFERENCES runs(run_id) ON DELETE SET NULL,
  holder_pid INTEGER,
  expires_at INTEGER NOT NULL
) STRICT;

INSERT INTO input_lease (id, epoch, expires_at) VALUES (1, 0, 0);
`
