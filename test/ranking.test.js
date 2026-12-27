import assert from 'node:assert/strict';
import test from 'node:test';
import { findConflicts, overallPoints, rankGame, rankOverall } from '../src/ranking.js';

const players = ['Ana', 'Beto', 'Cris', 'Dani'].map((name, i) => ({ id: i + 1, name }));
const result = (game_id, player_id, value, match_id = null) => ({ game_id, player_id, value, match_id });
const summary = (rows) => rows.map((r) => [r.player.name, r.rank]);

test('por puntos gana la mejor puntuación de cada jugador', () => {
  const rows = rankGame({ id: 1, type: 'points' }, players, [
    result(1, 1, 10000), result(1, 1, 500), result(1, 2, 15000), result(2, 3, 99999),
  ]);
  assert.deepEqual(summary(rows), [['Beto', 1], ['Ana', 2]]);
  assert.equal(rows[1].best, 10000);
  assert.equal(rows[1].attempts, 2);
});

test('por posición gana el puesto más bajo y los empates comparten puesto', () => {
  const rows = rankGame({ id: 1, type: 'position' }, players, [
    result(1, 1, 3, 1), result(1, 1, 1, 2), result(1, 2, 1, 1), result(1, 3, 2, 1),
  ]);
  assert.deepEqual(summary(rows), [['Ana', 1], ['Beto', 1], ['Cris', 3]]);
});

test('cada puesto vale entre 0 y 100 según los participantes', () => {
  assert.equal(overallPoints(1, 10), 100);
  assert.equal(overallPoints(2, 10), 90);
  assert.equal(overallPoints(10, 10), 10);
});

test('el general suma todos los juegos y quien no juega tiene 0', () => {
  const a = rankGame({ id: 1, type: 'points' }, players, [result(1, 1, 50000), result(1, 2, 10)]);
  const b = rankGame({ id: 2, type: 'position' }, players, [result(2, 2, 1, 1), result(2, 1, 2, 1), result(2, 3, 3, 1)]);
  const rows = rankOverall(players, [a, b]);
  assert.deepEqual(rows.map((r) => [r.player.name, r.total, r.rank]), [
    ['Ana', 175, 1], ['Beto', 175, 1], ['Cris', 50, 3], ['Dani', 0, 4],
  ]);
});

test('hay conflicto solo con el mismo puesto en la misma partida', () => {
  const conflicts = findConflicts([
    result(1, 1, 1, 1), result(1, 2, 1, 1), result(1, 3, 1, 2), result(2, 1, 1), result(2, 2, 1),
  ]);
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0].results.map((r) => r.player_id), [1, 2]);
});
