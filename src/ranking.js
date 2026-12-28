/**
 * Points that a rank in one game adds to the overall ranking.
 * This is the only place to edit to change the formula.
 */
export function overallPoints(rank, playerCount) {
  return (100 * (playerCount - rank + 1)) / playerCount;
}

/**
 * Points that a vote gives to a game: as many as games are in the party for the first of the list,
 * one less for each next position, and at least 1 for the last one.
 */
export function votePoints(position, gameCount) {
  return gameCount - position + 1;
}

// Avoids treating equal totals as different because of floating point sums.
const round = (n) => Math.round(n * 1e6) / 1e6;

/** Standard competition ranking (1, 1, 3). `isTie` compares neighbours of a sorted list. */
function assignRanks(sorted, isTie) {
  let rank = 0;
  return sorted.map((row, i) => {
    if (i === 0 || !isTie(sorted[i - 1], row)) rank = i + 1;
    return { ...row, rank };
  });
}

const byName = (a, b) => a.player.name.localeCompare(b.player.name, 'es');

/** One against one: everyone who wins once has the same best position, so wins break the tie. */
export const isOneOnOne = (game) => game.type === 'position' && game.max_players === 2;

/** Ranking of one game. Only each player's best attempt counts; who has not played is left out. */
export function rankGame(game, players, results) {
  const direction = game.type === 'points' ? -1 : 1;
  const rows = [];
  for (const player of players) {
    const values = results
      .filter((r) => r.game_id === game.id && r.player_id === player.id)
      .map((r) => r.value);
    if (!values.length) continue;
    const best = game.type === 'points' ? Math.max(...values) : Math.min(...values);
    const wins = isOneOnOne(game) ? values.filter((value) => value === 1).length : null;
    rows.push({ player, best, wins, attempts: values.length });
  }
  rows.sort((a, b) => direction * (a.best - b.best) || b.wins - a.wins || byName(a, b));
  return assignRanks(rows, (a, b) => a.best === b.best && a.wins === b.wins).map((row) => ({
    ...row,
    points: overallPoints(row.rank, players.length),
  }));
}

/** Overall ranking: the sum of what each game's rank is worth. Includes players with no results. */
export function rankOverall(players, gameRankings) {
  const rows = players.map((player) => {
    const played = gameRankings.flat().filter((row) => row.player.id === player.id);
    return {
      player,
      total: round(played.reduce((sum, row) => sum + row.points, 0)),
      played: played.length,
    };
  });
  rows.sort((a, b) => b.total - a.total || byName(a, b));
  return assignRanks(rows, (a, b) => a.total === b.total);
}

/** Conflict: two or more players with the same position in the same match. */
export function findConflicts(results) {
  const groups = new Map();
  for (const result of results) {
    if (result.match_id === null) continue;
    const key = `${result.match_id}:${result.value}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(result);
  }
  return [...groups.values()]
    .filter((group) => group.length > 1)
    .map((group) => ({
      matchId: group[0].match_id,
      matchNumber: group[0].match_number,
      gameId: group[0].game_id,
      gameName: group[0].game_name,
      position: group[0].value,
      results: group,
    }));
}

/** Results of the matches where nobody else has recorded a position, so no rival has backed them. */
export function findUnconfirmed(results) {
  const inMatches = results.filter((result) => result.match_id !== null);
  const counts = new Map();
  for (const { match_id: id } of inMatches) counts.set(id, (counts.get(id) ?? 0) + 1);
  return inMatches.filter((result) => counts.get(result.match_id) === 1);
}
