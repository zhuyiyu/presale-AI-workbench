import { DatabaseSync } from 'node:sqlite';

export interface LegacyStateFixture {
  revision?: number;
  projects?: unknown[];
  tasks?: unknown[];
  events?: unknown[];
  notes?: unknown[];
  inbox?: unknown[];
  settings?: Record<string, unknown>;
  [key: string]: unknown;
}

export function createLegacyStateDb(initialState: LegacyStateFixture = {}): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(
    'CREATE TABLE app_state (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, data TEXT NOT NULL)'
  );
  const state: LegacyStateFixture = {
    revision: 1,
    projects: [],
    tasks: [],
    events: [],
    notes: [],
    inbox: [],
    settings: {},
    ...initialState,
  };
  db.prepare('INSERT INTO app_state (id, revision, data) VALUES (1, ?, ?)').run(
    Number(state.revision ?? 1),
    JSON.stringify(state)
  );
  return db;
}

export function readLegacyState(db: DatabaseSync): LegacyStateFixture {
  const row = db.prepare('SELECT data FROM app_state WHERE id = 1').get() as
    | { data: string }
    | undefined;
  return row ? (JSON.parse(row.data) as LegacyStateFixture) : {};
}
