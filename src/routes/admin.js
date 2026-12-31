import { Router } from 'express';
import { createFailureLimiter, safeEqual } from '../auth.js';
import { UserError, notFound } from '../errors.js';
import { setFlash } from '../flash.js';
import { SAMPLE_GAMES } from '../sample-games.js';
import { MAX_TEST_PLAYERS, MAX_TEST_RESULTS, testPlayerName } from '../store.js';

export function adminRoutes({ config, store, sessions, photos, telegram }) {
  const router = Router();
  const limiter = createFailureLimiter({ max: 10, windowMs: 15 * 60 * 1000 });

  const done = (req, res, to, message, params) => {
    setFlash(req, res, 'ok', res.locals.t(message, params));
    res.redirect(303, to);
  };

  router.get('/login', (req, res) => {
    if (sessions.isAdmin(req)) return res.redirect('/admin');
    res.render('admin/login', { title: res.locals.t('Admin') });
  });

  router.post('/login', (req, res) => {
    limiter.check(req.ip);
    const userOk = safeEqual(req.body?.user, config.adminUser);
    const passwordOk = safeEqual(req.body?.password, config.adminPassword);
    if (!userOk || !passwordOk) {
      limiter.fail(req.ip);
      // Both addresses help to spot attacks and to set TRUST_PROXY.
      console.warn(`Failed admin login from ${req.ip} (connection from ${req.socket.remoteAddress})`);
      throw new UserError('Wrong user name or password.');
    }
    sessions.startAdmin(req, res);
    res.redirect(303, '/admin');
  });

  router.use((req, res, next) => (sessions.isAdmin(req) ? next() : res.redirect(303, '/admin/login')));

  router.post('/logout', (req, res) => {
    sessions.endAdmin(req, res);
    res.redirect(303, '/admin/login');
  });

  // Parties

  router.get('/', (req, res) => {
    res.render('admin/parties', { title: res.locals.t('Parties'), parties: store.listParties() });
  });

  router.post('/parties', (req, res) => {
    const { name, date, copyFrom, copyPlayers, copyGames } = req.body ?? {};
    const id = store.createParty({ name, date, copyFrom, copyPlayers, copyGames });
    done(req, res, `/admin/parties/${id}/games`, 'Party created.');
  });

  router.param('partyId', (req, res, next, id) => {
    res.locals.party = store.getParty(id);
    next();
  });

  const partyPage = (view, title, extra = () => ({})) => (req, res) => {
    const { party } = res.locals;
    res.render(`admin/${view}`, { title: `${res.locals.t(title)} · ${party.name}`, tab: view, ...store.partySummary(party.id), ...extra(req, party) });
  };

  router.get('/parties/:partyId', partyPage('results', 'Results'));
  router.get('/parties/:partyId/games', partyPage('games', 'Games', (req, party) => ({
    games: store.listGames(party.id),
    positionLimit: store.positionLimit,
  })));
  router.get('/parties/:partyId/voting', partyPage('voting', 'Voting', (req, party) => store.votingSummary(party.id)));
  router.get('/parties/:partyId/ranking', partyPage('ranking', 'Ranking'));
  router.get('/parties/:partyId/settings', partyPage('settings', 'Settings', (req, party) => ({
    maxTestGames: SAMPLE_GAMES.length,
    maxTestPlayers: MAX_TEST_PLAYERS,
    maxTestResults: MAX_TEST_RESULTS,
    testResultCount: Number(req.query.count) || 5,
    testResultsProblem: store.testResultsProblem(party.id),
  })));
  router.get('/parties/:partyId/players', partyPage('players', 'Players', (req) => ({
    baseUrl: config.baseUrl ?? `${req.protocol}://${req.get('host')}`,
  })));

  router.post('/parties/:partyId/settings', (req, res) => {
    const { party } = res.locals;
    const { name, date, status, votingEndsAt, gamesToPlay } = req.body ?? {};
    store.updateParty(party.id, { name, date, status, votingEndsAt, gamesToPlay });
    telegram.statusChanged(party);
    done(req, res, `/admin/parties/${party.id}/settings`, 'Changes saved.');
  });

  router.post('/parties/:partyId/selection', (req, res) => {
    const { party } = res.locals;
    store.selectGames(party.id, req.body?.games);
    if (party.status === 'voting') telegram.gamesChosen(party.id);
    done(req, res, `/admin/parties/${party.id}/voting`,
      party.status === 'voting' ? 'Games chosen. The party is open for results.' : 'Changes saved.');
  });

  // Telegram

  const telegramPage = (party) => `/admin/parties/${party.id}/telegram`;

  router.get('/parties/:partyId/telegram', partyPage('telegram', 'Telegram', (req, party) => ({
    settings: store.findTelegram(party.id),
    isConfigured: telegram.isConfigured,
    connectCode: telegram.connectCode(party.id),
    invitation: telegram.invitation(party),
    postable: telegram.postable(party),
    postedBoards: telegram.postedBoards(party.id),
    lastError: telegram.lastError(party.id),
    defaultLang: config.defaultLang,
  })));

  router.post('/parties/:partyId/telegram/group', (req, res) => {
    const { party } = res.locals;
    store.updateTelegramGroup(party.id, req.body ?? {});
    done(req, res, telegramPage(party), 'Changes saved.');
  });

  router.post('/parties/:partyId/telegram/news', (req, res) => {
    const { party } = res.locals;
    store.updateTelegramNews(party.id, req.body ?? {});
    done(req, res, telegramPage(party), 'Changes saved.');
  });

  router.post('/parties/:partyId/telegram/connect', async (req, res) => {
    const { party } = res.locals;
    await telegram.connect(party);
    done(req, res, telegramPage(party), 'Group connected. The bot has posted its first message.');
  });

  router.post('/parties/:partyId/telegram/remove', async (req, res) => {
    const { party } = res.locals;
    await telegram.removeBoard(party, req.body?.board);
    done(req, res, telegramPage(party), 'Message deleted from the group. It will not be posted again unless you turn it on.');
  });

  router.post('/parties/:partyId/telegram/reset', async (req, res) => {
    const { party } = res.locals;
    await telegram.reset(party);
    done(req, res, telegramPage(party), 'Results topic emptied. The rankings are posted again if there are results.');
  });

  router.post('/parties/:partyId/telegram/disconnect', (req, res) => {
    const { party } = res.locals;
    store.disconnectTelegram(party.id);
    done(req, res, telegramPage(party), 'Group disconnected.');
  });

  router.post('/parties/:partyId/telegram/post', async (req, res) => {
    const { party } = res.locals;
    await telegram.post(party, req.body?.kind);
    done(req, res, telegramPage(party), 'Posted in Telegram.');
  });

  router.post('/parties/:partyId/delete', async (req, res) => {
    await photos.remove(store.deleteParty(res.locals.party.id));
    done(req, res, '/admin', 'Party deleted.');
  });

  router.post('/parties/:partyId/test-data', (req, res) => {
    const { party } = res.locals;
    const added = store.addTestData(party.id, {
      games: req.body?.games,
      players: req.body?.players,
      playerName: (number) => testPlayerName(res.locals, number),
    });
    done(req, res, `/admin/parties/${party.id}/settings`,
      'Test data added. Games: {games}. Players: {players}.', added);
  });

  router.post('/parties/:partyId/test-results', (req, res) => {
    const { party } = res.locals;
    const count = Number(req.body?.count);
    if (!Number.isInteger(count) || count < 1 || count > MAX_TEST_RESULTS) {
      throw new UserError('Enter a number between 1 and {max}.', { params: { max: MAX_TEST_RESULTS } });
    }
    // One by one, so that each has its own news in Telegram.
    for (let i = 0; i < count; i++) telegram.track(party.id, () => store.addTestResult(party.id));
    // Back to the button and with the same number, to press it again.
    done(req, res, `/admin/parties/${party.id}/settings?count=${count}#test-results`,
      count === 1 ? 'Test result added.' : '{count} test results added.', { count });
  });

  // Players

  router.post('/parties/:partyId/players', (req, res) => {
    const { party } = res.locals;
    const count = store.addPlayers(party.id, req.body?.names);
    done(req, res, `/admin/parties/${party.id}/players`,
      count === 1 ? 'Player added.' : '{count} players added.', { count });
  });

  const playersPage = (player) => `/admin/parties/${player.party_id}/players`;

  router.post('/players/:id', (req, res) => {
    const player = store.getPlayer(req.params.id);
    store.renamePlayer(player.id, req.body?.name);
    done(req, res, playersPage(player), 'Name changed.');
  });

  router.post('/players/:id/telegram', (req, res) => {
    const player = store.getPlayer(req.params.id);
    store.setTelegramUser(player.id, req.body?.telegram);
    done(req, res, playersPage(player), 'Changes saved.');
  });

  router.post('/players/:id/regenerate', (req, res) => {
    const player = store.getPlayer(req.params.id);
    store.regenerateAccess(player.id);
    done(req, res, playersPage(player),
      'New link and code for {name}. The old ones no longer work.', { name: player.name });
  });

  router.post('/players/:id/delete', async (req, res) => {
    const player = store.getPlayer(req.params.id);
    await photos.remove(store.deletePlayer(player.id));
    done(req, res, playersPage(player), 'Player deleted.');
  });

  // Games

  const gamesPage = (partyId) => `/admin/parties/${partyId}/games`;

  router.post('/parties/:partyId/games', (req, res) => {
    store.createGame(res.locals.party.id, req.body ?? {});
    done(req, res, gamesPage(res.locals.party.id), 'Game added.');
  });

  router.post('/games/:id', (req, res) => {
    const game = store.getGame(req.params.id);
    store.updateGame(game.id, req.body ?? {});
    done(req, res, gamesPage(game.party_id), 'Game saved.');
  });

  router.post('/games/:id/delete', async (req, res) => {
    const game = store.getGame(req.params.id);
    await photos.remove(store.deleteGame(game.id));
    done(req, res, gamesPage(game.party_id), 'Game deleted.');
  });

  // Results

  const resultForm = (res, game, result) =>
    res.render('admin/result', {
      title: res.locals.t(result ? 'Correct result' : 'Add result'),
      tab: 'results',
      party: store.getParty(game.party_id),
      players: store.listPlayers(game.party_id),
      matches: store.listMatches(game),
      limit: store.positionLimit(game),
      game,
      result,
      changes: result ? store.listChanges(result.id) : [],
    });

  router.get('/games/:id/results', (req, res) => resultForm(res, store.getGame(req.params.id), null));

  router.post('/games/:id/results', (req, res) => {
    const game = store.getGame(req.params.id);
    const { playerId, value, match, rivals } = req.body ?? {};
    if (!playerId) throw new UserError('Choose a player.');
    const player = store.getPlayer(playerId);
    telegram.track(game.party_id, () => store.addResult({ game, player, value, match, rivals }));
    done(req, res, `/admin/parties/${game.party_id}`, 'Result added.');
  });

  router.get('/results/:id', (req, res) => {
    const result = store.getResult(req.params.id);
    resultForm(res, store.getGame(result.game_id), result);
  });

  router.post('/results/:id', (req, res) => {
    const result = store.getResult(req.params.id);
    telegram.track(result.party_id, () =>
      store.correctResult(result.id, { value: req.body?.value, match: req.body?.match, rivals: req.body?.rivals }, 'admin'));
    done(req, res, `/admin/parties/${result.party_id}`, 'Result corrected.');
  });

  router.post('/results/:id/delete', async (req, res) => {
    const result = store.getResult(req.params.id);
    await photos.remove(telegram.track(result.party_id, () => store.deleteResult(result.id)));
    done(req, res, `/admin/parties/${result.party_id}`, 'Result deleted.');
  });

  router.use((req, res, next) => next(notFound()));
  return router;
}
