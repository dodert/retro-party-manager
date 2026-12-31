import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach } from 'node:test';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

const TOKEN = '123:test-token';
const env = { ADMIN_USER: 'boss', ADMIN_PASSWORD: 'a-long-password', TELEGRAM_BOT_TOKEN: TOKEN, BASE_URL: 'https://party.example.com' };
const CHAT = { id: -1001234567890, title: 'Retro <group>', is_forum: true };
let dataDir, fake, server, base, store, db, telegram, cookie;
let calls, replies;

const listen = (handler) => new Promise((resolve) => {
  const created = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(created));
});
// The first cookie only clears the previous session.
const sessionOf = (res) => res.headers.getSetCookie().at(-1).split(';')[0];
const urlOf = (s) => `http://127.0.0.1:${s.address().port}`;

before(async () => {
  // Stands in for Telegram: keeps the calls and answers what each test sets.
  fake = await listen(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const method = req.url.replace(`/bot${TOKEN}/`, '');
    const params = JSON.parse(body);
    calls.push({ method, params });
    const reply = replies[method];
    const result = (typeof reply === 'function' ? reply(params) : reply) ?? true;
    const failed = Boolean(result.error_code);
    res.writeHead(failed ? result.error_code : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(failed ? { ok: false, ...result } : { ok: true, result }));
  });
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'party-telegram-'));
  const created = createApp({ ...loadConfig({ ...env, DATA_DIR: dataDir }), telegramApi: urlOf(fake) });
  ({ store, db, telegram } = created);
  server = await listen(created.app);
  base = urlOf(server);
  const res = await fetch(`${base}/admin/login`, {
    method: 'POST', redirect: 'manual', headers: { origin: base }, body: new URLSearchParams({ user: env.ADMIN_USER, password: env.ADMIN_PASSWORD }),
  });
  cookie = sessionOf(res);
});
after(() => {
  for (const s of [server, fake]) {
    s.close();
    s.closeAllConnections();
  }
  db.close();
  fs.rmSync(dataDir, { recursive: true });
});

let partyId, page, ana, beto, tetris;
beforeEach(() => {
  calls = [];
  partyId = store.createParty({ name: 'Party' });
  page = `/admin/parties/${partyId}/telegram`;
  store.addPlayers(partyId, 'Ana\nBeto');
  store.createGame(partyId, { name: 'Pong', type: 'points' });
  store.createGame(partyId, { name: 'Tetris', type: 'points' });
  [ana, beto] = store.listPlayers(partyId);
  [, tetris] = store.listGames(partyId);
  let messageId = 500;
  replies = {
    sendMessage: () => ({ message_id: ++messageId }),
    getUpdates: () => [{ update_id: 1, message: { chat: CHAT, text: `/connect ${telegram.connectCode(partyId)}` } }, { update_id: 2, message: { chat: { id: 5 }, text: 'hi' } }, { update_id: 3, my_chat_member: {} }],
    getChat: CHAT,
    getMe: { id: 9, username: 'retro_bot' },
    getChatMember: { status: 'administrator', can_manage_topics: true },
    createForumTopic: { message_thread_id: 77 },
    createChatInviteLink: { invite_link: 'https://t.me/+abc_DEF-1' },
  };
});

const get = async (url, headers = { cookie }) => (await fetch(base + url, { headers })).text();
/** Sends a form and returns the message shown afterwards. */
async function post(url, body = {}) {
  const res = await fetch(base + url, {
    method: 'POST', redirect: 'manual', headers: { cookie, origin: base, referer: base + page }, body: new URLSearchParams(body),
  });
  assert.equal(res.status, 303);
  const flash = res.headers.getSetCookie().find((line) => line.startsWith('flash='));
  return JSON.parse(decodeURIComponent(flash.slice('flash='.length).split(';')[0]));
}
/** Leaves on only this news. */
const news = (chosen) => store.updateTelegramNews(partyId, chosen);
const connected = () => store.connectTelegram(partyId, { chatId: CHAT.id, title: CHAT.title, topicId: 77 });
async function sent() {
  await telegram.settled();
  return calls.filter((c) => c.method === 'sendMessage').map((c) => c.params);
}
const score = (player, game, value) => post(`/admin/games/${game.id}/results`, { playerId: player.id, value });

test('a token that is not valid stops the start without being shown', () => {
  assert.throws(() => loadConfig({ ...env, TELEGRAM_BOT_TOKEN: 'secret' }), (err) => /TELEGRAM_BOT_TOKEN/.test(err.message) && !err.message.includes('secret'));
  assert.equal(loadConfig({ ...env, TELEGRAM_BOT_TOKEN: ' ' }).telegramToken, null);
});

test('connecting finds the group, prepares its topics and posts in the closed one', async () => {
  assert.match(await get(page), new RegExp(`/connect ${telegram.connectCode(partyId)}`));
  await telegram.readUpdates();
  calls = [];
  assert.equal((await post(`${page}/connect`)).type, 'ok');
  assert.deepEqual(calls.map((c) => c.method), ['getChat', 'getMe', 'getChatMember', 'createForumTopic',
    'editGeneralForumTopic', 'createChatInviteLink', 'closeForumTopic', 'sendMessage']);
  const [message] = await sent();
  assert.equal(message.chat_id, CHAT.id);
  assert.equal(message.message_thread_id, 77);

  const html = await get(page);
  assert.match(html, /Retro &lt;group&gt;/);
  assert.match(html, /https:\/\/wa\.me\/\?text=[^"]*t\.me%2F%2Babc_DEF-1/);
  assert.ok(!html.includes(TOKEN));

  const login = await fetch(`${base}/u/${ana.token}`, { redirect: 'manual' });
  const session = sessionOf(login);
  assert.match(await get('/party', { cookie: session }), /href="https:\/\/t\.me\/\+abc_DEF-1"/);

  await post(`${page}/disconnect`);
  assert.equal(store.findTelegram(partyId).chat_id, null);
  assert.doesNotMatch(await get('/party', { cookie: session }), /t\.me/);
});

test('emptying the results topic replaces it with a new one and posts the rankings again', async () => {
  connected();
  news({ ranking: 1 });
  await score(ana, tetris, '10');
  await telegram.settled();
  calls = [];

  // Without the permission, nothing is deleted.
  assert.match((await post(`${page}/reset`)).text, /eliminar mensajes/);
  assert.ok(!calls.some((c) => c.method === 'deleteForumTopic'));
  assert.equal(store.findTelegram(partyId).topic_id, 77);

  replies.getChatMember = { status: 'administrator', can_manage_topics: true, can_delete_messages: true };
  replies.createForumTopic = { message_thread_id: 88 };
  assert.equal((await post(`${page}/reset`)).type, 'ok');
  assert.deepEqual(calls.filter((c) => c.method === 'deleteForumTopic').map((c) => c.params), [{ chat_id: CHAT.id, message_thread_id: 77 }]);
  const messages = await sent();
  assert.deepEqual(messages.map((m) => m.message_thread_id), [88, 88]);
  assert.match(messages[1].text, /Ana/);
  assert.equal(store.partySummary(partyId).results.length, 1);

  // It also works if the topic is already gone, but any other failure stops it.
  replies.deleteForumTopic = { error_code: 400, description: 'Bad Request: message thread not found' };
  assert.equal((await post(`${page}/reset`)).type, 'ok');
  calls = [];
  replies.deleteForumTopic = { error_code: 403, description: 'Forbidden' };
  assert.equal((await post(`${page}/reset`)).type, 'error');
  assert.ok(!calls.some((c) => c.method === 'createForumTopic'));
  await telegram.settled();
});

test('connecting explains what is missing in the group and changes nothing', async () => {
  const cases = [
    [{ getUpdates: [] }, /no ha llegado/],
    [{ getChat: { ...CHAT, is_forum: undefined } }, /Activa los temas/],
    [{ getChatMember: { status: 'administrator', can_manage_topics: false } }, /administrador/],
    [{ getChatMember: { status: 'member' } }, /administrador/],
    [{ getUpdates: { error_code: 401, description: 'Unauthorized' } }, /Unauthorized/],
  ];
  const initial = replies;
  for (const [reply, expected] of cases) {
    replies = { ...initial, ...reply };
    await telegram.readUpdates().catch(() => {});
    const flash = await post(`${page}/connect`);
    assert.equal(flash.type, 'error');
    assert.match(flash.text, expected);
  }
  assert.equal(store.findTelegram(partyId).chat_id, null);
  assert.ok(!calls.some((c) => c.method === 'createForumTopic'));
});

test('posts records and changes of leader, but not every score', async () => {
  connected();
  news({ voting: 1, records: 1, leader: 1, podium: 1 });
  await score(ana, tetris, '1000');
  await score(beto, tetris, '900');
  await score(ana, tetris, '950');
  assert.deepEqual(await sent(), []);

  await score(beto, tetris, '2000');
  const [message] = await sent();
  assert.match(message.text, /Nuevo récord en Tetris: Beto, 2\.000 pts/);
  assert.match(message.text, /Beto se pone en cabeza/);
  assert.equal(message.disable_notification, true);

  news({});
  await score(ana, tetris, '3000');
  assert.equal((await sent()).length, 1);
});

test('posts the voting, the chosen games and the podium, with names escaped', async () => {
  connected();
  news({ voting: 1, records: 1, leader: 1, podium: 1 });
  store.renamePlayer(ana.id, '<b>Ana & co');
  const settings = `/admin/parties/${partyId}/settings`;
  await post(settings, { name: 'Party', status: 'voting', votingEndsAt: '2099-01-01T20:00', gamesToPlay: 1 });
  await post(settings, { name: 'Party 2', status: 'voting', votingEndsAt: '2099-01-01T21:00', gamesToPlay: 1 });
  await post(`/admin/parties/${partyId}/selection`, { games: tetris.id });
  await score(ana, tetris, '1000');
  await post(settings, { name: 'Party 2', status: 'closed' });

  const texts = (await sent()).map((m) => m.text);
  assert.equal(texts.length, 3);
  assert.match(texts[0], /Votación abierta: Party/);
  assert.match(texts[1], /• Tetris/);
  assert.doesNotMatch(texts[1], /Pong/);
  assert.match(texts[2], /🥇 &lt;b&gt;Ana &amp; co: 100 pts/);
  assert.doesNotMatch(texts[2], /Beto/);
});

test('the news mention the players with a Telegram user name, but the rankings do not', async () => {
  connected();
  store.setTelegramUser(beto.id, '@beto_90');
  const all = { records: 1, leader: 1, podium: 1, ranking: 1, standings: 1 };
  news({ ...all, mentions: 1 });
  await score(ana, tetris, '1000');
  await score(beto, tetris, '2000');
  await score(ana, tetris, '3000');
  await post(`${page}/post`, { kind: 'ranking' });
  const settings = `/admin/parties/${partyId}/settings`;
  await post(settings, { name: 'Party', status: 'closed' });
  const texts = (await sent()).map((m) => m.text);
  const find = (pattern) => texts.filter((text) => pattern.test(text));
  assert.match(find(/Nuevo récord/)[0], /Tetris: @beto_90 \(Beto\), 2\.000 pts \(.*Ana\)/);
  assert.match(find(/Nuevo récord/)[0], /@beto_90 \(Beto\) se pone en cabeza/);
  assert.match(find(/Nuevo récord/)[1], /Ana, 3\.000 pts \(.*@beto_90 \(Beto\)\)/);
  assert.match(find(/Podio/i)[0], /🥈 @beto_90 \(Beto\): /);
  const boards = [...find(/Ranking/), ...calls.filter((c) => c.method === 'editMessageText').map((c) => c.params.text)];
  assert.ok(boards.length > 2);
  assert.ok(boards.every((text) => !text.includes('@beto_90')));

  assert.match(await get(page), /name="mentions" value="1" checked/);
  await post(`${page}/news`, all);
  await post(`${page}/post`, { kind: 'podium' });
  assert.match((await sent()).at(-1).text, /🥈 Beto: /);
});

test('a player without a user name connects Telegram from the bot and is mentioned by name', async () => {
  const session = { cookie: sessionOf(await fetch(`${base}/u/${beto.token}`, { redirect: 'manual' })) };
  const start = (text, chat = { id: 42, type: 'private' }, from = { id: 42 }) => {
    replies.getUpdates = [{ update_id: 10, message: { chat, from, text } }];
    calls = [];
    return telegram.readUpdates();
  };
  await telegram.readUpdates();
  const link = async () => (await get('/telegram', session)).match(/https:\/\/t\.me\/retro_bot\?start=([\w-]+)"/)?.[1];
  const code = await link();
  assert.ok(code.length <= 64 && !beto.token.includes(code));
  assert.equal(await link(), code);

  await start('/start');
  assert.match((await sent())[0].text, /no es válido/);
  await start('/start wrong', undefined, { id: 42, language_code: 'en' });
  assert.match((await sent())[0].text, /not valid/);
  await start(`/start ${code}`, CHAT);
  assert.deepEqual(await sent(), []);
  assert.equal(store.getPlayer(beto.id).telegram_id, null);

  // Someone who has blocked the bot is connected anyway.
  replies.sendMessage = { error_code: 403, description: 'Forbidden: bot was blocked by the user' };
  await start(`/start ${code}`);
  assert.equal(store.getPlayer(beto.id).telegram_id, 42);
  assert.equal(calls.find((c) => c.method === 'getUpdates').params.offset, 11);
  replies.sendMessage = { message_id: 1 };
  assert.match(await get('/telegram', session), /Telegram conectado/);
  assert.match(await get(`/admin/parties/${partyId}/players`), /Telegram conectado, sin @usuario/);

  connected();
  store.renamePlayer(beto.id, 'Beto <3');
  news({ records: 1, leader: 1, ranking: 1, mentions: 1 });
  await score(ana, tetris, '1000');
  await score(beto, tetris, '2000');
  const mention = '<a href="tg://user?id=42">Beto &lt;3</a>';
  const texts = (await sent()).map((m) => m.text);
  const [record] = texts.filter((text) => text.includes('Nuevo récord'));
  assert.ok(record.includes(`Tetris: ${mention}, 2.000 pts`));
  assert.ok(record.includes(`${mention} se pone en cabeza`));
  assert.equal(texts.filter((text) => text.includes('tg://')).length, 1);

  const copy = store.createParty({ name: 'Next', copyFrom: partyId, copyPlayers: true });
  assert.deepEqual(store.listPlayers(copy).map((p) => p.telegram_id), [null, 42]);
  await post(`${page}/news`, { records: 1 });
  await score(ana, tetris, '3000');
  assert.doesNotMatch((await sent()).at(-1).text, /tg:/);

  await fetch(`${base}/telegram/disconnect`, { method: 'POST', redirect: 'manual', headers: { ...session, origin: base } });
  assert.equal(store.getPlayer(beto.id).telegram_id, null);
  // With a user name, the admin can open a chat too.
  await start(`/start ${code}`, undefined, { id: 42, username: 'beto_90' });
  assert.equal(store.getPlayer(beto.id).telegram, 'beto_90');
});

test('the ranking is one message, edited with every change', async () => {
  connected();
  news({ ranking: 1 });
  store.updateTelegramGroup(partyId, { inviteLink: '', lang: 'en' });
  const edits = () => calls.filter((c) => c.method === 'editMessageText').map((c) => c.params);
  await score(ana, tetris, '10');
  await score(beto, tetris, '20');
  const [message, ...others] = await sent();
  assert.match(message.text, /Ranking of Party.*\n🥇 Ana.*\n\n<i>Updated: /s);
  assert.equal(message.disable_notification, true);
  assert.deepEqual(others, []);
  assert.equal(edits().length, 1);
  assert.equal(edits()[0].message_id, 501);
  assert.match(edits()[0].text, /🥇 Beto/);
  assert.equal(calls.filter((c) => c.method === 'pinChatMessage').length, 1);

  // A worse score changes nothing, and other changes are found later.
  await score(beto, tetris, '5');
  telegram.refreshAllBoards();
  await telegram.settled();
  assert.equal(edits().length, 1);
  store.renamePlayer(ana.id, 'Eva');
  telegram.refreshAllBoards();
  await telegram.settled();
  assert.match(edits()[1].text, /Eva/);

  // The admin posts it again: the new message replaces the old one.
  await post(`${page}/post`, { kind: 'ranking' });
  assert.equal((await sent())[1].disable_notification, false);
  assert.deepEqual(calls.filter((c) => c.method === 'deleteMessage').map((c) => c.params.message_id), [501]);
  await score(ana, tetris, '30');
  await telegram.settled();
  assert.equal(edits()[2].message_id, 502);
});

test('changes that arrive together edit the ranking once, and a deleted one is posted again', async () => {
  connected();
  news({ ranking: 1 });
  await score(ana, tetris, '10');
  await telegram.settled();
  calls = [];
  ['20', '30', '40'].forEach((value) => telegram.track(partyId, () => store.addResult({ game: tetris, player: beto, value })));
  await telegram.settled();
  assert.deepEqual(calls.map((c) => c.method), ['editMessageText']);

  replies.editMessageText = { error_code: 400, description: 'Bad Request: message to edit not found' };
  await score(ana, tetris, '50');
  assert.equal((await sent()).length, 1);
  assert.equal(store.findTelegram(partyId).ranking_message_id, 502);

  // Disconnecting with an update on its way does not stop the next group.
  telegram.track(partyId, () => store.addResult({ game: tetris, player: beto, value: '60' }));
  store.disconnectTelegram(partyId);
  await telegram.settled();
  connected();
  await score(ana, tetris, '70');
  assert.equal((await sent()).length, 2);
});

test('the ranking of each game is another message that is edited, with the link to the web, and who has not played is a third one', async () => {
  connected();
  news({ ranking: 1, standings: 1, missing: 1 });
  store.createGame(partyId, { name: 'Smash <Bros>', type: 'position' });
  const smash = store.listGames(partyId).find((g) => g.type === 'position');
  await score(ana, tetris, '1500');
  const messages = await sent();
  assert.equal(messages.length, 3);
  assert.deepEqual(calls.filter((c) => c.method === 'pinChatMessage').map((c) => c.params.message_id), [501, 502]);
  const [text, missing] = messages.slice(1).map((m) => m.text.split('\n\n<i>')[0]);
  assert.equal(text, ['<b>Ranking de cada juego de Party</b>', '', '<b>🎮 Tetris</b>', '🥇 Ana: 1.500 pts', '', 'Más detalles en la web: https://party.example.com'].join('\n'));
  assert.equal(missing, ['<b>Sin jugar en Party</b>', '', '<b>🎮 Tetris</b>', 'Beto', '',
    'Aún no ha jugado nadie: Pong y Smash &lt;Bros&gt;'].join('\n'));
  assert.ok(!text.includes(ana.token));

  // This result is recorded with a position, and changes the three messages.
  calls = [];
  telegram.track(partyId, () => store.addResult({ game: smash, player: beto, value: '1', match: 'new', rivals: String(ana.id) }));
  await telegram.settled();
  const edits = calls.filter((c) => c.method === 'editMessageText').map((c) => c.params);
  assert.deepEqual(edits.map((e) => e.message_id), [501, 502, 503]);
  assert.match(edits[1].text, /<b>🎮 Smash &lt;Bros&gt;<\/b>\n🥇 Beto\n/);
  assert.match(edits[2].text, /<b>🎮 Smash &lt;Bros&gt;<\/b>\nAna\n/);

  store.addResult({ game: tetris, player: beto, value: '1' });
  store.addResult({ game: smash, player: ana, value: '2', match: 'new', rivals: String(beto.id) });
  const pong = store.listGames(partyId).find((g) => g.name === 'Pong');
  [ana, beto].forEach((player) => store.addResult({ game: pong, player, value: '1' }));
  telegram.refreshAllBoards();
  await telegram.settled();
  assert.match(calls.findLast((c) => c.params.message_id === 503).params.text, /¡Todos han jugado a todo!/);
});

test('the ranking of each game always fits in a message', async () => {
  connected();
  news({ standings: 1 });
  const name = (kind, i) => `${kind} ${i} `.padEnd(60, 'x');
  store.addPlayers(partyId, Array.from({ length: 30 }, (_, i) => name('Player', i)).join('\n'));
  const players = store.listPlayers(partyId);
  const plain = (text) => text.replace(/<[^>]+>/g, '');
  for (const [count, isCut] of [[2, false], [60, true]]) {
    for (let i = store.listGames(partyId).length; i < count + 2; i++) store.createGame(partyId, { name: name('Game', i), type: 'points' });
    for (const game of store.listGames(partyId)) players.forEach((player, i) => store.addResult({ game, player, value: String(i) }));
    calls = [];
    telegram.refreshAllBoards();
    await telegram.settled();
    const { text } = calls.find((c) => c.params.text).params;
    assert.ok(plain(text).length <= 4096, `${plain(text).length}`);
    assert.match(text, /…y \d+ más/);
    assert.match(text, /https:\/\/party\.example\.com/);
    assert.equal(/Juegos que no caben aquí: \d+/.test(text), isCut);
  }
});

test('a message of the group can be turned off, and deleted without being posted again', async () => {
  connected();
  await post(`${page}/news`, { standings: 1 });
  await score(ana, tetris, '10');
  assert.equal((await sent()).length, 1);
  assert.doesNotMatch(await get(page), /value="missing">Borrar/);

  news({ standings: 1, missing: 1 });
  telegram.refreshAllBoards();
  assert.match((await sent())[1].text, /Sin jugar en Party/);
  assert.match(await get(page), /value="missing">Borrar/);

  // Without the permission it stays in the group, but is no longer updated, and can be tried again.
  replies.deleteMessage = { error_code: 400, description: "Bad Request: message can't be deleted" };
  assert.match((await post(`${page}/remove`, { board: 'missing' })).text, /permiso para eliminar mensajes/);
  assert.equal(store.findTelegram(partyId).notify_missing, 0);
  calls = [];
  replies.deleteMessage = true;
  assert.equal((await post(`${page}/remove`, { board: 'missing' })).type, 'ok');
  assert.deepEqual(calls.map((c) => [c.method, c.params.message_id]), [['deleteMessage', 502]]);
  await score(beto, tetris, '20');
  telegram.refreshAllBoards();
  await telegram.settled();
  assert.ok(!calls.some((c) => /Sin jugar en/.test(c.params.text)));
  assert.equal(store.findTelegram(partyId).notify_standings, 1);
  assert.equal((await post(`${page}/remove`, { board: 'missing' })).type, 'error');
  assert.equal((await post(`${page}/remove`, { board: 'chat_id' })).type, 'error');

  // One already deleted by hand is only forgotten, and turning it on posts it again.
  replies.deleteMessage = { error_code: 400, description: 'Bad Request: message to delete not found' };
  assert.equal((await post(`${page}/remove`, { board: 'standings' })).type, 'ok');
  calls = [];
  news({ standings: 1 });
  telegram.refreshAllBoards();
  assert.equal((await sent()).length, 1);
});

test('who has not played always fits in a message', async () => {
  connected();
  news({ missing: 1 });
  store.addPlayers(partyId, Array.from({ length: 30 }, (_, i) => `Player ${i} `.padEnd(60, 'x')).join('\n'));
  for (let i = 0; i < 60; i++) store.createGame(partyId, { name: `Game ${i} `.padEnd(60, 'x'), type: 'points' });
  for (const game of store.listGames(partyId).slice(1)) store.addResult({ game, player: ana, value: '1' });
  telegram.refreshAllBoards();
  const [{ text }] = await sent();
  assert.ok(text.replace(/<[^>]+>/g, '').length <= 4096);
  assert.match(text, /y 30 más[^]*Juegos que no caben aquí: \d+[^]*Aún no ha jugado nadie/);
});

test('waits when Telegram asks to, and a rejected message does not affect the web', async () => {
  connected();
  news({ voting: 1, records: 1, leader: 1, podium: 1 });
  store.addResult({ game: tetris, player: ana, value: '10' });
  let attempts = 0;
  replies.sendMessage = () => (++attempts === 1 ? { error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 0.05 } } : { message_id: 1 });
  assert.equal((await score(beto, tetris, '20')).type, 'ok');
  await telegram.settled();
  assert.equal(attempts, 2);

  replies.sendMessage = { error_code: 403, description: 'bot was kicked' };
  assert.equal((await score(ana, tetris, '30')).type, 'ok');
  await telegram.settled();
  assert.match(await get(page), /bot was kicked/);
  assert.match((await post(`${page}/post`, { kind: 'ranking' })).text, /bot was kicked/);
  replies.sendMessage = { message_id: 1 };
  assert.equal((await post(`${page}/post`, { kind: 'ranking' })).type, 'ok');
  assert.equal((await post(`${page}/post`, { kind: 'podium' })).type, 'error');
  assert.doesNotMatch(await get(page), /bot was kicked/);
});

test('only accepts invitation links of Telegram', async () => {
  for (const inviteLink of ['javascript:alert(1)', 'https://example.com/x', 'https://t.me.example.com/x', 'https://t.me/x"y']) {
    assert.equal((await post(`${page}/group`, { inviteLink, lang: 'es' })).type, 'error', inviteLink);
  }
  assert.equal((await post(`${page}/group`, { inviteLink: 'https://t.me/+abc', lang: 'es' })).type, 'ok');
});

test('test results reach the group like the ones of the players', async () => {
  connected();
  news({ records: true, ranking: true, standings: true });
  store.addTestData(partyId, { games: 0, players: 3, playerName: (number) => `Test player ${number}` });
  const add = () => post(`/admin/parties/${partyId}/test-results`, { count: 5 });
  assert.equal((await add()).type, 'ok');
  assert.ok((await sent()).some((m) => /Test player \d/.test(m.text)));

  calls = [];
  for (let i = 0; i < 4; i++) {
    await add();
    await telegram.settled();
  }
  assert.ok(calls.some((c) => c.method === 'editMessageText'));
});
