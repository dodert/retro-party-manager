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
  // Players sort the games they want by preference, and the admin then selects the ones that are played.
  `
  ALTER TABLE parties ADD COLUMN status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('voting', 'open', 'closed'));
  UPDATE parties SET status = 'closed' WHERE is_open = 0;
  ALTER TABLE parties DROP COLUMN is_open;
  ALTER TABLE parties ADD COLUMN voting_ends_at TEXT;
  ALTER TABLE parties ADD COLUMN games_to_play INTEGER;
  ALTER TABLE games ADD COLUMN is_selected INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE votes (
    player_id INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    PRIMARY KEY (player_id, game_id)
  ) WITHOUT ROWID;
  CREATE INDEX votes_by_game ON votes (game_id);
  `,
  // The Telegram group of each party and what is posted in it. Without a language, the default one is used.
  `
  CREATE TABLE telegram (
    party_id INTEGER PRIMARY KEY REFERENCES parties(id) ON DELETE CASCADE,
    invite_link TEXT,
    lang TEXT,
    chat_id INTEGER,
    chat_title TEXT,
    topic_id INTEGER,
    notify_voting INTEGER NOT NULL DEFAULT 1,
    notify_records INTEGER NOT NULL DEFAULT 1,
    notify_leader INTEGER NOT NULL DEFAULT 1,
    notify_podium INTEGER NOT NULL DEFAULT 1,
    ranking_minutes INTEGER NOT NULL DEFAULT 60,
    last_ranking TEXT
  );
  INSERT INTO telegram (party_id) SELECT id FROM parties;
  `,
  // The ranking becomes a single message that is edited, instead of a new one from time to time.
  `
  ALTER TABLE telegram ADD COLUMN notify_ranking INTEGER NOT NULL DEFAULT 1;
  UPDATE telegram SET notify_ranking = 0 WHERE ranking_minutes = 0;
  ALTER TABLE telegram DROP COLUMN ranking_minutes;
  ALTER TABLE telegram DROP COLUMN last_ranking;
  ALTER TABLE telegram ADD COLUMN ranking_message_id INTEGER;
  ALTER TABLE telegram ADD COLUMN ranking_text TEXT;
  `,
  // Another message that is edited: who plays each game and their rank.
  `
  ALTER TABLE telegram ADD COLUMN notify_standings INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE telegram ADD COLUMN standings_message_id INTEGER;
  ALTER TABLE telegram ADD COLUMN standings_text TEXT;
  `,
  // The Telegram user name of each player, without the @, so that the admin can find them.
  `
  ALTER TABLE players ADD COLUMN telegram TEXT;
  `,
  // Whether the news mention the players by their Telegram user name.
  `
  ALTER TABLE telegram ADD COLUMN notify_mentions INTEGER NOT NULL DEFAULT 1;
  `,
  // Who has not played each game leaves the standings and gets its own message, also edited.
  `
  ALTER TABLE telegram ADD COLUMN notify_missing INTEGER NOT NULL DEFAULT 1;
  UPDATE telegram SET notify_missing = notify_standings;
  ALTER TABLE telegram ADD COLUMN missing_message_id INTEGER;
  ALTER TABLE telegram ADD COLUMN missing_text TEXT;
  `,
  // Parties created by an old image on a newer database have no Telegram settings.
  `
  INSERT OR IGNORE INTO telegram (party_id) SELECT id FROM parties;
  `,
];

const columnsOf = (db) => db.prepare(`
  SELECT t.name || '.' || c.name FROM sqlite_master t, pragma_table_info(t.name) c
  WHERE t.type = 'table' AND t.name NOT LIKE 'sqlite_%' ORDER BY 1
`).pluck().all().join();

// The first images wrote their own version on databases that a newer one had already upgraded.
// The tables tell which migrations were really applied, so that they are not run again.
function appliedVersion(db, version) {
  if (version === 0 || version === MIGRATIONS.length) return version;
  const columns = columnsOf(db);
  const reference = new Database(':memory:');
  try {
    for (const [i, sql] of MIGRATIONS.entries()) {
      reference.exec(sql);
      if (i + 1 >= version && columnsOf(reference) === columns) return i + 1;
    }
    return version;
  } finally {
    reference.close();
  }
}

export function openDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new Database(path.join(dataDir, 'party.db'));
  const version = db.pragma('user_version', { simple: true });
  if (version > MIGRATIONS.length) {
    db.close();
    throw new Error(`The database is from a newer version of the app (database ${version}, this app supports up to ${MIGRATIONS.length}). `
      + 'Update the image, or restore the backup made before updating. Nothing has been changed.');
  }
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.transaction(() => {
    MIGRATIONS.slice(appliedVersion(db, version)).forEach((sql) => db.exec(sql));
    db.pragma(`user_version = ${MIGRATIONS.length}`);
  })();
  return db;
}
