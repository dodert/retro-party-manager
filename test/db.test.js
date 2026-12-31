import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { openDb } from '../src/db.js';

test('a database from the first version is upgraded and keeps its data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'party-db-'));
  let db = openDb(dir);
  db.exec(`
    DROP TABLE telegram;
    DROP TABLE votes;
    ALTER TABLE games DROP COLUMN is_selected;
    ALTER TABLE parties DROP COLUMN voting_ends_at;
    ALTER TABLE parties DROP COLUMN games_to_play;
    ALTER TABLE parties DROP COLUMN status;
    ALTER TABLE parties ADD COLUMN is_open INTEGER NOT NULL DEFAULT 1;
    DROP TABLE result_changes;
    DROP TABLE match_players;
    ALTER TABLE players DROP COLUMN avatar;
    ALTER TABLE players DROP COLUMN telegram;
    INSERT INTO parties (name, created_at) VALUES ('Old', '2026-12-27');
    INSERT INTO parties (name, is_open, created_at) VALUES ('Finished', 0, '2026-12-27');
    INSERT INTO players (party_id, name, code, token, created_at) VALUES (1, 'Ana', 'A', 'A', '2026-12-27');
    INSERT INTO games (party_id, name, type, created_at) VALUES (1, 'Smash Bros', 'position', '2026-12-27');
    INSERT INTO matches (game_id, number) VALUES (1, 1);
    INSERT INTO results (game_id, player_id, match_id, value, created_at) VALUES (1, 1, 1, 1, '2026-12-27');
  `);
  db.pragma('user_version = 1');
  db.close();

  db = openDb(dir);
  assert.deepEqual(db.prepare('SELECT name, status FROM parties ORDER BY id').raw().all(),
    [['Old', 'open'], ['Finished', 'closed']]);
  assert.equal(db.prepare('SELECT is_selected FROM games').pluck().get(), 1);
  assert.equal(db.prepare('SELECT COUNT(*) FROM telegram').pluck().get(), 2);
  assert.equal(db.prepare('SELECT COUNT(*) FROM result_changes').pluck().get(), 0);
  assert.deepEqual(db.prepare('SELECT * FROM match_players').all(), [{ match_id: 1, player_id: 1 }]);
  db.close();
  fs.rmSync(dir, { recursive: true });
});

test('a database whose version was lowered by an old image starts again and keeps its data', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'party-db-'));
  let db = openDb(dir);
  const latest = db.pragma('user_version', { simple: true });
  db.exec(`
    INSERT INTO parties (name, created_at) VALUES ('Connected', '2026-12-31'), ('From the old image', '2026-12-31');
    INSERT INTO telegram (party_id, chat_title) VALUES (1, 'Friends');
  `);
  db.pragma('user_version = 5');
  db.close();

  db = openDb(dir);
  assert.equal(db.pragma('user_version', { simple: true }), latest);
  assert.deepEqual(db.prepare('SELECT party_id, chat_title FROM telegram ORDER BY party_id').raw().all(),
    [[1, 'Friends'], [2, null]]);
  db.close();
  fs.rmSync(dir, { recursive: true });
});

test('a database from a newer version is rejected and left as it was', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'party-db-'));
  let db = openDb(dir);
  const newer = db.pragma('user_version', { simple: true }) + 1;
  db.pragma(`user_version = ${newer}`);
  db.close();

  assert.throws(() => openDb(dir), /newer version of the app/);
  db = new Database(path.join(dir, 'party.db'));
  assert.equal(db.pragma('user_version', { simple: true }), newer);
  db.close();
  fs.rmSync(dir, { recursive: true });
});
