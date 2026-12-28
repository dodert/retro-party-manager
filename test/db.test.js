import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDb } from '../src/db.js';

test('a database from the first version is upgraded and keeps its data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'party-db-'));
  let db = openDb(dir);
  db.exec("DROP TABLE result_changes; ALTER TABLE players DROP COLUMN avatar; INSERT INTO parties (name, created_at) VALUES ('Old', '2026-12-27')");
  db.pragma('user_version = 1');
  db.close();

  db = openDb(dir);
  assert.equal(db.prepare('SELECT name FROM parties').pluck().get(), 'Old');
  assert.equal(db.prepare('SELECT COUNT(*) FROM result_changes').pluck().get(), 0);
  db.close();
  fs.rmSync(dir, { recursive: true });
});
