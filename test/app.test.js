import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const env = { ADMIN_USER: 'jefe', ADMIN_PASSWORD: 'una-clave-larga', TRUST_PROXY: '1' };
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
  Object.entries(fields).forEach(([k, v]) => data.append(k, v, ...(v instanceof Blob ? ['foto.png'] : [])));
  return data;
};

test('no arranca sin una contraseña de admin suficiente', () => {
  assert.throws(() => loadConfig({ ADMIN_USER: 'a' }), /ADMIN_PASSWORD/);
  assert.throws(() => loadConfig({ ADMIN_USER: 'a', ADMIN_PASSWORD: 'corta' }), /ADMIN_PASSWORD/);
});

test('el admin exige sesión y limita los intentos fallidos', async () => {
  const b = browser();
  assert.equal((await b.get(`/admin/parties/${partyId}`)).location, '/admin/login');
  assert.equal((await b.post(`/admin/parties/${partyId}/borrar`)).location, '/admin/login');
  assert.equal(store.getParty(partyId).name, 'Party');
  for (let i = 0; i < 10; i++) await b.post('/admin/login', { user: 'jefe', password: 'mal' }, { from: '/admin/login' });
  const blocked = await b.post('/admin/login', { user: env.ADMIN_USER, password: env.ADMIN_PASSWORD });
  assert.equal(blocked.status, 429);
});

test('un participante no puede usar el admin', async () => {
  const b = await playerBrowser(ana);
  assert.equal((await b.get('/admin')).location, '/admin/login');
});

test('todas las páginas del admin cargan', async () => {
  const id = store.addResult({ game: smash, player: ana, value: '1', match: 'new' });
  const admin = await adminBrowser();
  const root = `/admin/parties/${partyId}`;
  for (const url of ['/admin', root, `${root}/participantes`, `${root}/juegos`, `${root}/ranking`, `${root}/ajustes`,
    `/admin/juegos/${smash.id}/resultados`, `/admin/juegos/${tetris.id}/resultados`, `/admin/resultados/${id}`]) {
    assert.equal((await admin.get(url)).status, 200, url);
  }
  assert.equal((await admin.get('/admin/parties/9999')).status, 404);
});

test('se entra con el código, con o sin guion y en minúsculas', async () => {
  const code = ana.code.toLowerCase();
  const res = await browser().post('/entrar', { code: `${code.slice(0, 4)}-${code.slice(4)}` });
  assert.equal(res.location, '/party');
  const b = browser();
  await b.post('/entrar', { code: 'NOEXISTE' });
  assert.match((await b.get('/')).text, /Ese código no existe/);
});

test('regenerar el acceso anula el enlace, el código y las sesiones', async () => {
  const b = await playerBrowser(ana);
  const admin = await adminBrowser();
  await admin.post(`/admin/participantes/${ana.id}/regenerar`);
  assert.equal((await b.get('/party')).location, '/');
  assert.equal((await b.get(`/u/${ana.token}`)).status, 404);
  assert.equal(store.findPlayerByCode(ana.code), undefined);
  await playerBrowser(store.getPlayer(ana.id));
});

test('se guardan todos los intentos y cuenta el mejor', async () => {
  const b = await playerBrowser(ana);
  const url = `/juegos/${tetris.id}`;
  for (const value of ['15.000', '900']) {
    assert.equal((await b.post(`${url}/resultados`, form({ value }), { from: url })).location, url);
  }
  const page = await b.get(url);
  assert.match(page.text, /15\.000 pts/);
  assert.match(page.text, /900 pts/);
  assert.equal(store.partySummary(partyId).gameRankings.find((g) => g.game.id === tetris.id).rows[0].best, 15000);

  await b.post(`${url}/resultados`, form({ value: 'mucho' }), { from: url });
  assert.match((await b.get(url)).text, /solo con números/);
  assert.equal(store.partySummary(partyId).results.length, 2);
});

test('la foto se guarda sin metadatos y solo la ven su autor y el admin', async () => {
  const picture = await sharp({ create: { width: 40, height: 20, channels: 3, background: 'red' } })
    .withExif({ IFD0: { Copyright: 'secreto' } }).png().toBuffer();
  const b = await playerBrowser(ana);
  const url = `/juegos/${tetris.id}`;
  await b.post(`${url}/resultados`, form({ value: '10', photo: new Blob([picture], { type: 'image/png' }) }), { from: url });
  const [result] = store.partySummary(partyId).results;
  const file = path.join(dataDir, 'photos', result.photo);
  assert.equal((await sharp(file).metadata()).exif, undefined);

  const photo = `/fotos/${result.id}`;
  assert.equal((await b.get(photo)).type, 'image/jpeg');
  assert.equal((await (await playerBrowser(beto)).get(photo)).status, 404);
  assert.equal((await browser().get(photo)).status, 404);
  const admin = await adminBrowser();
  assert.equal((await admin.get(photo)).status, 200);

  await admin.post(`/admin/resultados/${result.id}/borrar`);
  assert.equal(fs.existsSync(file), false);
});

test('rechaza archivos que no son fotos', async () => {
  const b = await playerBrowser(ana);
  const url = `/juegos/${tetris.id}`;
  for (const content of ['hola', '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>']) {
    await b.post(`${url}/resultados`, form({ value: '10', photo: new Blob([content], { type: 'image/png' }) }), { from: url });
    assert.match((await b.get(url)).text, /No se ha podido leer la foto/);
  }
  assert.equal(store.partySummary(partyId).results.length, 0);
});

test('dos jugadores con el mismo puesto ven el conflicto hasta que el admin lo corrige', async () => {
  const [a, b, admin] = [await playerBrowser(ana), await playerBrowser(beto), await adminBrowser()];
  const url = `/juegos/${smash.id}`;
  await a.post(`${url}/resultados`, form({ value: '1', match: 'new' }), { from: url });
  const [match] = store.listMatches(smash);
  await b.post(`${url}/resultados`, form({ value: '1', match: match.id }), { from: url });

  for (const [who, page] of [[a, '/party'], [b, '/party'], [b, url], [admin, `/admin/parties/${partyId}`]]) {
    assert.match((await who.get(page)).text, /Puesto repetido/);
  }
  const cris = await playerBrowser(store.listPlayers(partyId)[2]);
  assert.doesNotMatch((await cris.get('/party')).text, /Puesto repetido/);

  const wrong = store.partySummary(partyId).results.find((r) => r.player_id === beto.id);
  await admin.post(`/admin/resultados/${wrong.id}`, { value: '2', match: match.id });
  assert.doesNotMatch((await a.get('/party')).text, /Puesto repetido/);
  assert.equal(store.partySummary(partyId).conflicts.length, 0);
});

test('una partida no admite repetir jugador, pasarse de jugadores ni puestos imposibles', () => {
  const add = (player, value, match) => store.addResult({ game: smash, player, value, match });
  add(ana, '1', 'new');
  const [match] = store.listMatches(smash);
  assert.throws(() => add(ana, '2', match.id), /Ya hay un puesto/);
  assert.throws(() => add(beto, '3', match.id), /entre 1 y 2/);
  add(beto, '2', match.id);
  assert.throws(() => add(store.listPlayers(partyId)[2], '1', match.id), /completa/);
});

test('mover un resultado a otra partida borra la que queda vacía', () => {
  store.addResult({ game: smash, player: ana, value: '1', match: 'new' });
  const second = store.addResult({ game: smash, player: beto, value: '2', match: 'new' });
  const first = store.listMatches(smash).at(-1);
  store.correctResult(second, { value: '2', match: String(first.id) });
  assert.deepEqual(store.listMatches(smash).map((m) => m.entries.length), [2]);
});

test('una party cerrada no admite resultados y nadie toca juegos de otra party', async () => {
  const otherId = store.createParty({ name: 'Otra', copyFrom: partyId, copyGames: '1', copyPlayers: '1' });
  assert.deepEqual(store.listPlayers(otherId).map((p) => p.name), ['Ana', 'Beto', 'Cris']);
  assert.notEqual(store.listPlayers(otherId)[0].token, ana.token);
  const b = await playerBrowser(ana);
  assert.equal((await b.get(`/juegos/${store.listGames(otherId)[0].id}`)).status, 404);

  store.updateParty(partyId, { name: 'Party', isOpen: false });
  await b.post(`/juegos/${tetris.id}/resultados`, form({ value: '10' }));
  assert.equal(store.partySummary(partyId).results.length, 0);
});

test('rechaza formularios enviados desde otra web', async () => {
  const admin = await adminBrowser();
  const url = `/admin/parties/${partyId}/borrar`;
  assert.equal((await admin.post(url, {}, { headers: { origin: 'https://malo.example' } })).status, 403);
  assert.equal((await admin.post(url, {}, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal(store.getParty(partyId).name, 'Party');
});

test('los nombres se muestran escapados', async () => {
  store.addPlayers(partyId, '<script>x</script>');
  const page = await (await playerBrowser(ana)).get('/ranking');
  assert.doesNotMatch(page.text, /<script>x/);
});
