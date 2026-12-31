import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { assetsPath } from '../src/assets.js';
import { networkOf } from '../src/auth.js';
import { avatars } from '../src/avatars.js';
import { loadConfig } from '../src/config.js';
import { translators } from '../src/i18n.js';

const env = { ADMIN_USER: 'boss', ADMIN_PASSWORD: 'a-long-password', TRUST_PROXY: '1', APP_VERSION: '0198b44aaaaaaaaaaaaa' };
let dataDir, server, base, store, db, ip = 0;

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'party-'));
  const created = createApp(loadConfig({ ...env, DATA_DIR: dataDir }));
  ({ store, db } = created);
  await new Promise((resolve) => { server = created.app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  server.closeAllConnections();
  db.close();
  fs.rmSync(dataDir, { recursive: true });
});

/** Minimal browser: keeps cookies and sends every form from the page it came from. */
function browser() {
  const cookies = new Map();
  const address = `10.0.0.${++ip}`;
  async function request(url, options = {}) {
    const res = await fetch(base + url, {
      redirect: 'manual',
      ...options,
      headers: {
        cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
        'x-forwarded-for': address,
        ...options.headers,
      },
    });
    for (const line of res.headers.getSetCookie()) {
      const [, key, value] = line.match(/^([^=]+)=([^;]*)/);
      if (value) cookies.set(key, value);
      else cookies.delete(key);
    }
    return { status: res.status, location: res.headers.get('location'), type: res.headers.get('content-type'), text: await res.text() };
  }
  return {
    get: (url) => request(url),
    stream: (url, body, headers, signal) => request(url, { method: 'POST', body, signal, duplex: 'half', headers: { origin: base, ...headers } }),
    post: (url, body = {}, { from = '/', headers } = {}) => request(url, {
      method: 'POST',
      body: body instanceof FormData ? body : new URLSearchParams(body),
      headers: { origin: base, referer: base + from, ...headers },
    }),
  };
}

async function adminBrowser() {
  const admin = browser();
  const res = await admin.post('/admin/login', { user: env.ADMIN_USER, password: env.ADMIN_PASSWORD });
  assert.equal(res.location, '/admin');
  return admin;
}

async function playerBrowser(player) {
  const b = browser();
  assert.equal((await b.get(`/u/${player.token}`)).location, '/party');
  return b;
}

let partyId, ana, beto, tetris, smash;
beforeEach(() => {
  partyId = store.createParty({ name: 'Party' });
  store.addPlayers(partyId, 'Ana\nBeto\nCris');
  store.createGame(partyId, { name: 'Tetris', type: 'points' });
  store.createGame(partyId, { name: 'Smash Bros', type: 'position', maxPlayers: '2' });
  [ana, beto] = store.listPlayers(partyId);
  [smash, tetris] = store.listGames(partyId);
});

const form = (fields) => {
  const data = new FormData();
  Object.entries(fields).forEach(([k, v]) => data.append(k, v, ...(v instanceof Blob ? ['photo.png'] : [])));
  return data;
};

test('does not start without a strong enough admin password', () => {
  assert.throws(() => loadConfig({ ADMIN_USER: 'a' }), /ADMIN_PASSWORD/);
  assert.throws(() => loadConfig({ ADMIN_USER: 'a', ADMIN_PASSWORD: 'short' }), /ADMIN_PASSWORD/);
});

test('admin requires a session and limits failed attempts', async () => {
  const b = browser();
  assert.equal((await b.get(`/admin/parties/${partyId}`)).location, '/admin/login');
  assert.equal((await b.post(`/admin/parties/${partyId}/delete`)).location, '/admin/login');
  assert.equal(store.getParty(partyId).name, 'Party');
  for (let i = 0; i < 10; i++) await b.post('/admin/login', { user: 'boss', password: 'wrong' }, { from: '/admin/login' });
  const blocked = await b.post('/admin/login', { user: env.ADMIN_USER, password: env.ADMIN_PASSWORD });
  assert.equal(blocked.status, 429);
});

test('an IPv6 network cannot avoid the limit by changing address', async () => {
  assert.equal(networkOf('2001:db8:0:1::5'), networkOf('2001:0db8::1:a:b:c:d'));
  assert.notEqual(networkOf('2001:db8:0:1::5'), networkOf('2001:db8:0:2::5'));
  assert.equal(networkOf('::1'), '0:0:0:0');
  assert.equal(networkOf('::ffff:192.0.2.1'), '::ffff:192.0.2.1');
  assert.equal(networkOf('192.0.2.1'), '192.0.2.1');

  const b = browser();
  const login = (n, password) => b.post('/admin/login', { user: env.ADMIN_USER, password },
    { headers: { 'x-forwarded-for': `2001:db8::${n}` } });
  for (let i = 1; i <= 10; i++) await login(i, 'wrong');
  assert.equal((await login(11, env.ADMIN_PASSWORD)).status, 429);
});

test('with the address of the proxy, nobody else can fake theirs to avoid the limit', async () => {
  const trust = (value) => loadConfig({ ...env, TRUST_PROXY: value }).trustProxy;
  assert.equal(trust(''), 1);
  assert.equal(trust('0'), 0);
  assert.deepEqual(trust('172.18.0.5, 10.1.0.0/16,fd00::/8'), ['172.18.0.5', '10.1.0.0/16', 'fd00::/8']);
  for (const wrong of ['-1', '1.5', 'proxy', '172.18.0.5/33', '10.0.0.0/0', '10.0.0.0/8/8', '172.18.0.5,']) {
    assert.throws(() => trust(wrong), /TRUST_PROXY/, wrong);
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'party-'));
  const other = createApp(loadConfig({ ...env, TRUST_PROXY: '172.18.0.5', DATA_DIR: dir }));
  const direct = await new Promise((resolve) => { const s = other.app.listen(0, '127.0.0.1', () => resolve(s)); });
  const login = (n) => fetch(`http://127.0.0.1:${direct.address().port}/admin/login`, {
    method: 'POST', body: new URLSearchParams({ user: 'boss', password: 'wrong' }), headers: { 'x-forwarded-for': `10.7.0.${n}` },
  });
  for (let i = 1; i <= 10; i++) assert.equal((await login(i)).status, 400);
  assert.equal((await login(11)).status, 429);
  direct.close();
  direct.closeAllConnections();
  other.db.close();
  fs.rmSync(dir, { recursive: true });
});

test('the admin only answers at its exact path, so a rule of the proxy for /admin covers it', async () => {
  const admin = await adminBrowser();
  assert.equal((await admin.get('/admin')).status, 200);
  for (const url of ['/ADMIN', '/Admin/login', `/aDmin/parties/${partyId}`, '/%61dmin']) {
    assert.equal((await admin.get(url)).status, 404, url);
  }
});

test('a player cannot use the admin', async () => {
  const b = await playerBrowser(ana);
  assert.equal((await b.get('/admin')).location, '/admin/login');
});

test('every admin page loads', async () => {
  const id = store.addResult({ game: smash, player: ana, value: '1', match: 'new', rivals: String(beto.id) });
  const admin = await adminBrowser();
  const root = `/admin/parties/${partyId}`;
  for (const url of ['/admin', root, `${root}/players`, `${root}/games`, `${root}/voting`, `${root}/ranking`, `${root}/telegram`, `${root}/settings`,
    `/admin/games/${smash.id}/results`, `/admin/games/${tetris.id}/results`, `/admin/results/${id}`]) {
    assert.equal((await admin.get(url)).status, 200, url);
  }
  assert.equal((await admin.get('/admin/parties/9999')).status, 404);
});

test('the admin can fill a party with real games and test players', async () => {
  const admin = await adminBrowser();
  const page = `/admin/parties/${partyId}/settings`;
  const generate = (games, players) =>
    admin.post(`/admin/parties/${partyId}/test-data`, { games, players }, { from: page });

  await generate(4, 2);
  assert.match((await admin.get(page)).text, /Juegos: 4\. Participantes: 2\./);
  // Tetris was already there, so the next one in the list takes its place.
  assert.deepEqual(store.listGames(partyId).map((g) => [g.name, g.type, g.max_players]), [
    ['Donkey Kong', 'points', null],
    ['Pac-Man', 'points', null],
    ['Smash Bros', 'position', 2],
    ['Street Fighter II', 'position', 2],
    ['Super Smash Bros.', 'position', 4],
    ['Tetris', 'points', null],
  ]);

  await generate(20, 1);
  assert.equal(store.listGames(partyId).length, 21);
  assert.deepEqual(store.listPlayers(partyId).map((p) => p.name),
    ['Ana', 'Beto', 'Cris', 'Jugador de prueba 1', 'Jugador de prueba 2', 'Jugador de prueba 3']);

  await generate(0, 51);
  assert.match((await admin.get(page)).text, /número entre 0 y 50/);
  assert.equal(store.listPlayers(partyId).length, 6);
});

test('test results are recorded by the test players only, more with each press', async () => {
  const admin = await adminBrowser();
  const page = `/admin/parties/${partyId}/settings`;
  const add = (count) => admin.post(`/admin/parties/${partyId}/test-results`, { count }, { from: page });

  assert.match((await admin.get(page)).text, /Genera antes participantes de prueba/);
  await add(5);
  assert.equal(store.partySummary(partyId).results.length, 0);

  await admin.post(`/admin/parties/${partyId}/test-data`, { games: 6, players: 4 }, { from: page });
  assert.equal((await add(1)).location, `${page}?count=1#test-results`);
  assert.equal(store.partySummary(partyId).results.length, 1);
  for (const count of [0, 501, 1.5, 'x']) await add(count);
  assert.equal(store.partySummary(partyId).results.length, 1);
  await add(60);
  await add(40);
  assert.match((await admin.get(`${page}?count=40`)).text, /name="count" value="40"/);

  const { results, conflicts, games } = store.partySummary(partyId);
  assert.equal(results.length, 101);
  assert.ok(results.every((r) => /^Jugador de prueba \d$/.test(r.player_name)));
  assert.deepEqual(new Set(results.map((r) => r.game_type)), new Set(['points', 'position']));
  assert.equal(conflicts.length, 0);
  for (const game of games.filter((g) => g.type === 'position')) {
    const matches = store.listMatches(game);
    assert.ok(matches.every((m) => m.players.length >= 2 && m.players.length <= store.positionLimit(game)));
    // A match is completed before the next one starts.
    assert.ok(matches.filter((m) => m.pending.length).length <= 1);
  }

  store.updateParty(partyId, { name: 'Party', status: 'closed' });
  await add(1);
  assert.equal(store.partySummary(partyId).results.length, 101);
});

test('a code works with or without the hyphen and in lower case', async () => {
  const code = ana.code.toLowerCase();
  const res = await browser().post('/enter', { code: `${code.slice(0, 4)}-${code.slice(4)}` });
  assert.equal(res.location, '/party');
  const b = browser();
  await b.post('/enter', { code: 'NOTFOUND' });
  assert.match((await b.get('/')).text, /Ese código no existe/);
});

test('regenerating access revokes the link, the code and the sessions', async () => {
  const b = await playerBrowser(ana);
  const admin = await adminBrowser();
  await admin.post(`/admin/players/${ana.id}/regenerate`);
  assert.equal((await b.get('/party')).location, '/');
  assert.equal((await b.get(`/u/${ana.token}`)).status, 404);
  assert.equal(store.findPlayerByCode(ana.code), undefined);
  await playerBrowser(store.getPlayer(ana.id));
});

test('every attempt is kept and the best one counts', async () => {
  const b = await playerBrowser(ana);
  const url = `/games/${tetris.id}`;
  for (const value of ['15.000', '900']) {
    assert.equal((await b.post(`${url}/results`, form({ value }), { from: url })).location, url);
  }
  const page = await b.get(url);
  assert.match(page.text, /15\.000 pts/);
  assert.match(page.text, /900 pts/);
  assert.equal(store.partySummary(partyId).gameRankings.find((g) => g.game.id === tetris.id).rows[0].best, 15000);

  await b.post(`${url}/results`, form({ value: 'a lot' }), { from: url });
  assert.match((await b.get(url)).text, /solo con números/);
  assert.equal(store.partySummary(partyId).results.length, 2);
});

test('photos are stored without metadata and only their author and the admin see them', async () => {
  const picture = await sharp({ create: { width: 40, height: 20, channels: 3, background: 'red' } })
    .withExif({ IFD0: { Copyright: 'secret' } }).png().toBuffer();
  const b = await playerBrowser(ana);
  const url = `/games/${tetris.id}`;
  await b.post(`${url}/results`, form({ value: '10', photo: new Blob([picture], { type: 'image/png' }) }), { from: url });
  const [result] = store.partySummary(partyId).results;
  const file = path.join(dataDir, 'photos', result.photo);
  assert.equal((await sharp(file).metadata()).exif, undefined);

  const photo = `/photos/${result.id}`;
  assert.equal((await b.get(photo)).type, 'image/jpeg');
  assert.equal((await (await playerBrowser(beto)).get(photo)).status, 404);
  assert.equal((await browser().get(photo)).status, 404);
  const admin = await adminBrowser();
  assert.equal((await admin.get(photo)).status, 200);

  await admin.post(`/admin/results/${result.id}/delete`);
  assert.equal(fs.existsSync(file), false);
});

test('rejects files that are not photos', async () => {
  const b = await playerBrowser(ana);
  const url = `/games/${tetris.id}`;
  for (const content of ['hello', '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>']) {
    await b.post(`${url}/results`, form({ value: '10', photo: new Blob([content], { type: 'image/png' }) }), { from: url });
    assert.match((await b.get(url)).text, /No se ha podido leer la foto/);
  }
  assert.equal(store.partySummary(partyId).results.length, 0);
});

test('rejects huge pictures hidden in small files, and keeps taking photos', async () => {
  const picture = (side) => sharp({ create: { width: side, height: side, channels: 3, background: 'red' } }).png().toBuffer();
  const b = await playerBrowser(ana);
  const url = `/games/${tetris.id}`;
  const send = async (side) => b.post(`${url}/results`, form({ value: '10', photo: new Blob([await picture(side)]) }), { from: url });
  await send(9000);
  assert.match((await b.get(url)).text, /más de 64 megapíxeles/);
  assert.equal(store.partySummary(partyId).results.length, 0);
  await Promise.all([send(20), send(30)]);
  assert.equal(store.partySummary(partyId).results.filter((r) => r.photo).length, 2);
});

test('a malformed form is a mistake of the sender, not a server error', async () => {
  const b = await playerBrowser(ana);
  const url = `/games/${tetris.id}/results`;
  assert.equal((await b.post(url, form({ 'value[a]': '1' }))).status, 303);
  const broken = { 'content-type': 'multipart/form-data; boundary=x' };
  assert.equal((await b.post(url, { value: '1' }, { headers: broken })).status, 303);
  assert.equal(store.partySummary(partyId).results.length, 0);
});

test('a form with a long text is rejected', async () => {
  const b = await playerBrowser(ana);
  await b.post(`/games/${tetris.id}/results`, form({ value: '1', other: 'a'.repeat(2000) }));
  assert.match((await b.get(`/games/${tetris.id}`)).text, /No se ha podido leer el formulario/);
  assert.equal(store.partySummary(partyId).results.length, 0);
});

test('a guest cannot fill the memory with uploads that never end', async () => {
  const b = await playerBrowser(ana);
  const url = `/games/${tetris.id}/results`;
  const abort = new AbortController();
  const held = [1, 2].map(() => new Promise((resolve) => {
    const body = new ReadableStream({
      start: (controller) => controller.enqueue(Buffer.from('--x\r\nContent-Disposition: form-data; name="value"\r\n\r\n1')),
      pull: () => { setTimeout(resolve, 100); return new Promise(() => {}); },
    });
    b.stream(url, body, { 'content-type': 'multipart/form-data; boundary=x' }, abort.signal).catch(() => {});
  }));
  await Promise.all(held);
  assert.equal((await b.post(url, form({ value: '1' }))).status, 429);
  const other = await playerBrowser(beto);
  assert.equal((await other.post(url, form({ value: '1' }))).location, `/games/${tetris.id}`);

  // Once the connections are lost, the player can record again.
  abort.abort();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await b.post(url, form({ value: '2' }))).location, `/games/${tetris.id}`);
  assert.equal(store.partySummary(partyId).results.length, 2);
});

test('a guest cannot send results without end', async () => {
  const b = await playerBrowser(ana);
  const url = `/games/${tetris.id}/results`;
  for (let i = 0; i < 30; i++) assert.equal((await b.post(url, form({ value: String(i) }))).status, 303);
  const blocked = await b.post(url, form({ value: '99' }));
  assert.equal(blocked.status, 429);
  assert.match(blocked.text, /demasiados resultados/);
  assert.equal(store.partySummary(partyId).results.length, 30);
});

test('closing the party also stops the uploads in progress', async () => {
  const b = await playerBrowser(ana);
  const url = `/games/${tetris.id}/results`;
  let closed = false;
  const body = new ReadableStream({
    async pull(controller) {
      if (closed) {
        controller.enqueue(Buffer.from('\r\n\r\n777\r\n--x--\r\n'));
        return controller.close();
      }
      controller.enqueue(Buffer.from('--x\r\nContent-Disposition: form-data; name="value"'));
      await new Promise((resolve) => setTimeout(resolve, 100));
      store.updateParty(partyId, { name: 'Party', status: 'closed' });
      closed = true;
    },
  });
  await b.stream(url, body, { 'content-type': 'multipart/form-data; boundary=x' });
  assert.match((await b.get(`/games/${tetris.id}`)).text, /cerrada/);
  assert.equal(store.partySummary(partyId).results.length, 0);
});

test('a position stays valid after the game loses positions', () => {
  store.updateGame(smash.id, { name: 'Smash Bros', type: 'position', maxPlayers: '4' });
  const id = store.addResult({ game: store.getGame(smash.id), player: ana, value: '4', match: 'new', rivals: String(beto.id) });
  store.updateGame(smash.id, { name: 'Smash Bros', type: 'position', maxPlayers: '2' });
  const [match] = store.listMatches(store.getGame(smash.id));
  store.correctResult(id, { value: '4', match: String(match.id), photo: 'x.jpg' }, 'player');
  assert.equal(store.getResult(id).photo, 'x.jpg');
  assert.throws(() => store.correctResult(id, { value: '3', match: String(match.id) }, 'player'), /position between/);
});

test('two players with the same position see the conflict until the admin fixes it', async () => {
  const [a, b, admin] = [await playerBrowser(ana), await playerBrowser(beto), await adminBrowser()];
  const url = `/games/${smash.id}`;
  await a.post(`${url}/results`, form({ value: '1', match: 'new', rivals: beto.id }), { from: url });
  const [match] = store.listMatches(smash);
  await b.post(`${url}/results`, form({ value: '1', match: match.id }), { from: url });

  for (const [who, page] of [[a, '/party'], [b, '/party'], [b, url], [admin, `/admin/parties/${partyId}`]]) {
    assert.match((await who.get(page)).text, /Puesto repetido/);
  }
  const cris = await playerBrowser(store.listPlayers(partyId)[2]);
  assert.doesNotMatch((await cris.get('/party')).text, /Puesto repetido/);

  const wrong = store.partySummary(partyId).results.find((r) => r.player_id === beto.id);
  await admin.post(`/admin/results/${wrong.id}`, { value: '2', match: match.id });
  assert.doesNotMatch((await a.get('/party')).text, /Puesto repetido/);
  assert.equal(store.partySummary(partyId).conflicts.length, 0);
});

test('a match rejects repeated players, too many players and impossible positions', () => {
  const add = (player, value, match, rivals) => store.addResult({ game: smash, player, value, match, rivals });
  add(ana, '1', 'new', String(beto.id));
  const [match] = store.listMatches(smash);
  assert.throws(() => add(ana, '2', match.id), /already has a position/);
  assert.throws(() => add(beto, '3', match.id), /position between/);
  add(beto, '2', match.id);
  assert.throws(() => add(store.listPlayers(partyId)[2], '1', match.id), /already full/);
});

test('moving a result to another match deletes the one left empty', () => {
  store.addResult({ game: smash, player: ana, value: '1', match: 'new', rivals: String(beto.id) });
  const second = store.addResult({ game: smash, player: beto, value: '2', match: 'new', rivals: String(ana.id) });
  const first = store.listMatches(smash).at(-1);
  store.correctResult(second, { value: '2', match: String(first.id) }, 'admin');
  assert.deepEqual(store.listMatches(smash).map((m) => m.entries.length), [2]);
});

test('a closed party takes no results and nobody reaches the games of another party', async () => {
  const otherId = store.createParty({ name: 'Other', copyFrom: partyId, copyGames: '1', copyPlayers: '1' });
  assert.deepEqual(store.listPlayers(otherId).map((p) => p.name), ['Ana', 'Beto', 'Cris']);
  assert.notEqual(store.listPlayers(otherId)[0].token, ana.token);
  const b = await playerBrowser(ana);
  assert.equal((await b.get(`/games/${store.listGames(otherId)[0].id}`)).status, 404);

  store.updateParty(partyId, { name: 'Party', status: 'closed' });
  await b.post(`/games/${tetris.id}/results`, form({ value: '10' }));
  assert.equal(store.partySummary(partyId).results.length, 0);
});

test('rejects forms sent from another website', async () => {
  const admin = await adminBrowser();
  const url = `/admin/parties/${partyId}/delete`;
  assert.equal((await admin.post(url, {}, { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await admin.post(url, {}, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal(store.getParty(partyId).name, 'Party');
});

test('names are escaped', async () => {
  store.addPlayers(partyId, '<script>x</script>');
  const page = await (await playerBrowser(ana)).get('/ranking');
  assert.doesNotMatch(page.text, /<script>x/);
});

test('the interface is in Spanish by default and each person can switch it', async () => {
  const b = await playerBrowser(ana);
  assert.match((await b.get('/party')).text, /<html lang="es">[^]*Elige juego/);
  assert.equal((await b.post('/language', { lang: 'en' }, { from: '/ranking' })).location, '/ranking');
  assert.match((await b.get('/party')).text, /<html lang="en">[^]*Choose a game/);
  await b.post('/language', { lang: 'constructor' });
  assert.equal((await b.get('/party')).status, 200);
  assert.throws(() => loadConfig({ ...env, DEFAULT_LANG: 'xx' }), /DEFAULT_LANG/);
});

test('each position game sets its own number of positions', async () => {
  const admin = await adminBrowser();
  const page = `/admin/parties/${partyId}/games`;
  const fields = { name: 'Smash Bros', type: 'position' };
  await admin.post(`/admin/games/${smash.id}`, { ...fields, maxPlayers: '' }, { from: page });
  assert.match((await admin.get(page)).text, /3 puestos por partida/);
  await admin.post(`/admin/games/${smash.id}`, { ...fields, maxPlayers: '8' }, { from: page });
  assert.match((await admin.get(page)).text, /8 puestos por partida/);

  const b = await playerBrowser(ana);
  assert.match((await b.get(`/games/${smash.id}`)).text, /name="value" value="8"/);
  await b.post(`/games/${smash.id}/results`, form({ value: '8', match: 'new', rivals: beto.id }));
  assert.equal(store.partySummary(partyId).results[0].value, 8);
});

test('a player can edit their own results and every change is recorded', async () => {
  const picture = (color) => sharp({ create: { width: 9, height: 9, channels: 3, background: color } }).png().toBuffer();
  const photo = async (color) => new Blob([await picture(color)], { type: 'image/png' });
  const [a, b, admin] = [await playerBrowser(ana), await playerBrowser(beto), await adminBrowser()];
  await a.post(`/games/${tetris.id}/results`, form({ value: '100', photo: await photo('red') }));
  const [{ id, photo: firstPhoto }] = store.partySummary(partyId).results;
  const url = `/results/${id}`;

  assert.equal((await b.get(url)).status, 404);
  assert.equal((await b.post(url, form({ value: '1' }))).status, 404);

  await a.post(url, form({ value: '100' }), { from: url });
  assert.equal(store.listChanges(id).length, 0);
  await a.post(url, form({ value: '250', photo: await photo('blue') }), { from: url });
  await admin.post(`/admin/results/${id}`, { value: '200' });

  const [second, first] = store.listChanges(id);
  assert.deepEqual([first.changed_by, first.old_value, first.new_value, first.old_photo], ['player', 100, 250, firstPhoto]);
  assert.deepEqual([second.changed_by, second.old_value, second.new_value, second.photo_changed], ['admin', 250, 200, 0]);
  for (const page of [await a.get(url), await admin.get(`/admin/results/${id}`)]) {
    assert.match(page.text, /De 100 pts a 250 pts/);
    assert.match(page.text, /De 250 pts a 200 pts/);
  }

  const previous = `/photos/changes/${first.id}`;
  assert.equal((await admin.get(previous)).type, 'image/jpeg');
  assert.equal((await b.get(previous)).status, 404);

  store.updateParty(partyId, { name: 'Party', status: 'closed' });
  await a.post(url, form({ value: '999' }), { from: url });
  assert.equal(store.getResult(id).value, 200);

  await admin.post(`/admin/results/${id}/delete`);
  assert.equal(fs.existsSync(path.join(dataDir, 'photos', firstPhoto)), false);
});

test('a player can fix a conflict by correcting their own position', async () => {
  store.addResult({ game: smash, player: ana, value: '1', match: 'new', rivals: String(beto.id) });
  const [match] = store.listMatches(smash);
  const id = store.addResult({ game: smash, player: beto, value: '1', match: String(match.id) });
  const b = await playerBrowser(beto);
  assert.match((await b.get('/party')).text, new RegExp(`href="/results/${id}"`));
  await b.post(`/results/${id}`, form({ value: '2', match: match.id }));
  assert.equal(store.partySummary(partyId).conflicts.length, 0);
});

test('one on one: the rival chosen in a new match sees it and records their position', async () => {
  const cris = store.listPlayers(partyId)[2];
  const [a, b, c] = [await playerBrowser(ana), await playerBrowser(beto), await playerBrowser(cris)];
  const url = `/games/${smash.id}`;
  assert.match((await a.get(url)).text, /type="radio" name="rivals"/);

  await a.post(`${url}/results`, form({ value: '1', match: 'new', rivals: '' }), { from: url });
  assert.match((await a.get(url)).text, /Elige contra quién has jugado/);
  assert.equal(store.listMatches(smash).length, 0);

  await a.post(`${url}/results`, form({ value: '1', match: 'new', rivals: beto.id }), { from: url });
  const [match] = store.listMatches(smash);
  assert.match((await a.get(url)).text, /Partida 1 contra Beto/);
  assert.doesNotMatch((await c.get('/party')).text, /falta tu puesto/);
  assert.match((await b.get('/party')).text, new RegExp(`contra Ana y falta tu puesto[^]*href="${url}\\?match=${match.id}"`));
  assert.match((await b.get(url)).text, new RegExp(`value="${match.id}" required +checked`));

  // The match is reserved for the rival, but the admin can record the position for them.
  assert.throws(() => store.addResult({ game: smash, player: cris, value: '2', match: match.id }), /already full/);
  const adminForm = (await (await adminBrowser()).get(`/admin/games/${smash.id}/results`)).text;
  assert.doesNotMatch(adminForm.match(new RegExp(`<input[^>]*name="match" value="${match.id}"[^>]*>`))[0], /disabled/);

  await b.post(`${url}/results`, form({ value: '2', match: match.id }), { from: url });
  assert.doesNotMatch((await b.get('/party')).text, /falta tu puesto/);
});

test('a match keeps its rivals after its game becomes one on one', async () => {
  const game = { name: 'Smash Bros', type: 'position' };
  store.updateGame(smash.id, { ...game, maxPlayers: '4' });
  const cris = store.listPlayers(partyId)[2];
  const rivals = [String(beto.id), String(cris.id)];
  const id = store.addResult({ game: store.getGame(smash.id), player: ana, value: '1', match: 'new', rivals });
  store.updateGame(smash.id, { ...game, maxPlayers: '2' });
  const page = (await (await playerBrowser(ana)).get(`/results/${id}`)).text;
  assert.equal(page.match(/type="checkbox" name="rivals"[^>]* checked>/g).length, 2);
  const [match] = store.listMatches(store.getGame(smash.id));
  store.correctResult(id, { value: '2', match: match.id, rivals }, 'player');
  assert.deepEqual(store.getResult(id).rivals, ['Beto', 'Cris']);
});

test('matches between the same players show their time and the positions already recorded', async () => {
  const setTime = db.prepare('UPDATE results SET created_at = ? WHERE id = ?');
  for (const [value, time] of [['1', '2026-12-27T20:15:00Z'], ['2', '2026-12-27T20:40:00Z']]) {
    setTime.run(time, store.addResult({ game: smash, player: ana, value, match: 'new', rivals: String(beto.id) }));
  }
  const b = await playerBrowser(beto);
  const { dateTime } = translators.es;
  const [early, late] = ['2026-12-27T20:15:00Z', '2026-12-27T20:40:00Z'].map(dateTime);
  const home = (await b.get('/party')).text;
  assert.ok(home.includes(`${early}, Ana 1.º`) && home.includes(`${late}, Ana 2.º`));
  const game = (await b.get(`/games/${smash.id}`)).text;
  assert.ok(game.includes(`<small>${early}</small>`) && game.includes(`<small>${late}</small>`));
});

test('creating a match that may be a duplicate warns, and moving the result merges both', async () => {
  const [a, b] = [await playerBrowser(ana), await playerBrowser(beto)];
  const url = `/games/${smash.id}`;
  const warning = /flash-warning[^]*La partida 1 tiene los mismos jugadores/;
  const create = async (who, value, rival) => {
    await who.post(`${url}/results`, form({ value, match: 'new', rivals: rival.id }), { from: url });
    return (await who.get(url)).text;
  };
  assert.doesNotMatch(await create(a, '1', beto), warning);
  // A second match in a row by the same player is not a duplicate.
  assert.doesNotMatch(await create(a, '1', beto), /tiene los mismos jugadores/);
  store.deleteResult(store.partySummary(partyId).results[0].id);

  assert.match(await create(b, '2', ana), warning);
  const [created, first] = store.listMatches(smash);
  const { id } = created.entries[0];
  await b.post(`/results/${id}`, form({ value: '2', match: first.id }));
  assert.deepEqual(store.listMatches(smash).map((m) => m.entries.length), [2]);
});

test('free for all: a match takes several rivals, up to its limit and only from the party', async () => {
  store.addPlayers(partyId, Array.from({ length: 30 }, (_, i) => `Extra ${i}`).join('\n'));
  store.createGame(partyId, { name: 'Bomberman', type: 'position', maxPlayers: '3' });
  store.createGame(partyId, { name: 'Micro Machines', type: 'position' });
  const [bomberman, micro] = ['Bomberman', 'Micro Machines'].map((name) => store.listGames(partyId).find((g) => g.name === name));
  const others = store.listPlayers(partyId).filter((p) => p.id !== ana.id);
  const ids = (players) => players.map((p) => String(p.id));
  const add = (game, rivals) => store.addResult({ game, player: ana, value: '1', match: 'new', rivals });

  assert.throws(() => add(bomberman, ids(others.slice(0, 3))), /up to \{limit\} players/);
  store.createParty({ name: 'Other', copyFrom: partyId, copyPlayers: '1' });
  const stranger = db.prepare('SELECT id FROM players WHERE party_id <> ? ORDER BY id DESC').pluck().get(partyId);
  assert.throws(() => add(bomberman, String(stranger)), { status: 404 });
  assert.throws(() => add(bomberman, 'nobody'), { status: 404 });

  // Every rival of a big match fits in the form.
  const a = await playerBrowser(ana);
  const data = form({ value: '1', match: 'new', rivals: '' });
  ids(others).forEach((id) => data.append('rivals', id));
  await a.post(`/games/${micro.id}/results`, data);
  assert.equal(store.listMatches(micro)[0].players.length, others.length + 1);
});

test('the rivals of a match can be edited, except those who have recorded, and the change is kept', async () => {
  const cris = store.listPlayers(partyId)[2];
  const id = store.addResult({ game: smash, player: ana, value: '1', match: 'new', rivals: String(beto.id) });
  const [match] = store.listMatches(smash);
  const a = await playerBrowser(ana);
  const url = `/results/${id}`;

  await a.post(url, form({ value: '1', match: match.id, rivals: beto.id }), { from: url });
  assert.equal(store.listChanges(id).length, 0);
  await a.post(url, form({ value: '1', match: match.id, rivals: cris.id }), { from: url });
  assert.deepEqual(store.getResult(id).rivals, ['Cris']);
  assert.match((await a.get(url)).text, /Rivales: de Beto a Cris/);
  assert.equal(store.listPendingMatches(beto.id).length, 0);

  store.addResult({ game: smash, player: cris, value: '2', match: match.id });
  await a.post(url, form({ value: '1', match: match.id, rivals: beto.id }), { from: url });
  assert.match((await a.get(url)).text, /Cris ya ha apuntado su puesto/);
  assert.deepEqual(store.getResult(id).rivals, ['Cris']);

  // Malformed lists are rejected, and so is any change once the admin has corrected the result.
  await a.post(url, form({ value: '1', match: match.id, 'rivals[a]': cris.id }), { from: url });
  assert.match((await a.get(url)).text, /No se ha podido leer el formulario/);
  store.correctResult(id, { value: '2', match: match.id }, 'admin');
  db.prepare('DELETE FROM results WHERE player_id = ?').run(cris.id);
  await a.post(url, form({ value: '2', match: match.id, rivals: beto.id }), { from: url });
  assert.deepEqual(store.getResult(id).rivals, ['Cris']);
});

test('a player chooses an avatar and it is shown in the rankings', async () => {
  const b = await playerBrowser(ana);
  const picker = await b.get('/avatar');
  assert.equal(picker.status, 200);
  assert.match(picker.text, /Fantasma/);
  assert.equal(picker.text.match(/ checked>/g).length, 1);

  assert.equal((await b.post('/avatar', { avatar: 'ghost' }, { from: '/avatar' })).location, '/party');
  assert.equal(store.getPlayer(ana.id).avatar, 'ghost');
  store.setAvatar(beto.id, 'owl');
  const other = await playerBrowser(beto);
  assert.match((await other.get('/ranking')).text, /\/avatars\/ghost\.svg/);

  assert.equal((await b.post('/avatar', { avatar: '../x' }, { from: '/avatar' })).location, '/avatar');
  assert.match((await b.get('/avatar')).text, /Elige un avatar\./);
  assert.equal(store.getPlayer(ana.id).avatar, 'ghost');
  assert.equal((await browser().post('/avatar', { avatar: 'owl' })).location, '/');

  const copy = store.createParty({ name: 'Next', copyFrom: partyId, copyPlayers: true });
  assert.deepEqual(store.listPlayers(copy).map((p) => p.avatar), ['ghost', 'owl', null]);
});

test('the player or the admin adds a Telegram user name, which other players do not see', async () => {
  const b = await playerBrowser(ana);
  assert.match((await b.get('/party')).text, /Añadir tu Telegram/);
  assert.equal((await b.post('/telegram', { telegram: ' https://t.me/Ana_85/ ' }, { from: '/telegram' })).location, '/party');
  assert.equal(store.getPlayer(ana.id).telegram, 'Ana_85');
  assert.match((await b.get('/party')).text, /Tu Telegram: @Ana_85/);
  assert.match((await b.get('/telegram')).text, /value="@Ana_85"/);

  for (const telegram of ['ana', '@ana 85', '612345678', 'https://example.com/ana_85', 'https://t.me/+abcdefgh', 'ana_85"><b>']) {
    assert.equal((await b.post('/telegram', { telegram }, { from: '/telegram' })).location, '/telegram', telegram);
  }
  assert.match((await b.get('/telegram')).text, /Eso no es un usuario de Telegram/);
  assert.equal(store.getPlayer(ana.id).telegram, 'Ana_85');

  const page = `/admin/parties/${partyId}/players`;
  const url = `/admin/players/${beto.id}/telegram`;
  assert.equal((await b.post(url, { telegram: '@beto_90' })).location, '/admin/login');
  const admin = await adminBrowser();
  assert.equal((await admin.post(url, { telegram: '@beto_90' }, { from: page })).location, page);
  assert.match((await admin.get(page)).text, /href="https:\/\/t\.me\/beto_90"/);

  const other = await playerBrowser(beto);
  for (const path of ['/party', '/ranking', `/games/${tetris.id}`, `/games/${smash.id}`]) {
    assert.doesNotMatch((await other.get(path)).text, /Ana_85/, path);
  }

  const copy = store.createParty({ name: 'Next', copyFrom: partyId, copyPlayers: true });
  assert.deepEqual(store.listPlayers(copy).map((p) => p.telegram), ['Ana_85', 'beto_90', null]);
  await admin.post(url, { telegram: '' }, { from: page });
  assert.equal(store.getPlayer(beto.id).telegram, null);
  assert.equal((await browser().post('/telegram', { telegram: '@ana_85' })).location, '/');
});

test('every avatar is a complete drawing', async (t) => {
  // The app blocks SVG in sharp, because nobody can upload one.
  const svgLoader = { operation: ['VipsForeignLoadSvg'] };
  sharp.unblock(svgLoader);
  t.after(() => sharp.block(svgLoader));
  for (const { id } of avatars) {
    const res = await browser().get(`/avatars/${id}.svg`);
    assert.equal(res.type, 'image/svg+xml; charset=utf-8', id);
    assert.doesNotMatch(res.text, /undefined/, id);
    const { width, height } = await sharp(Buffer.from(res.text)).metadata();
    assert.deepEqual([width, height], [16, 16], id);
  }
  assert.equal((await browser().get('/avatars/nope.svg')).status, 404);
  const malformed = await browser().get('/avatars/%c0.svg');
  assert.equal(malformed.status, 400);
  assert.match(malformed.text, /Petición no válida/);
});

test('a player cannot change a result after the admin corrects it', async () => {
  const [b, admin] = [await playerBrowser(ana), await adminBrowser()];
  const id = store.addResult({ game: tetris, player: ana, value: '999' });
  const url = `/results/${id}`;
  await b.post(url, form({ value: '900' }), { from: url });
  assert.equal(store.getResult(id).value, 900);

  await admin.post(`/admin/results/${id}`, { value: '10' });
  const page = (await b.get(url)).text;
  assert.match(page, /ya no puedes cambiarlo/);
  assert.doesNotMatch(page, /<input class="score-input"/);
  await b.post(url, form({ value: '999' }), { from: url });
  assert.equal(store.getResult(id).value, 10);
  assert.equal(store.listChanges(id).length, 2);

  await admin.post(`/admin/results/${id}`, { value: '20' });
  assert.equal(store.getResult(id).value, 20);
});

test('the admin sees the matches that a single player has recorded, until a rival records theirs', async () => {
  const [a, admin] = [await playerBrowser(ana), await adminBrowser()];
  const page = `/admin/parties/${partyId}`;
  store.addResult({ game: smash, player: ana, value: '1', match: 'new', rivals: String(beto.id) });
  const marked = (await admin.get(page)).text;
  assert.match(marked, /Partidas apuntadas por un solo jugador: 1/);
  assert.match(marked, /Falta: Beto/);
  assert.match(marked, /<li class="unconfirmed">/);
  assert.doesNotMatch((await a.get('/party')).text, /un solo jugador/);

  const [match] = store.listMatches(smash);
  store.addResult({ game: smash, player: beto, value: '2', match: String(match.id) });
  assert.doesNotMatch((await admin.get(page)).text, /un solo jugador|class="unconfirmed"/);
});

/** A deadline as the settings form sends it. */
const inHours = (hours) => {
  const date = new Date(Date.now() + hours * 3600_000);
  return new Date(date - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
};
const endVoting = () => db.prepare("UPDATE parties SET voting_ends_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(partyId);

test('players vote until the deadline and the admin opens the party with the chosen games', async () => {
  const admin = await adminBrowser();
  const root = `/admin/parties/${partyId}`;
  await admin.post(`${root}/settings`, { name: 'Party', status: 'voting', votingEndsAt: inHours(2), gamesToPlay: 1 }, { from: `${root}/settings` });
  assert.equal(store.getParty(partyId).status, 'voting');

  const player = await playerBrowser(ana);
  let page = (await player.get('/party')).text;
  assert.match(page, /Vota los juegos/);
  assert.match(page, /Solo se jugará 1 juego/);
  assert.doesNotMatch(page, /pts/);
  const vote = (tetrisPosition, smashPosition) =>
    player.post('/votes', { [`position-${tetris.id}`]: tetrisPosition, [`position-${smash.id}`]: smashPosition });
  await vote('2', '1');
  assert.deepEqual(store.listVotes(ana.id), [smash.id, tetris.id]);
  await vote('1', '1');
  assert.deepEqual(store.listVotes(ana.id), [smash.id, tetris.id]);
  await vote('1', '');
  assert.deepEqual(store.listVotes(ana.id), [tetris.id]);

  // No results while voting.
  await player.post(`/games/${tetris.id}/results`, form({ value: '100' }));
  assert.equal(store.partySummary(partyId).results.length, 0);
  assert.match((await player.get('/party')).text, /todavía está eligiendo los juegos/);

  page = (await admin.get(`${root}/voting`)).text;
  assert.match(page, /Han votado 1 de 3/);
  assert.match(page, /Falta: Beto y Cris/);

  endVoting();
  await vote('', '1');
  assert.deepEqual(store.listVotes(ana.id), [tetris.id]);
  page = (await player.get('/party')).text;
  assert.match(page, /Las votaciones han terminado/);
  assert.match(page, /Tu opción número 1/);
  assert.match(page, /2 pts</);

  await admin.post(`${root}/selection`, {}, { from: `${root}/voting` });
  assert.equal(store.getParty(partyId).status, 'voting');
  await admin.post(`${root}/selection`, { games: tetris.id }, { from: `${root}/voting` });
  assert.equal(store.getParty(partyId).status, 'open');

  page = (await player.get('/party')).text;
  assert.match(page, /Tetris/);
  assert.doesNotMatch(page, /Smash Bros/);
  assert.equal((await player.get(`/games/${smash.id}`)).status, 404);
  await player.post(`/games/${tetris.id}/results`, form({ value: '100' }));
  assert.equal(store.partySummary(partyId).results.length, 1);
  assert.match((await admin.get(`${root}/games`)).text, /No elegido para jugar/);

  // A game with results stays even if it is not chosen.
  await admin.post(`${root}/selection`, { games: smash.id }, { from: `${root}/voting` });
  assert.deepEqual(store.partySummary(partyId).games.map((g) => g.name), ['Smash Bros', 'Tetris']);
});

test('voting needs a deadline in the future, but its settings can be saved once it has ended', () => {
  const vote = (votingEndsAt) => store.updateParty(partyId, { name: 'Party', status: 'voting', votingEndsAt, gamesToPlay: 1 });
  assert.throws(() => vote(''), /Choose when voting ends/);
  assert.throws(() => vote('tomorrow'), /not valid/);
  assert.throws(() => vote(inHours(-1)), /in the future/);
  assert.throws(() => store.updateParty(partyId, { name: 'Party' }), /status/);
  vote(inHours(1));
  endVoting();
  const ended = new Date('2020-01-01T00:00:00Z');
  const unchanged = new Date(ended - ended.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  vote(unchanged);
  store.updateParty(partyId, { name: 'Party', status: 'closed' });
  assert.throws(() => vote(unchanged), /in the future/);
});

test('a player only votes for games of their own party', () => {
  store.updateParty(partyId, { name: 'Party', status: 'voting', votingEndsAt: inHours(1), gamesToPlay: 2 });
  const other = store.createParty({ name: 'Other' });
  store.createGame(other, { name: 'Pong', type: 'points' });
  assert.throws(() => store.setVotes(ana, [tetris.id, store.listGames(other)[0].id]), /no longer in the party/);
  assert.deepEqual(store.listVotes(ana.id), []);
});

test('the same game cannot be voted twice', async () => {
  store.updateParty(partyId, { name: 'Party', status: 'voting', votingEndsAt: inHours(1), gamesToPlay: 2 });
  const b = await playerBrowser(ana);
  await b.post('/votes', { [`position-${tetris.id}`]: '1', [`position-0${tetris.id}`]: '2' }, { from: '/party' });
  assert.match((await b.get('/party')).text, /un puesto distinto/);
  assert.deepEqual(store.listVotes(ana.id), []);
});

test('votes count by preference, the best games are proposed and ties are pointed out', async () => {
  store.createGame(partyId, { name: 'Pong', type: 'points' });
  const pong = store.listGames(partyId).find((g) => g.name === 'Pong');
  const cris = store.listPlayers(partyId)[2];
  const open = (gamesToPlay) =>
    store.updateParty(partyId, { name: 'Party', status: 'voting', votingEndsAt: inHours(1), gamesToPlay });
  const points = () => store.votingSummary(partyId).tally.map((row) => [row.game.name, row.points]);
  const tied = () => store.votingSummary(partyId).tiedAtCut.map((g) => g.name);
  for (const count of ['', '0', '1.5', '100']) assert.throws(() => open(count), /between 1 and 99/);

  open('1');
  assert.deepEqual(tied(), []); // Nobody has voted yet.
  store.setVotes(ana, [tetris.id, pong.id, smash.id]);
  store.setVotes(beto, [pong.id, tetris.id]);
  assert.deepEqual(points(), [['Pong', 5], ['Tetris', 5], ['Smash Bros', 1]]);
  assert.deepEqual(tied(), ['Pong', 'Tetris']);
  store.setVotes(cris, [tetris.id]);
  assert.deepEqual(points(), [['Tetris', 8], ['Pong', 5], ['Smash Bros', 1]]);
  assert.deepEqual(tied(), []);

  const page = (await (await adminBrowser()).get(`/admin/parties/${partyId}/voting`)).text;
  assert.deepEqual([...page.matchAll(/name="games" value="(\d+)" checked/g)].map((m) => Number(m[1])), [tetris.id]);
  assert.match(page, /Ana \(1\.º\), Cris \(1\.º\), Beto \(2\.º\)/);

  // Deleting a game moves up the ones below it.
  store.deleteGame(tetris.id);
  assert.deepEqual(points(), [['Pong', 4], ['Smash Bros', 1]]);
});

test('scripts and styles have an address that changes with their content', async () => {
  const page = (await browser().get('/')).text;
  const [address] = page.match(/\/assets\/\w+\/app\.js/);
  assert.equal(page.match(/\/assets\/\w+\//g).length, 3);
  const res = await fetch(base + address);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control'), /max-age=31536000, immutable/);
  assert.equal((await browser().get('/assets/000000000000/app.js')).status, 404);
  assert.equal((await browser().get('/app.js')).status, 404);

  const dir = path.join(dataDir, 'assets');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'app.js'), 'one');
  const before = assetsPath(dir);
  assert.equal(assetsPath(dir), before);
  fs.writeFileSync(path.join(dir, 'app.js'), 'two');
  assert.notEqual(assetsPath(dir), before);
});

test('the admin sees the version in use, and players do not', async () => {
  assert.match((await (await adminBrowser()).get('/admin')).text, /Versión 0198b44</);
  assert.doesNotMatch((await (await playerBrowser(ana)).get('/party')).text, /Versión/);
  assert.equal(loadConfig({ ...env, APP_VERSION: undefined }).version, 'dev');
});
