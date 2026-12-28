import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

// Each entry upgrades the schema by one version. Only ever append to this list.
const MIGRATIONS = [
  `
  CREATE TABLE parties (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    event_date TEXT,
    is_open INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE TABLE players (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    party_id INTEGER NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    code TEXT NOT NULL UNIQUE,
    token TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    UNIQUE (party_id, name)
  );
  CREATE TABLE games (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    party_id INTEGER NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    platform TEXT NOT NULL DEFAULT '',
    type TEXT NOT NULL CHECK (type IN ('points', 'position')),
    max_players INTEGER,
    created_at TEXT NOT NULL,
    UNIQUE (party_id, name)
  );
  CREATE TABLE matches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    number INTEGER NOT NULL,
    UNIQUE (game_id, number)
  );
  CREATE TABLE results (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    player_id INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    match_id INTEGER REFERENCES matches(id) ON DELETE CASCADE,
    value INTEGER NOT NULL CHECK (value >= 0),
    photo TEXT,
    created_at TEXT NOT NULL,
    corrected_at TEXT,
    UNIQUE (match_id, player_id)
  );
  CREATE INDEX results_by_game ON results (game_id);
  CREATE INDEX results_by_player ON results (player_id);
  CREATE TABLE sessions (
    id_hash TEXT PRIMARY KEY,
    player_id INTEGER REFERENCES players(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  `,
  `
  CREATE TABLE result_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    result_id INTEGER NOT NULL REFERENCES results(id) ON DELETE CASCADE,
    changed_by TEXT NOT NULL CHECK (changed_by IN ('player', 'admin')),
    old_value INTEGER NOT NULL,
    new_value INTEGER NOT NULL,
    old_match_number INTEGER,
    new_match_number INTEGER,
    photo_changed INTEGER NOT NULL DEFAULT 0,
    old_photo TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX result_changes_by_result ON result_changes (result_id);
  `,
  `
  ALTER TABLE players ADD COLUMN avatar TEXT;
  `,
  // Who plays each match, whether or not they have recorded their position yet.
  `
  CREATE TABLE match_players (
    match_id INTEGER NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    player_id INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    PRIMARY KEY (match_id, player_id)
  ) WITHOUT ROWID;
  CREATE INDEX match_players_by_player ON match_players (player_id);
  INSERT INTO match_players (match_id, player_id)
    SELECT match_id, player_id FROM results WHERE match_id IS NOT NULL;
  ALTER TABLE result_changes ADD COLUMN old_rivals TEXT;
  ALTER TABLE result_changes ADD COLUMN new_rivals TEXT;
  `,
];

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'party.db'));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.transaction(() => {
    const version = db.pragma('user_version', { simple: true });
    MIGRATIONS.slice(version).forEach((sql) => db.exec(sql));
    db.pragma(`user_version = ${MIGRATIONS.length}`);
  })();
  return db;
}
