import assert from 'node:assert/strict';
import test from 'node:test';
import { findConflicts, findUnconfirmed, overallPoints, rankGame, rankOverall } from '../src/ranking.js';

const players = ['Ana', 'Beto', 'Cris', 'Dani'].map((name, i) => ({ id: i + 1, name }));
const result = (game_id, player_id, value, match_id = null) => ({ game_id, player_id, value, match_id });
const summary = (rows) => rows.map((r) => [r.player.name, r.rank]);

test('points: the best score of each player counts', () => {
  const rows = rankGame({ id: 1, type: 'points' }, players, [
    result(1, 1, 10000), result(1, 1, 500), result(1, 2, 15000), result(2, 3, 99999),
  ]);
  assert.deepEqual(summary(rows), [['Beto', 1], ['Ana', 2]]);
  assert.equal(rows[1].best, 10000);
  assert.equal(rows[1].attempts, 2);
});

test('position: the lowest position wins and ties share a rank', () => {
  const rows = rankGame({ id: 1, type: 'position' }, players, [
    result(1, 1, 3, 1), result(1, 1, 1, 2), result(1, 2, 1, 1), result(1, 3, 2, 1),
  ]);
  assert.deepEqual(summary(rows), [['Ana', 1], ['Beto', 1], ['Cris', 3]]);
});

test('one against one: the number of wins breaks ties', () => {
  const game = { id: 1, type: 'position', max_players: 2 };
  const results = [
    result(1, 1, 1, 1), result(1, 2, 2, 1), result(1, 2, 1, 2), result(1, 3, 2, 2),
    result(1, 2, 1, 3), result(1, 3, 2, 3), result(1, 3, 1, 4), result(1, 4, 2, 4),
  ];
  const rows = rankGame(game, players, results);
  assert.deepEqual(rows.map((r) => [r.player.name, r.wins, r.rank]), [
    ['Beto', 2, 1], ['Ana', 1, 2], ['Cris', 1, 2], ['Dani', 0, 4],
  ]);
  const everyone = rankGame({ ...game, max_players: null }, players, results);
  assert.deepEqual(everyone.map((r) => r.rank), [1, 1, 1, 4]);
});

test('each rank is worth up to 100 depending on the number of players', () => {
  assert.equal(overallPoints(1, 10), 100);
  assert.equal(overallPoints(2, 10), 90);
  assert.equal(overallPoints(10, 10), 10);
});

test('the overall ranking adds up every game and not playing scores 0', () => {
  const a = rankGame({ id: 1, type: 'points' }, players, [result(1, 1, 50000), result(1, 2, 10)]);
  const b = rankGame({ id: 2, type: 'position' }, players, [result(2, 2, 1, 1), result(2, 1, 2, 1), result(2, 3, 3, 1)]);
  const rows = rankOverall(players, [a, b]);
  assert.deepEqual(rows.map((r) => [r.player.name, r.total, r.rank]), [
    ['Ana', 175, 1], ['Beto', 175, 1], ['Cris', 50, 3], ['Dani', 0, 4],
  ]);
});

test('there is a conflict only with the same position in the same match', () => {
  const conflicts = findConflicts([
    result(1, 1, 1, 1), result(1, 2, 1, 1), result(1, 3, 1, 2), result(2, 1, 1), result(2, 2, 1),
  ]);
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0].results.map((r) => r.player_id), [1, 2]);
});

test('a match is unconfirmed while a single player has recorded it', () => {
  const alone = result(1, 1, 1, 7);
  assert.deepEqual(findUnconfirmed([alone, result(1, 1, 1, 8), result(1, 2, 2, 8), result(2, 3, 500)]), [alone]);
});
