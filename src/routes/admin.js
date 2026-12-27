import { Router } from 'express';
import { createFailureLimiter, safeEqual } from '../auth.js';
import { UserError, notFound } from '../errors.js';
import { setFlash } from '../flash.js';

export function adminRoutes({ config, store, sessions, photos }) {
  const router = Router();
  const limiter = createFailureLimiter({ max: 10, windowMs: 15 * 60 * 1000 });

  const done = (req, res, message, to) => {
    setFlash(req, res, 'ok', message);
    res.redirect(303, to);
  };

  router.get('/login', (req, res) => {
    if (sessions.isAdmin(req)) return res.redirect('/admin');
    res.render('admin/login', { title: 'Admin' });
  });

  router.post('/login', (req, res) => {
    limiter.check(req.ip);
    const userOk = safeEqual(req.body?.user, config.adminUser);
    const passwordOk = safeEqual(req.body?.password, config.adminPassword);
    if (!userOk || !passwordOk) {
      limiter.fail(req.ip);
      throw new UserError('Usuario o contraseña incorrectos.');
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
    res.render('admin/parties', { title: 'Parties', parties: store.listParties() });
  });

  router.post('/parties', (req, res) => {
    const { name, date, copyFrom, copyPlayers, copyGames } = req.body ?? {};
    const id = store.createParty({ name, date, copyFrom, copyPlayers, copyGames });
    done(req, res, 'Party creada.', `/admin/parties/${id}/juegos`);
  });

  router.param('partyId', (req, res, next, id) => {
    res.locals.party = store.getParty(id);
    next();
  });

  const partyPage = (view, title, extra = () => ({})) => (req, res) => {
    const { party } = res.locals;
    res.render(`admin/${view}`, { title: `${title} · ${party.name}`, tab: view, ...store.partySummary(party.id), ...extra(req) });
  };

  router.get('/parties/:partyId', partyPage('results', 'Resultados'));
  router.get('/parties/:partyId/juegos', partyPage('games', 'Juegos'));
  router.get('/parties/:partyId/ranking', partyPage('ranking', 'Ranking'));
  router.get('/parties/:partyId/ajustes', partyPage('settings', 'Ajustes'));
  router.get('/parties/:partyId/participantes', partyPage('players', 'Participantes', (req) => ({
    baseUrl: config.baseUrl ?? `${req.protocol}://${req.get('host')}`,
  })));

  router.post('/parties/:partyId/ajustes', (req, res) => {
    const { party } = res.locals;
    store.updateParty(party.id, { name: req.body?.name, date: req.body?.date, isOpen: req.body?.isOpen });
    done(req, res, 'Cambios guardados.', `/admin/parties/${party.id}/ajustes`);
  });

  router.post('/parties/:partyId/borrar', async (req, res) => {
    await photos.remove(store.deleteParty(res.locals.party.id));
    done(req, res, 'Party borrada.', '/admin');
  });

  // Players

  router.post('/parties/:partyId/participantes', (req, res) => {
    const { party } = res.locals;
    const count = store.addPlayers(party.id, req.body?.names);
    done(req, res, count === 1 ? 'Participante añadido.' : `${count} participantes añadidos.`,
      `/admin/parties/${party.id}/participantes`);
  });

  const playersPage = (player) => `/admin/parties/${player.party_id}/participantes`;

  router.post('/participantes/:id', (req, res) => {
    const player = store.getPlayer(req.params.id);
    store.renamePlayer(player.id, req.body?.name);
    done(req, res, 'Nombre cambiado.', playersPage(player));
  });

  router.post('/participantes/:id/regenerar', (req, res) => {
    const player = store.getPlayer(req.params.id);
    store.regenerateAccess(player.id);
    done(req, res, `Nuevo enlace y código para ${player.name}. Los anteriores ya no funcionan.`, playersPage(player));
  });

  router.post('/participantes/:id/borrar', async (req, res) => {
    const player = store.getPlayer(req.params.id);
    await photos.remove(store.deletePlayer(player.id));
    done(req, res, 'Participante borrado.', playersPage(player));
  });

  // Games

  const gamesPage = (partyId) => `/admin/parties/${partyId}/juegos`;

  router.post('/parties/:partyId/juegos', (req, res) => {
    store.createGame(res.locals.party.id, req.body ?? {});
    done(req, res, 'Juego añadido.', gamesPage(res.locals.party.id));
  });

  router.post('/juegos/:id', (req, res) => {
    const game = store.getGame(req.params.id);
    store.updateGame(game.id, req.body ?? {});
    done(req, res, 'Juego guardado.', gamesPage(game.party_id));
  });

  router.post('/juegos/:id/borrar', async (req, res) => {
    const game = store.getGame(req.params.id);
    await photos.remove(store.deleteGame(game.id));
    done(req, res, 'Juego borrado.', gamesPage(game.party_id));
  });

  // Results

  const resultForm = (res, game, result) =>
    res.render('admin/result', {
      title: result ? 'Corregir resultado' : 'Añadir resultado',
      tab: 'results',
      party: store.getParty(game.party_id),
      players: store.listPlayers(game.party_id),
      matches: store.listMatches(game),
      limit: store.positionLimit(game),
      game,
      result,
    });

  router.get('/juegos/:id/resultados', (req, res) => resultForm(res, store.getGame(req.params.id), null));

  router.post('/juegos/:id/resultados', (req, res) => {
    const game = store.getGame(req.params.id);
    const { playerId, value, match } = req.body ?? {};
    if (!playerId) throw new UserError('Elige un participante.');
    store.addResult({ game, player: store.getPlayer(playerId), value, match });
    done(req, res, 'Resultado añadido.', `/admin/parties/${game.party_id}`);
  });

  router.get('/resultados/:id', (req, res) => {
    const result = store.getResult(req.params.id);
    resultForm(res, store.getGame(result.game_id), result);
  });

  router.post('/resultados/:id', (req, res) => {
    const result = store.getResult(req.params.id);
    store.correctResult(result.id, { value: req.body?.value, match: req.body?.match });
    done(req, res, 'Resultado corregido.', `/admin/parties/${result.party_id}`);
  });

  router.post('/resultados/:id/borrar', async (req, res) => {
    const result = store.getResult(req.params.id);
    await photos.remove(store.deleteResult(result.id));
    done(req, res, 'Resultado borrado.', `/admin/parties/${result.party_id}`);
  });

  router.use((req, res, next) => next(notFound()));
  return router;
}
