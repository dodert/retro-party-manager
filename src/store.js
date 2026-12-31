import crypto from 'node:crypto';
import { isAvatar } from './avatars.js';
import { UserError, notFound } from './errors.js';
import { LANGUAGES, translators } from './i18n.js';
import { findConflicts, findUnconfirmed, rankGame, rankOverall, votePoints } from './ranking.js';
import { SAMPLE_GAMES } from './sample-games.js';

// No 0/O/Q, 1/I/L or U: easy to read aloud and to type on a phone.
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPRSTVWXYZ';
const CODE_LENGTH = 8;
const MAX_NAME_LENGTH = 60;
const MAX_POINTS = 1e15;
export const MAX_TEST_PLAYERS = 50;
export const MAX_TEST_RESULTS = 500;

const now = () => new Date().toISOString();
const pick = (items) => items[crypto.randomInt(items.length)];
const newToken = () => crypto.randomBytes(18).toString('base64url');
const newCode = () =>
  Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');

/** Once the admin corrects a result, its player can no longer change it. */
export const isLocked = (result) => Boolean(result.corrected_at) && result.last_changed_by !== 'player';

/** Voting ends by itself at its deadline. The party stays in this status until the admin selects the games. */
export const isVotingOpen = (party) => party.status === 'voting' && party.voting_ends_at > now();

export function statusLabel(party) {
  if (party.status === 'voting') return isVotingOpen(party) ? 'Voting open' : 'Voting ended';
  return party.status === 'open' ? 'Open' : 'Closed';
}

export const testPlayerName = ({ t }, number) => t('Test player {number}', { number });

/** Only the name tells them apart, in any language, so a renamed test player counts as a real one. */
const isTestPlayer = ({ name }) =>
  Object.values(translators).some((translator) => name === testPlayerName(translator, name.match(/\d+/)?.[0]));

/** A Telegram user name as people write it: ana_85, @ana_85 or https://t.me/ana_85. Also used by the form. */
export const TELEGRAM_USER_PATTERN = String.raw`\s*(?:@|(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/)?([A-Za-z][A-Za-z0-9_]{3,31})\/?\s*`;

function cleanTelegramUser(input) {
  const text = String(input ?? '');
  if (!text.trim()) return null;
  const match = text.match(new RegExp(`^${TELEGRAM_USER_PATTERN}$`));
  if (!match) throw new UserError('That is not a Telegram user name. It looks like @ana_85.');
  return match[1];
}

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

/** Reads a date and time as typed in a form, in the time zone of the server. */
function cleanDeadline(input) {
  const text = String(input ?? '').trim();
  if (!text) throw new UserError('Choose when voting ends.');
  const deadline = new Date(text);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(text) || Number.isNaN(deadline.getTime())) {
    throw new UserError('The date is not valid.');
  }
  return deadline.toISOString();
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
           (SELECT changed_by FROM result_changes c WHERE c.result_id = r.id ORDER BY c.id DESC LIMIT 1) AS last_changed_by,
           (SELECT json_group_array(name) FROM (
              SELECT rp.name FROM match_players mp JOIN players rp ON rp.id = mp.player_id
              WHERE mp.match_id = r.match_id AND mp.player_id <> r.player_id ORDER BY rp.name)) AS rivals
    FROM results r
    JOIN players p ON p.id = r.player_id
    JOIN games g ON g.id = r.game_id
    LEFT JOIN matches m ON m.id = r.match_id`;
  const parseRivals = (result) => ({ ...result, rivals: JSON.parse(result.rivals) });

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
    run('INSERT INTO telegram (party_id) VALUES (?)', partyId);
    if (copyFrom) {
      const source = getParty(copyFrom);
      if (copyPlayers) listPlayers(source.id).forEach((p) => insertPlayer(partyId, p.name, p));
      if (copyGames) {
        run(`INSERT INTO games (party_id, name, platform, type, max_players, created_at)
             SELECT ?, name, platform, type, max_players, ? FROM games WHERE party_id = ? ORDER BY id`,
        partyId, now(), source.id);
      }
    }
    return Number(partyId);
  });

  /** The deadline and the number of games are only read, and required, when the status is 'voting'. */
  const updateParty = tx((id, { name, date, status, votingEndsAt, gamesToPlay }) => {
    if (!['voting', 'open', 'closed'].includes(status)) throw new UserError('Choose the status of the party.');
    const party = getParty(id);
    let deadline = party.voting_ends_at;
    let gameCount = party.games_to_play;
    if (status === 'voting') {
      deadline = cleanDeadline(votingEndsAt);
      const isUnchanged = party.status === 'voting' && deadline === party.voting_ends_at;
      if (!isUnchanged && deadline <= now()) throw new UserError('Voting must end in the future.');
      gameCount = Number(gamesToPlay);
      if (!Number.isInteger(gameCount) || gameCount < 1 || gameCount > 99) {
        throw new UserError('The number of games to play must be between 1 and 99.');
      }
    }
    run('UPDATE parties SET name = ?, event_date = ?, status = ?, voting_ends_at = ?, games_to_play = ? WHERE id = ?',
      cleanName(name), cleanDate(date), status, deadline, gameCount, id);
  });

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

  const insertPlayer = (partyId, name, { avatar = null, telegram = null, telegram_id: telegramId = null } = {}) =>
    run('INSERT INTO players (party_id, name, avatar, telegram, telegram_id, code, token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      partyId, name, avatar, telegram, telegramId, newCode(), newToken(), now());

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

  /** An empty name removes it. */
  const setTelegramUser = (id, input) =>
    run('UPDATE players SET telegram = ? WHERE id = ?', cleanTelegramUser(input), id);

  /** Keeps the user name that the player already had. Returns the player, or undefined if they were deleted. */
  const connectTelegramAccount = (id, { accountId, userName = null }) =>
    get('UPDATE players SET telegram_id = ?, telegram = COALESCE(telegram, ?) WHERE id = ? RETURNING *', accountId, userName, id);
  const disconnectTelegramAccount = (id) => run('UPDATE players SET telegram_id = NULL WHERE id = ?', id);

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

  // Voting

  /** Games a player has voted for, from the most to the least wanted. */
  const listVotes = (playerId) =>
    db.prepare('SELECT game_id FROM votes WHERE player_id = ? ORDER BY position').pluck().all(playerId);

  /** Replaces the votes of a player with these games, the most wanted first. An empty list withdraws them. */
  const setVotes = tx((player, gameIds) => {
    if (!isVotingOpen(getParty(player.party_id))) throw new UserError('Voting has ended.');
    const partyGames = new Set(listGames(player.party_id).map((g) => g.id));
    if (gameIds.some((id) => !partyGames.has(id))) throw new UserError('One of the games is no longer in the party. Vote again.');
    run('DELETE FROM votes WHERE player_id = ?', player.id);
    gameIds.forEach((id, i) =>
      run('INSERT INTO votes (player_id, game_id, position) VALUES (?, ?, ?)', player.id, id, i + 1));
  });

  /** Every game of the party with its points and who has voted for it, best first, and who has not voted. */
  function votingSummary(partyId) {
    const games = listGames(partyId);
    const ballots = listPlayers(partyId).map((player) => ({ player, gameIds: listVotes(player.id) }));
    const withResults = new Set(db.prepare('SELECT DISTINCT game_id FROM results').pluck().all());
    const tally = games.map((game) => {
      const voters = ballots.filter((b) => b.gameIds.includes(game.id))
        .map((b) => ({ name: b.player.name, position: b.gameIds.indexOf(game.id) + 1 }))
        .sort((a, b) => a.position - b.position);
      return {
        game,
        voters,
        points: voters.reduce((sum, voter) => sum + votePoints(voter.position, games.length), 0),
        hasResults: withResults.has(game.id),
      };
    });
    // The sort is stable, so ties stay in alphabetical order.
    tally.sort((a, b) => b.points - a.points);
    const { games_to_play: count } = getParty(partyId);
    const [last, next] = [tally[count - 1], tally[count]];
    const isTied = next && last.points === next.points && tally[0].points > 0;
    return {
      tally,
      // The votes do not decide which of these games is the last one to be played.
      tiedAtCut: isTied ? tally.filter((row) => row.points === last.points).map((row) => row.game) : [],
      missingVoters: ballots.filter((b) => !b.gameIds.length).map((b) => b.player),
    };
  }

  /**
   * Sets which games are played; the rest are hidden from players and rankings. Games with results
   * always stay. If the party was voting, it opens for results.
   */
  const selectGames = tx((partyId, input) => {
    const chosen = new Set([input].flat().filter(Boolean).map(Number));
    const games = votingSummary(partyId).tally.map(({ game, hasResults }) =>
      ({ id: game.id, isSelected: hasResults || chosen.has(game.id) }));
    if (!games.some((g) => g.isSelected)) throw new UserError('Choose at least one game.');
    games.forEach((g) => run('UPDATE games SET is_selected = ? WHERE id = ?', g.isSelected ? 1 : 0, g.id));
    run("UPDATE parties SET status = 'open' WHERE id = ? AND status = 'voting'", partyId);
  });

  // Telegram

  const findTelegram = (partyId) => get('SELECT * FROM telegram WHERE party_id = ?', partyId);

  /** Parties whose group shows a board: the ranking, the standings of the games or who is missing in them. */
  const listTelegramBoards = () =>
    all('SELECT * FROM telegram WHERE chat_id IS NOT NULL AND (notify_ranking = 1 OR notify_standings = 1 OR notify_missing = 1)');

  const setInviteLink = (partyId, link) =>
    run('UPDATE telegram SET invite_link = ? WHERE party_id = ?', link, partyId);

  const updateTelegramGroup = tx((partyId, { inviteLink, lang }) => {
    const link = String(inviteLink ?? '').trim();
    if (link && !/^https:\/\/(t|telegram)\.me\/[\w+/-]{1,100}$/.test(link)) {
      throw new UserError('Paste the invitation link of the group. It starts with https://t.me/.');
    }
    if (!Object.hasOwn(LANGUAGES, lang)) throw new UserError('Choose a language.');
    setInviteLink(partyId, link || null);
    run('UPDATE telegram SET lang = ? WHERE party_id = ?', lang, partyId);
  });

  const updateTelegramNews = (partyId, { voting, records, leader, podium, ranking, standings, missing, mentions }) =>
    run(`UPDATE telegram SET notify_voting = ?, notify_records = ?, notify_leader = ?, notify_podium = ?, notify_ranking = ?,
           notify_standings = ?, notify_missing = ?, notify_mentions = ?
         WHERE party_id = ?`, ...[voting, records, leader, podium, ranking, standings, missing, mentions].map((choice) => (choice ? 1 : 0)), partyId);

  const connectTelegram = (partyId, { chatId, title, topicId }) =>
    run(`UPDATE telegram SET chat_id = ?, chat_title = ?, topic_id = ?,
           ranking_message_id = NULL, ranking_text = NULL, standings_message_id = NULL, standings_text = NULL,
           missing_message_id = NULL, missing_text = NULL
         WHERE party_id = ?`, chatId, title, topicId, partyId);
  /** The link goes too, because it belongs to the group. */
  const disconnectTelegram = tx((partyId) => {
    connectTelegram(partyId, { chatId: null, title: null, topicId: null });
    setInviteLink(partyId, null);
  });
  /** Board names become part of the SQL, so only the known ones are accepted. */
  const checkBoard = (board) => {
    if (!['ranking', 'standings', 'missing'].includes(board)) throw new Error(`Unknown board: ${board}`);
  };
  /** Stops posting and updating a board. */
  const stopBoard = (partyId, board) => {
    checkBoard(board);
    run(`UPDATE telegram SET notify_${board} = 0 WHERE party_id = ?`, partyId);
  };
  /** Remembers which message shows a board, 'ranking', 'standings' or 'missing', and its text to know when to edit it. */
  const setBoardMessage = (partyId, board, messageId, text) => {
    checkBoard(board);
    run(`UPDATE telegram SET ${board}_message_id = ?, ${board}_text = ? WHERE party_id = ?`, messageId, text, partyId);
  };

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

  const listTestPlayers = (partyId) => listPlayers(partyId).filter(isTestPlayer);
  const listTestableGames = (partyId, players) =>
    listGames(partyId).filter((g) => g.is_selected && players.length >= (g.type === 'points' ? 1 : 2));

  /** Why test results cannot be added now, or null if they can. */
  function testResultsProblem(partyId) {
    if (getParty(partyId).status !== 'open') return 'The party must be open to add test results.';
    const players = listTestPlayers(partyId);
    if (!players.length) return 'Generate test players first.';
    if (!listTestableGames(partyId, players).length) return 'Add a game first. Games by position need two test players.';
    return null;
  }

  /** Around the best score of the game, so that some results are records. */
  function randomPoints(game) {
    const { best } = get('SELECT MAX(value) AS best FROM results WHERE game_id = ?', game.id);
    const points = best ? best * (crypto.randomInt(40, 116) / 100) : crypto.randomInt(100, 5000) * 10;
    return Math.min(Math.ceil(points), MAX_POINTS);
  }

  /** Like in a real party, one player creates the match and the others then note their own positions. */
  function randomPosition(game, players) {
    const isTest = (player) => players.some((p) => p.id === player.id);
    const limit = positionLimit(game);
    const freePositions = (match) =>
      Array.from({ length: Math.min(match.players.length, limit) }, (_, i) => i + 1)
        .filter((position) => !match.entries.some((r) => r.value === position));
    // Matches with real players are left alone.
    const started = listMatches(game).findLast((m) => m.pending.length && m.players.every(isTest) && freePositions(m).length);
    if (started) return { player: pick(started.pending), value: pick(freePositions(started)), match: started.id };

    const size = crypto.randomInt(2, Math.min(players.length, limit) + 1);
    const others = [...players];
    const members = Array.from({ length: size }, () => others.splice(crypto.randomInt(others.length), 1)[0]);
    const [player, ...rivals] = members;
    return { player, value: crypto.randomInt(1, size + 1), match: 'new', rivals: rivals.map((p) => p.id) };
  }

  /** Adds a random result of a test player, as if they had recorded it. */
  const addTestResult = tx((partyId) => {
    const problem = testResultsProblem(partyId);
    if (problem) throw new UserError(problem);
    const players = listTestPlayers(partyId);
    const game = pick(listTestableGames(partyId, players));
    return addResult({
      game,
      ...(game.type === 'points' ? { player: pick(players), value: randomPoints(game) } : randomPosition(game, players)),
    });
  });

  // Results

  const listResults = (partyId) =>
    all(`${RESULT_SELECT} WHERE g.party_id = ? ORDER BY r.created_at DESC, r.id DESC`, partyId).map(parseRivals);
  const getResult = (id) => parseRivals(must(get(`${RESULT_SELECT} WHERE r.id = ?`, id)));

  const positionLimit = (game) =>
    game.max_players ?? Math.max(2, get('SELECT COUNT(*) AS n FROM players WHERE party_id = ?', game.party_id).n);

  const listMatchPlayers = (matchId) =>
    all('SELECT p.* FROM match_players mp JOIN players p ON p.id = mp.player_id WHERE mp.match_id = ? ORDER BY p.name', matchId);

  /** Matches of a game, newest first, with who plays them and who has already noted a position. */
  function listMatches(game) {
    const results = all(`${RESULT_SELECT} WHERE r.game_id = ? ORDER BY r.value, p.name`, game.id);
    return all('SELECT * FROM matches WHERE game_id = ? ORDER BY number DESC', game.id).map((match) => {
      const entries = results.filter((r) => r.match_id === match.id);
      const players = listMatchPlayers(match.id);
      return {
        ...match,
        players,
        entries,
        // When its first position was recorded, to tell apart matches between the same players.
        recorded_at: entries.map((r) => r.created_at).sort()[0],
        pending: players.filter((p) => !entries.some((r) => r.player_id === p.id)),
        isFull: players.length >= positionLimit(game),
      };
    });
  }

  /** Matches that someone else recorded with this player, who has not noted a position yet. */
  const listPendingMatches = (playerId) =>
    all(`SELECT m.*, g.name AS game_name,
           (SELECT MIN(created_at) FROM results r WHERE r.match_id = m.id) AS recorded_at
         FROM match_players mp
         JOIN matches m ON m.id = mp.match_id JOIN games g ON g.id = m.game_id
         WHERE mp.player_id = ? AND NOT EXISTS
           (SELECT 1 FROM results r WHERE r.match_id = m.id AND r.player_id = mp.player_id)
         ORDER BY m.id DESC`, playerId)
      .map((match) => ({
        ...match,
        rivals: listMatchPlayers(match.id).filter((p) => p.id !== playerId).map((p) => p.name),
        entries: all(`${RESULT_SELECT} WHERE r.match_id = ? ORDER BY r.value, p.name`, match.id),
      }));

  /**
   * Another match with the same players where this one is still missing. It may be the same match,
   * recorded twice because each player created their own.
   */
  function findPossibleDuplicate(resultId) {
    const { match_id: matchId, player_id: playerId, game_id: gameId } = getResult(resultId);
    if (matchId === null) return undefined;
    const matches = listMatches(getGame(gameId));
    const playersOf = (match) => match.players.map((p) => p.id).join();
    const created = matches.find((m) => m.id === matchId);
    return matches.find((m) => m.id !== matchId && playersOf(m) === playersOf(created)
      && m.pending.some((p) => p.id === playerId));
  }

  /** Players chosen in a form as rivals of `playerId`. */
  function parseRivalIds(game, input, playerId) {
    const party = new Set(listPlayers(game.party_id).map((p) => p.id));
    const ids = new Set([input].flat().filter(Boolean).map(Number));
    ids.delete(playerId);
    if ([...ids].some((id) => !party.has(id))) throw notFound();
    const limit = positionLimit(game);
    if (ids.size >= limit) throw new UserError('This game allows up to {limit} players per match.', { params: { limit } });
    return ids;
  }

  const addMatchPlayer = (matchId, playerId) =>
    run('INSERT OR IGNORE INTO match_players (match_id, player_id) VALUES (?, ?)', matchId, playerId);

  /** Replaces the rivals of `playerId` in a match. Returns whether anything has changed. */
  function updateRivals(game, matchId, input, playerId) {
    const match = listMatches(game).find((m) => m.id === matchId);
    const current = match.players.filter((p) => p.id !== playerId);
    const chosen = [input].flat().filter(Boolean).map(Number).filter((id) => id !== playerId);
    if (current.length === new Set(chosen).size && current.every((p) => chosen.includes(p.id))) return false;

    const rivals = parseRivalIds(game, input, playerId);
    if (!rivals.size) throw new UserError('Choose who you played against.');
    const recorded = match.entries.find((r) => r.player_id !== playerId && !rivals.has(r.player_id));
    if (recorded) {
      throw new UserError('{name} has already recorded a position in this match and cannot be removed.', { params: { name: recorded.player_name } });
    }
    run('DELETE FROM match_players WHERE match_id = ? AND player_id <> ?', matchId, playerId);
    rivals.forEach((id) => addMatchPlayer(matchId, id));
    return true;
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

  function resolveMatch(game, choice, playerId, rivalInput) {
    if (game.type === 'points') return null;
    if (choice === 'new') {
      const rivals = parseRivalIds(game, rivalInput, playerId);
      if (!rivals.size) throw new UserError('Choose who you played against.');
      const { next } = get('SELECT COALESCE(MAX(number), 0) + 1 AS next FROM matches WHERE game_id = ?', game.id);
      const id = Number(run('INSERT INTO matches (game_id, number) VALUES (?, ?)', game.id, next).lastInsertRowid);
      [playerId, ...rivals].forEach((member) => addMatchPlayer(id, member));
      return id;
    }
    const match = listMatches(game).find((m) => m.id === Number(choice));
    if (!match) throw new UserError('Choose the match.');
    if (match.entries.some((r) => r.player_id === playerId)) {
      throw new UserError('This player already has a position in match {number}.', { params: { number: match.number } });
    }
    if (match.isFull && !match.players.some((p) => p.id === playerId)) {
      throw new UserError('Match {number} is already full.', { params: { number: match.number } });
    }
    addMatchPlayer(match.id, playerId);
    return match.id;
  }

  const addResult = tx(({ game, player, value, match, rivals, photo = null }) => {
    if (player.party_id !== game.party_id || !game.is_selected) throw notFound();
    const parsed = parseValue(game, value);
    const matchId = resolveMatch(game, match, player.id, rivals);
    return Number(run(
      'INSERT INTO results (game_id, player_id, match_id, value, photo, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      game.id, player.id, matchId, parsed, photo, now(),
    ).lastInsertRowid);
  });

  /**
   * Changes a result and records the change. `changedBy` is 'player' or 'admin'.
   * Without `rivals`, the match keeps the ones it has.
   */
  const correctResult = tx((id, { value, match, rivals, photo = null }, changedBy) => {
    const result = getResult(id);
    if (changedBy === 'player' && isLocked(result)) {
      throw new UserError('The party organiser has corrected this result, so you can no longer change it.');
    }
    const game = getGame(result.game_id);
    const parsed = parseValue(game, value, result.value);
    const keepsMatch = game.type === 'points' || Number(match) === result.match_id;
    const matchId = keepsMatch ? result.match_id : resolveMatch(game, match, result.player_id, rivals);
    const rivalsChanged = keepsMatch && matchId !== null && rivals !== undefined
      && updateRivals(game, matchId, rivals, result.player_id);
    if (parsed === result.value && matchId === result.match_id && !photo && !rivalsChanged) return;
    if (!keepsMatch) {
      run('DELETE FROM match_players WHERE match_id = ? AND player_id = ?', result.match_id, result.player_id);
    }

    const time = now();
    run('UPDATE results SET value = ?, match_id = ?, photo = ?, corrected_at = ? WHERE id = ?',
      parsed, matchId, photo ?? result.photo, time, id);
    const updated = getResult(id);
    run(`INSERT INTO result_changes (result_id, changed_by, old_value, new_value, old_match_number, new_match_number,
           photo_changed, old_photo, old_rivals, new_rivals, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, changedBy, result.value, parsed, result.match_number, updated.match_number,
    photo ? 1 : 0, photo ? result.photo : null,
    rivalsChanged ? JSON.stringify(result.rivals) : null, rivalsChanged ? JSON.stringify(updated.rivals) : null, time);
    deleteEmptyMatches();
  });

  const listChanges = (resultId) =>
    all('SELECT * FROM result_changes WHERE result_id = ? ORDER BY id DESC', resultId)
      .map((c) => ({ ...c, old_rivals: JSON.parse(c.old_rivals), new_rivals: JSON.parse(c.new_rivals) }));
  const getChange = (id) => must(get('SELECT * FROM result_changes WHERE id = ?', id));

  const deleteResult = tx((id) => {
    const photos = photosWhere('r.id = ?', id);
    run('DELETE FROM results WHERE id = ?', id);
    deleteEmptyMatches();
    return photos;
  });

  const deleteEmptyMatches = () =>
    run('DELETE FROM matches WHERE id NOT IN (SELECT match_id FROM results WHERE match_id IS NOT NULL)');

  /** Everything needed to show the state of a party, with only its selected games: rankings, conflicts and unconfirmed matches. */
  function partySummary(partyId) {
    const players = listPlayers(partyId);
    const games = listGames(partyId).filter((game) => game.is_selected);
    const results = listResults(partyId);
    const gameRankings = games.map((game) => ({ game, rows: rankGame(game, players, results) }));
    return {
      players,
      games,
      results,
      gameRankings,
      overall: rankOverall(players, gameRankings.map((g) => g.rows)),
      conflicts: findConflicts(results),
      unconfirmed: findUnconfirmed(results),
    };
  }

  return {
    listParties, getParty, createParty, updateParty, deleteParty,
    listPlayers, getPlayer, findPlayerByToken, findPlayerByCode, addPlayers, renamePlayer, setAvatar, setTelegramUser,
    connectTelegramAccount, disconnectTelegramAccount,
    regenerateAccess, deletePlayer,
    listGames, getGame, createGame, updateGame, deleteGame,
    listVotes, setVotes, votingSummary, selectGames,
    findTelegram, listTelegramBoards, setInviteLink, updateTelegramGroup, updateTelegramNews,
    connectTelegram, disconnectTelegram, stopBoard, setBoardMessage,
    addTestData, testResultsProblem, addTestResult,
    getResult, listMatches, listPendingMatches, findPossibleDuplicate, positionLimit, addResult, correctResult, listChanges, getChange, deleteResult,
    partySummary,
  };
}
