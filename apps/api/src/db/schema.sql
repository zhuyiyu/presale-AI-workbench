-- Personal Workbench V3.0 Relational Schema (Node 22 node:sqlite, WAL mode)
-- 19 core tables + indexes + last-super-admin protection triggers

-- 1. users
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  username TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('super_admin', 'admin', 'member', 'guest')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  module_flags_json TEXT NOT NULL DEFAULT '{"calendar":true,"news":true,"learning":true,"apps":true}',
  ai_policy_json TEXT NOT NULL DEFAULT '{"chat":true,"directWrite":false,"hostMemory":false,"hostDocs":false,"dailyLimit":100,"allowedModels":[]}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Protect the last active super_admin at DB level (update & delete)
CREATE TRIGGER IF NOT EXISTS trg_protect_last_super_admin_update
BEFORE UPDATE ON users
WHEN OLD.role = 'super_admin' AND OLD.status = 'active'
  AND (NEW.role != 'super_admin' OR NEW.status != 'active')
  AND (SELECT COUNT(*) FROM users WHERE role = 'super_admin' AND status = 'active' AND id != OLD.id) = 0
BEGIN
  SELECT RAISE(ABORT, 'LAST_SUPER_ADMIN_PROTECTED');
END;

CREATE TRIGGER IF NOT EXISTS trg_protect_last_super_admin_delete
BEFORE DELETE ON users
WHEN OLD.role = 'super_admin' AND OLD.status = 'active'
  AND (SELECT COUNT(*) FROM users WHERE role = 'super_admin' AND status = 'active' AND id != OLD.id) = 0
BEGIN
  SELECT RAISE(ABORT, 'LAST_SUPER_ADMIN_PROTECTED');
END;

-- 2. sessions
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

-- 3. api_tokens
CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  scopes_json TEXT NOT NULL DEFAULT '["agent:read"]',
  allow_direct_write INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);

-- 4. projects
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  client TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT '通用项目',
  stage TEXT NOT NULL DEFAULT '进行中',
  status TEXT NOT NULL DEFAULT 'active',
  priority TEXT NOT NULL DEFAULT '中',
  risk TEXT NOT NULL DEFAULT '低',
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'shared')),
  ai_scope_policy TEXT NOT NULL DEFAULT 'normal' CHECK (ai_scope_policy IN ('normal', 'isolated')),
  modules_json TEXT NOT NULL DEFAULT '[]',
  progress_summary TEXT NOT NULL DEFAULT '',
  next_step TEXT NOT NULL DEFAULT '',
  due_date TEXT NOT NULL DEFAULT '',
  extra_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_id, status);

-- 5. project_members
CREATE TABLE IF NOT EXISTS project_members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  added_at TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_project_members_user ON project_members(user_id);

-- 6. tasks
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  module TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo',
  priority TEXT NOT NULL DEFAULT '中',
  due_date TEXT NOT NULL DEFAULT '',
  follow_up_date TEXT NOT NULL DEFAULT '',
  waiting_for TEXT NOT NULL DEFAULT '',
  wait_contact TEXT NOT NULL DEFAULT '',
  wait_contact_role TEXT NOT NULL DEFAULT 'other',
  follow_up_count INTEGER NOT NULL DEFAULT 0,
  last_followed_up_at TEXT NOT NULL DEFAULT '',
  estimated_minutes INTEGER NOT NULL DEFAULT 0,
  scheduled_date TEXT NOT NULL DEFAULT '',
  scheduled_start TEXT NOT NULL DEFAULT '',
  scheduled_end TEXT NOT NULL DEFAULT '',
  pinned_top3_date TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  external_ref_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 1,
  completed_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_owner_status_due ON tasks(owner_id, status, due_date);
CREATE INDEX IF NOT EXISTS idx_tasks_owner_scheduled ON tasks(owner_id, scheduled_date);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);

-- 7. events
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  start_time TEXT NOT NULL DEFAULT '',
  end_time TEXT NOT NULL DEFAULT '',
  all_day INTEGER NOT NULL DEFAULT 0,
  category TEXT NOT NULL DEFAULT 'work',
  location TEXT NOT NULL DEFAULT '',
  meeting_url TEXT NOT NULL DEFAULT '',
  rrule TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  external_uid TEXT NOT NULL DEFAULT '',
  read_only INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_owner_dates ON events(owner_id, start_date, end_date);
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_external_uid
  ON events(owner_id, source, external_uid)
  WHERE external_uid != '';

-- 8. notes
CREATE TABLE IF NOT EXISTS notes (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  category TEXT NOT NULL DEFAULT '其他',
  content TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_notes_owner_project ON notes(owner_id, project_id, created_at);

-- 9. document_versions
CREATE TABLE IF NOT EXISTS document_versions (
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL,
  markdown TEXT NOT NULL,
  updated_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_id, project_id, task_id, version)
);
CREATE INDEX IF NOT EXISTS idx_doc_versions_lookup ON document_versions(owner_id, project_id, task_id, version DESC);

-- 10. chat_messages
CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_user_scope ON chat_messages(user_id, scope_id, id);

-- 11. inbox_suggestions
CREATE TABLE IF NOT EXISTS inbox_suggestions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT,
  action_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'ignored', 'undone')),
  source_json TEXT NOT NULL DEFAULT '{}',
  payload_json TEXT NOT NULL DEFAULT '{}',
  summary_zh TEXT NOT NULL DEFAULT '',
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inbox_user_status ON inbox_suggestions(user_id, status, created_at);

-- 12. change_batches
CREATE TABLE IF NOT EXISTS change_batches (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  project_id TEXT,
  action_name TEXT NOT NULL,
  via TEXT NOT NULL DEFAULT 'web',
  entries_json TEXT NOT NULL,
  summary_zh TEXT NOT NULL DEFAULT '',
  undone INTEGER NOT NULL DEFAULT 0,
  undone_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_change_batches_user ON change_batches(user_id, created_at);

-- 13. idempotency_keys
CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  action_name TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, idempotency_key)
);

-- 14. audit_logs
CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  actor_id TEXT NOT NULL,
  via TEXT NOT NULL,
  action_name TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id TEXT NOT NULL DEFAULT '',
  ok INTEGER NOT NULL DEFAULT 1,
  summary_zh TEXT NOT NULL DEFAULT '',
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_actor_time ON audit_logs(actor_id, created_at);

-- 15. user_settings
CREATE TABLE IF NOT EXISTS user_settings (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  setting_key TEXT NOT NULL,
  value_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, setting_key)
);

-- 16. connector_configs
CREATE TABLE IF NOT EXISTS connector_configs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 0,
  last_sync_at TEXT NOT NULL DEFAULT '',
  last_status TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  UNIQUE (user_id, kind)
);

-- 17. news_items
CREATE TABLE IF NOT EXISTS news_items (
  id TEXT PRIMARY KEY,
  data_json TEXT NOT NULL,
  ai_cache_json TEXT NOT NULL DEFAULT '{}',
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

-- 18. news_user_states
CREATE TABLE IF NOT EXISTS news_user_states (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL REFERENCES news_items(id) ON DELETE CASCADE,
  state_json TEXT NOT NULL DEFAULT '{}',
  chat_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, item_id)
);

-- 19. learning_days
CREATE TABLE IF NOT EXISTS learning_days (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  article_json TEXT,
  progress_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT '',
  lease TEXT,
  expires INTEGER,
  PRIMARY KEY (user_id, day)
);

-- 20. captures (V3.1 Quick Capture / Brain Dump)
CREATE TABLE IF NOT EXISTS captures (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'web' CHECK (source IN ('web', 'widget', 'voice', 'cli', 'hotkey')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'triaged', 'archived')),
  attachments_json TEXT NOT NULL DEFAULT '[]',
  ai_suggestion_id TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_captures_owner_status
  ON captures(owner_id, status, created_at DESC);

-- 21. ai_jobs (V3.1 Async AI Task Lifecycle & Heartbeat Tracking)
CREATE TABLE IF NOT EXISTS ai_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat', 'capture_triage', 'review_generate')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
  stage TEXT NOT NULL DEFAULT 'queued',
  detail TEXT NOT NULL DEFAULT '',
  round INTEGER NOT NULL DEFAULT 1,
  user_message_id INTEGER,
  assistant_message_id INTEGER,
  result_json TEXT,
  error_code TEXT NOT NULL DEFAULT '',
  error_message TEXT NOT NULL DEFAULT '',
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  last_heartbeat_at INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_ai_jobs_user_scope_status
  ON ai_jobs(user_id, scope_id, status, started_at DESC);
