export class Documents {
  constructor(db) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS document_versions (
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        markdown TEXT NOT NULL,
        PRIMARY KEY (project_id, task_id, version)
      )
    `);
  }

  _currentVersion(projectId, taskId) {
    const row = this.db
      .prepare(
        `SELECT version FROM document_versions
         WHERE project_id = ? AND task_id = ?
         ORDER BY version DESC LIMIT 1`
      )
      .get(projectId, taskId);
    return row ? row.version : 0;
  }

  save(projectId, taskId, markdown, baseVersion) {
    const task = taskId ?? '';
    const text = markdown ?? '';
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this._currentVersion(projectId, task);
      if (current !== baseVersion) {
        const error = new Error(
          `Version conflict: expected ${baseVersion}, current is ${current}`
        );
        error.status = 409;
        throw error;
      }
      const version = current + 1;
      this.db
        .prepare(
          `INSERT INTO document_versions (project_id, task_id, version, markdown)
           VALUES (?, ?, ?, ?)`
        )
        .run(projectId, task, version, text);
      this.db.exec('COMMIT');
      return { version, markdown: text };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  get(projectId, taskId) {
    const task = taskId ?? '';
    const row = this.db
      .prepare(
        `SELECT version, markdown FROM document_versions
         WHERE project_id = ? AND task_id = ?
         ORDER BY version DESC LIMIT 1`
      )
      .get(projectId, task);
    return row
      ? { version: row.version, markdown: row.markdown }
      : { version: 0, markdown: '' };
  }

  history(projectId, taskId) {
    const task = taskId ?? '';
    return this.db
      .prepare(
        `SELECT version, markdown FROM document_versions
         WHERE project_id = ? AND task_id = ?
         ORDER BY version DESC`
      )
      .all(projectId, task)
      .map(row => ({ version: row.version, markdown: row.markdown }));
  }
}
