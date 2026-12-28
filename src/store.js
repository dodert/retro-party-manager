import crypto from 'node:crypto';
import { isAvatar } from './avatars.js';
import { UserError, notFound } from './errors.js';
import { findConflicts, rankGame, rankOverall } from './ranking.js';
import { SAMPLE_GAMES } from './sample-games.js';

// No 0/O/Q, 1/I/L or U: easy to read aloud and to type on a phone.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPRSTVWXYZ';
const CODE_LENGTH = 8;
const MAX_NAME_LENGTH = 60;
const MAX_POINTS = 1e15;
export const MAX_TEST_PLAYERS = 50;

const now = () => new Date().toISOString();
const newToken = () => crypto.randomBytes(18).toString('base64url');
const newCode = () =>
  Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');

/** Once the admin corrects a result, its player can no longer change it. */
export const isLocked = (result) => Boolean(result.corrected_at) && result.last_changed_by !== 'player';

export const normalizeCode = (input) => String(input ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function cleanName(input) {
  const name = String(input ?? '').trim().replace(/\s+/g, ' ');
  if (!name) throw new UserError('Enter a name.');
  if (name.length > MAX_NAME_LENGTH) {
    throw new UserError('Use at most {max} characters for the name.', { params: { max: MAX_NAME_LENGTH } });
  }
  return name;
}

function cleanDate(input) {
  const date = String(input ?? '').trim();
  if (!date) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) {
    throw new UserError('The date is not valid.');
  }
  return date;
}

/** Accepts plain digits or thousands separators: 15000, 15.000, 15 000. */
export function parsePoints(input) {
  const text = String(input ?? '').trim();
  if (!/^(\d+|\d{1,3}([., ]\d{3})+)$/.test(text)) {
    throw new UserError('Enter the score using only numbers, for example 15000.');
  }
  const value = Number(text.replace(/\D/g, ''));
  if (value > MAX_POINTS) throw new UserError('The score is too large.');
  return value;
}

function onDuplicateName(message, name, fn) {
  try {
    return fn();
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') throw new UserError(message, { params: { name } });
    throw err;
  }
}

export function createStore(db) {
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const tx = (fn) => (...args) => db.transaction(fn).immediate(...args);
  const must = (row) => {
    if (!row) throw notFound();
    return row;
  };

  const RESULT_SELECT = `
    SELECT r.*, m.number AS match_number, p.name AS player_name, g.name AS game_name,
           g.type AS game_type, g.party_id,
           (SELECT changed_by FROM result_changes c WHERE c.result_id = r.id ORDER BY c.id DESC LIMIT 1) AS last_changed_by
    FROM results r
    JOIN players p ON p.id = r.player_id
    JOIN games g ON g.id = r.game_id
    LEFT JOIN matches m ON m.id = r.match_id`;

  // Parties

  const listParties = () =>
    all(`SELECT p.*,
           (SELECT COUNT(*) FROM players WHERE party_id = p.id) AS player_count,
           (SELECT COUNT(*) FROM games WHERE party_id = p.id) AS game_count
         FROM parties p ORDER BY COALESCE(event_date, created_at) DESC, id DESC`);
  const getParty = (id) => must(get('SELECT * FROM parties WHERE id = ?', id));

  const createParty = tx(({ name, date, copyFrom, copyPlayers, copyGames }) => {
    const { lastInsertRowid: partyId } = run(
      'INSERT INTO parties (name, event_date, created_at) VALUES (?, ?, ?)',
      cleanName(name), cleanDate(date), now(),
    );
    if (copyFrom) {
      const source = getParty(copyFrom);
      if (copyPlayers) listPlayers(source.id).forEach((p) => insertPlayer(partyId, p.name, p.avatar));
      if (copyGames) {
        run(`INSERT INTO games (party_id, name, platform, type, max_players, created_at)
             SELECT ?, name, platform, type, max_players, ? FROM games WHERE party_id = ? ORDER BY id`,
        partyId, now(), source.id);
      }
    }
    return Number(partyId);
  });

  const updateParty = (id, { name, date, isOpen }) =>
    run('UPDATE parties SET name = ?, event_date = ?, is_open = ? WHERE id = ?',
      cleanName(name), cleanDate(date), isOpen ? 1 : 0, id);

  // Deletions return the photo files that are no longer referenced.
  const deleteParty = tx((id) => {
    const photos = photosWhere('g.party_id = ?', id);
    run('DELETE FROM parties WHERE id = ?', id);
    return photos;
  });

  // Includes the replaced photos that the change history keeps.
  const photosWhere = (condition, id) =>
    ['SELECT r.photo FROM results r', 'SELECT c.old_photo FROM result_changes c JOIN results r ON r.id = c.result_id']
      .flatMap((select) => db.prepare(`${select} JOIN games g ON g.id = r.game_id WHERE ${condition}`).pluck().all(id))
      .filter(Boolean);

  // Players

  const listPlayers = (partyId) =>
    all('SELECT * FROM players WHERE party_id = ? ORDER BY name', partyId);
  const getPlayer = (id) => must(get('SELECT * FROM players WHERE id = ?', id));
  const findPlayerByToken = (token) => get('SELECT * FROM players WHERE token = ?', token);
  const findPlayerByCode = (code) => get('SELECT * FROM players WHERE code = ?', normalizeCode(code));

  const insertPlayer = (partyId, name, avatar = null) =>
    run('INSERT INTO players (party_id, name, avatar, code, token, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      partyId, name, avatar, newCode(), newToken(), now());

  const addPlayers = tx((partyId, text) => {
    const names = String(text ?? '').split(/\r?\n/).filter((line) => line.trim())
      .map((line) => cleanName(line));
    if (!names.length) throw new UserError('Enter at least one name.');
    for (const name of names) {
      onDuplicateName('There is already a player called {name}. Nobody has been added.', name, () =>
        insertPlayer(partyId, name));
    }
    return names.length;
  });

  const renamePlayer = (id, input) => {
    const name = cleanName(input);
    onDuplicateName('There is already a player called {name}.', name, () =>
      run('UPDATE players SET name = ? WHERE id = ?', name, id));
  };

  const setAvatar = (id, avatar) => {
    if (!isAvatar(avatar)) throw new UserError('Choose an avatar.');
    run('UPDATE players SET avatar = ? WHERE id = ?', avatar, id);
  };

  /** New link and code. The old ones stop working and open sessions are closed. */
  const regenerateAccess = tx((id) => {
    run('UPDATE players SET code = ?, token = ? WHERE id = ?', newCode(), newToken(), id);
    run('DELETE FROM sessions WHERE player_id = ?', id);
  });

  const deletePlayer = tx((id) => {
    const photos = photosWhere('r.player_id = ?', id);
    run('DELETE FROM players WHERE id = ?', id);
    deleteEmptyMatches();
    return photos;
  });

  // Games

  const listGames = (partyId) => all('SELECT * FROM games WHERE party_id = ? ORDER BY name', partyId);
  const getGame = (id) => must(get('SELECT * FROM games WHERE id = ?', id));

  function cleanGame({ name, platform, type, maxPlayers }) {
    if (!['points', 'position'].includes(type)) throw new UserError('Choose the type of game.');
    let max = null;
    if (type === 'position' && String(maxPlayers ?? '').trim()) {
      max = Number(maxPlayers);
      if (!Number.isInteger(max) || max < 2 || max > 99) {
        throw new UserError('Positions per match must be a number between 2 and 99.');
      }
    }
    return {
      name: cleanName(name),
      platform: String(platform ?? '').trim().slice(0, MAX_NAME_LENGTH),
      type,
      max,
    };
  }

  const createGame = (partyId, input) => {
    const g = cleanGame(input);
    onDuplicateName('There is already a game called {name}.', g.name, () =>
      run('INSERT INTO games (party_id, name, platform, type, max_players, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        partyId, g.name, g.platform, g.type, g.max, now()));
  };

  const updateGame = tx((id, input) => {
    const g = cleanGame(input);
    if (g.type !== getGame(id).type && get('SELECT 1 FROM results WHERE game_id = ?', id)) {
      throw new UserError('The type of a game that already has results cannot be changed.');
    }
    onDuplicateName('There is already a game called {name}.', g.name, () =>
      run('UPDATE games SET name = ?, platform = ?, type = ?, max_players = ? WHERE id = ?',
        g.name, g.platform, g.type, g.max, id));
  });

  const deleteGame = tx((id) => {
    const photos = photosWhere('g.id = ?', id);
    run('DELETE FROM games WHERE id = ?', id);
    return photos;
  });

  // Test data

  function cleanCount(input, max) {
    const count = Number(input);
    if (!Number.isInteger(count) || count < 0 || count > max) {
      throw new UserError('Enter a number between 0 and {max}.', { params: { max } });
    }
    return count;
  }

  /** Adds sample games and numbered players, skipping the names the party already has. */
  const addTestData = tx((partyId, { games, players, playerName }) => {
    const gameCount = cleanCount(games, SAMPLE_GAMES.length);
    const playerCount = cleanCount(players, MAX_TEST_PLAYERS);
    const lowerNames = (rows) => new Set(rows.map((row) => row.name.toLowerCase()));

    const takenGames = lowerNames(listGames(partyId));
    const newGames = SAMPLE_GAMES.filter((g) => !takenGames.has(g.name.toLowerCase())).slice(0, gameCount);
    newGames.forEach((game) => createGame(partyId, game));

    const takenPlayers = lowerNames(listPlayers(partyId));
    for (let number = 1, added = 0; added < playerCount; number++) {
      const name = playerName(number);
      if (takenPlayers.has(name.toLowerCase())) continue;
      insertPlayer(partyId, name);
      added++;
    }
    return { games: newGames.length, players: playerCount };
  });

  // Results

  const listResults = (partyId) =>
    all(`${RESULT_SELECT} WHERE g.party_id = ? ORDER BY r.created_at DESC, r.id DESC`, partyId);
  const getResult = (id) => must(get(`${RESULT_SELECT} WHERE r.id = ?`, id));

  const positionLimit = (game) =>
    game.max_players ?? Math.max(2, get('SELECT COUNT(*) AS n FROM players WHERE party_id = ?', game.party_id).n);

  /** Matches of a game, newest first, with who has already noted a position. */
  function listMatches(game) {
    const results = all(`${RESULT_SELECT} WHERE r.game_id = ? ORDER BY r.value, p.name`, game.id);
    return all('SELECT * FROM matches WHERE game_id = ? ORDER BY number DESC', game.id).map((match) => {
      const entries = results.filter((r) => r.match_id === match.id);
      return { ...match, entries, isFull: entries.length >= positionLimit(game) };
    });
  }

  /** `current` stays valid even if the game has fewer positions now than when it was recorded. */
  function parseValue(game, input, current = null) {
    if (game.type === 'points') return parsePoints(input);
    const value = Number(input);
    if (value === current) return value;
    const limit = positionLimit(game);
    if (!Number.isInteger(value) || value < 1 || value > limit) {
      throw new UserError('Choose a position between 1 and {limit}.', { params: { limit } });
    }
    return value;
  }

  function resolveMatch(game, choice, playerId) {
    if (game.type === 'points') return null;
    if (choice === 'new') {
      const { next } = get('SELECT COALESCE(MAX(number), 0) + 1 AS next FROM matches WHERE game_id = ?', game.id);
      return Number(run('INSERT INTO matches (game_id, number) VALUES (?, ?)', game.id, next).lastInsertRowid);
    }
    const match = listMatches(game).find((m) => m.id === Number(choice));
    if (!match) throw new UserError('Choose the match.');
    if (match.entries.some((r) => r.player_id === playerId)) {
      throw new UserError('This player already has a position in match {number}.', { params: { number: match.number } });
    }
    if (match.isFull) throw new UserError('Match {number} is already full.', { params: { number: match.number } });
    return match.id;
  }

  const addResult = tx(({ game, player, value, match, photo = null }) => {
    if (player.party_id !== game.party_id) throw notFound();
    const parsed = parseValue(game, value);
    const matchId = resolveMatch(game, match, player.id);
    return Number(run(
      'INSERT INTO results (game_id, player_id, match_id, value, photo, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      game.id, player.id, matchId, parsed, photo, now(),
    ).lastInsertRowid);
  });

  /** Changes a result and records the change. `changedBy` is 'player' or 'admin'. */
  const correctResult = tx((id, { value, match, photo = null }, changedBy) => {
    const result = getResult(id);
    if (changedBy === 'player' && isLocked(result)) {
      throw new UserError('The party organiser has corrected this result, so you can no longer change it.');
    }
    const game = getGame(result.game_id);
    const parsed = parseValue(game, value, result.value);
    const keepsMatch = game.type === 'points' || Number(match) === result.match_id;
    const matchId = keepsMatch ? result.match_id : resolveMatch(game, match, result.player_id);
    if (parsed === result.value && matchId === result.match_id && !photo) return;

    const time = now();
    run('UPDATE results SET value = ?, match_id = ?, photo = ?, corrected_at = ? WHERE id = ?',
      parsed, matchId, photo ?? result.photo, time, id);
    run(`INSERT INTO result_changes (result_id, changed_by, old_value, new_value, old_match_number, new_match_number,
           photo_changed, old_photo, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, changedBy, result.value, parsed, result.match_number, getResult(id).match_number,
    photo ? 1 : 0, photo ? result.photo : null, time);
    deleteEmptyMatches();
  });

  const listChanges = (resultId) =>
    all('SELECT * FROM result_changes WHERE result_id = ? ORDER BY id DESC', resultId);
  const getChange = (id) => must(get('SELECT * FROM result_changes WHERE id = ?', id));

  const deleteResult = tx((id) => {
    const photos = photosWhere('r.id = ?', id);
    run('DELETE FROM results WHERE id = ?', id);
    deleteEmptyMatches();
    return photos;
  });

  const deleteEmptyMatches = () =>
    run('DELETE FROM matches WHERE id NOT IN (SELECT match_id FROM results WHERE match_id IS NOT NULL)');

  /** Everything needed to show the state of a party: rankings and conflicts. */
  function partySummary(partyId) {
    const players = listPlayers(partyId);
    const games = listGames(partyId);
    const results = listResults(partyId);
    const gameRankings = games.map((game) => ({ game, rows: rankGame(game, players, results) }));
    return {
      players,
      games,
      results,
      gameRankings,
      overall: rankOverall(players, gameRankings.map((g) => g.rows)),
      conflicts: findConflicts(results),
    };
  }

  return {
    listParties, getParty, createParty, updateParty, deleteParty,
    listPlayers, getPlayer, findPlayerByToken, findPlayerByCode, addPlayers, renamePlayer, setAvatar,
    regenerateAccess, deletePlayer,
    listGames, getGame, createGame, updateGame, deleteGame,
    addTestData,
    getResult, listMatches, positionLimit, addResult, correctResult, listChanges, getChange, deleteResult,
    partySummary,
  };
}
