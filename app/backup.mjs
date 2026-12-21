import { mkdirSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const database = process.env.SYNC_DATABASE || '/data/sync.sqlite';
const backupDir = process.env.BACKUP_DIR || '/backups';
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const destination = resolve(backupDir, `${basename(database, '.sqlite')}-${stamp}.sqlite`);

mkdirSync(backupDir, { recursive: true });
const db = new DatabaseSync(database);
try {
  // SQLite produces a transactionally consistent standalone database file.
  db.exec(`VACUUM INTO '${destination.replace(/'/g, "''")}'`);
  console.log(destination);
} finally {
  db.close();
}
