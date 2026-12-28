import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { networkOf } from '../src/auth.js';
import { avatars } from '../src/avatars.js';
import { loadConfig } from '../src/config.js';

const env = { ADMIN_USER: 'boss', ADMIN_PASSWORD: 'a-long-password', TRUST_PROXY: '1' };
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
    stream: (url, body, headers) => request(url, { method: 'POST', body, duplex: 'half', headers: { origin: base, ...headers } }),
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

test('a player cannot use the admin', async () => {
  const b = await playerBrowser(ana);
  assert.equal((await b.get('/admin')).location, '/admin/login');
});

test('every admin page loads', async () => {
  const id = store.addResult({ game: smash, player: ana, value: '1', match: 'new' });
  const admin = await adminBrowser();
  const root = `/admin/parties/${partyId}`;
  for (const url of ['/admin', root, `${root}/players`, `${root}/games`, `${root}/ranking`, `${root}/settings`,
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
      store.updateParty(partyId, { name: 'Party', isOpen: false });
      closed = true;
    },
  });
  await b.stream(url, body, { 'content-type': 'multipart/form-data; boundary=x' });
  assert.match((await b.get(`/games/${tetris.id}`)).text, /cerrada/);
  assert.equal(store.partySummary(partyId).results.length, 0);
});

test('a position stays valid after the game loses positions', () => {
  store.updateGame(smash.id, { name: 'Smash Bros', type: 'position', maxPlayers: '4' });
  const id = store.addResult({ game: store.getGame(smash.id), player: ana, value: '4', match: 'new' });
  store.updateGame(smash.id, { name: 'Smash Bros', type: 'position', maxPlayers: '2' });
  const [match] = store.listMatches(store.getGame(smash.id));
  store.correctResult(id, { value: '4', match: String(match.id), photo: 'x.jpg' }, 'player');
  assert.equal(store.getResult(id).photo, 'x.jpg');
  assert.throws(() => store.correctResult(id, { value: '3', match: String(match.id) }, 'player'), /position between/);
});

test('two players with the same position see the conflict until the admin fixes it', async () => {
  const [a, b, admin] = [await playerBrowser(ana), await playerBrowser(beto), await adminBrowser()];
  const url = `/games/${smash.id}`;
  await a.post(`${url}/results`, form({ value: '1', match: 'new' }), { from: url });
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
  const add = (player, value, match) => store.addResult({ game: smash, player, value, match });
  add(ana, '1', 'new');
  const [match] = store.listMatches(smash);
  assert.throws(() => add(ana, '2', match.id), /already has a position/);
  assert.throws(() => add(beto, '3', match.id), /position between/);
  add(beto, '2', match.id);
  assert.throws(() => add(store.listPlayers(partyId)[2], '1', match.id), /already full/);
});

test('moving a result to another match deletes the one left empty', () => {
  store.addResult({ game: smash, player: ana, value: '1', match: 'new' });
  const second = store.addResult({ game: smash, player: beto, value: '2', match: 'new' });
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

  store.updateParty(partyId, { name: 'Party', isOpen: false });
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
  await b.post(`/games/${smash.id}/results`, form({ value: '8', match: 'new' }));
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

  store.updateParty(partyId, { name: 'Party', isOpen: false });
  await a.post(url, form({ value: '999' }), { from: url });
  assert.equal(store.getResult(id).value, 200);

  await admin.post(`/admin/results/${id}/delete`);
  assert.equal(fs.existsSync(path.join(dataDir, 'photos', firstPhoto)), false);
});

test('a player can fix a conflict by correcting their own position', async () => {
  store.addResult({ game: smash, player: ana, value: '1', match: 'new' });
  const [match] = store.listMatches(smash);
  const id = store.addResult({ game: smash, player: beto, value: '1', match: String(match.id) });
  const b = await playerBrowser(beto);
  assert.match((await b.get('/party')).text, new RegExp(`href="/results/${id}"`));
  await b.post(`/results/${id}`, form({ value: '2', match: match.id }));
  assert.equal(store.partySummary(partyId).conflicts.length, 0);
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
