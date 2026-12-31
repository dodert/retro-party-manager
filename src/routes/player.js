import { Router } from 'express';
import { createCounter, createFailureLimiter } from '../auth.js';
import { avatars } from '../avatars.js';
import { UserError, notFound } from '../errors.js';
import { setFlash } from '../flash.js';
import { isLocked, isVotingOpen } from '../store.js';

// Uploads stay in memory until they are processed, and their photos in the disk for good, so a single
// guest must not be able to fill either. Two at a time, because a phone may retry before the first one ends.
const MAX_UPLOADS_AT_ONCE = 2;
const MAX_SUBMISSIONS = { max: 30, windowMs: 10 * 60 * 1000 };

/** Games voted in a form, most wanted first. Its fields are `position-<game id>`, empty if not voted. */
function readBallot(body) {
  const votes = Object.entries(body)
    .filter(([name, value]) => /^position-\d+$/.test(name) && value)
    .map(([name, value]) => ({ gameId: Number(name.slice('position-'.length)), position: Number(value) }))
    .sort((a, b) => a.position - b.position);
  const gameIds = votes.map((vote) => vote.gameId);
  if (votes.some((vote, i) => !Number.isInteger(vote.position) || vote.position === votes[i - 1]?.position)
    || new Set(gameIds).size < gameIds.length) {
    throw new UserError('Give each game a different position.');
  }
  return gameIds;
}

export function playerRoutes({ store, sessions, photos, telegram }) {
  const router = Router();
  const limiter = createFailureLimiter({ max: 20, windowMs: 10 * 60 * 1000 });

  router.get('/', (req, res) => {
    if (sessions.playerId(req)) return res.redirect('/party');
    res.render('player/enter', { title: res.locals.t('Enter') });
  });

  router.post('/enter', (req, res) => {
    limiter.check(req.ip);
    const player = store.findPlayerByCode(req.body?.code);
    if (!player) {
      limiter.fail(req.ip);
      throw new UserError('That code does not exist. Check it or ask the party organiser for a new one.');
    }
    sessions.startPlayer(req, res, player.id);
    res.redirect(303, '/party');
  });

  router.get('/u/:token', (req, res) => {
    const player = store.findPlayerByToken(req.params.token);
    if (!player) {
      throw new UserError('This link no longer works. Ask the party organiser for a new one.', { status: 404 });
    }
    sessions.startPlayer(req, res, player.id);
    res.redirect('/party');
  });

  router.get('/photos/:id', (req, res) => {
    const result = store.getResult(req.params.id);
    const allowed = sessions.isAdmin(req) || sessions.playerId(req) === result.player_id;
    if (!allowed || !result.photo) throw notFound();
    photos.send(res, result.photo);
  });

  router.get('/photos/changes/:id', (req, res) => {
    const change = store.getChange(req.params.id);
    const result = store.getResult(change.result_id);
    const allowed = sessions.isAdmin(req) || sessions.playerId(req) === result.player_id;
    if (!allowed || !change.old_photo) throw notFound();
    photos.send(res, change.old_photo);
  });

  const requirePlayer = (req, res, next) => {
    const id = sessions.playerId(req);
    if (!id) return res.redirect(303, '/');
    res.locals.me = store.getPlayer(id);
    res.locals.party = store.getParty(res.locals.me.party_id);
    next();
  };

  router.post('/logout', (req, res) => {
    sessions.endPlayer(req, res);
    res.redirect(303, '/');
  });

  router.get('/party', requirePlayer, (req, res) => {
    const { me, party } = res.locals;
    res.locals.telegramLink = store.findTelegram(party.id).invite_link;
    if (party.status === 'voting') {
      return res.render('player/voting', {
        title: party.name,
        games: store.listGames(party.id),
        myVotes: store.listVotes(me.id),
        // While voting is open the counts stay hidden, so that they do not influence anyone.
        tally: isVotingOpen(party) ? null : store.votingSummary(party.id).tally,
      });
    }
    const summary = store.partySummary(party.id);
    res.render('player/home', {
      title: party.name,
      ...summary,
      myConflicts: summary.conflicts.filter((c) => c.results.some((r) => r.player_id === me.id)),
      pendingMatches: party.status === 'open' ? store.listPendingMatches(me.id) : [],
      myOverall: summary.overall.find((row) => row.player.id === me.id),
    });
  });

  router.post('/votes', requirePlayer, (req, res) => {
    const { me, t } = res.locals;
    const gameIds = readBallot(req.body ?? {});
    store.setVotes(me, gameIds);
    if (gameIds.length) setFlash(req, res, 'ok', t('Vote saved!'));
    else setFlash(req, res, 'warning', t('You have not voted for any game.'));
    res.redirect(303, '/party');
  });

  router.get('/ranking', requirePlayer, (req, res) => {
    res.render('player/ranking', { title: res.locals.t('Ranking'), ...store.partySummary(res.locals.party.id) });
  });

  router.get('/avatar', requirePlayer, (req, res) => {
    res.render('player/avatar', { title: res.locals.t('Choose your avatar'), avatars });
  });

  router.post('/avatar', requirePlayer, (req, res) => {
    const { me, t } = res.locals;
    store.setAvatar(me.id, req.body?.avatar);
    setFlash(req, res, 'ok', t('Avatar saved.'));
    res.redirect(303, '/party');
  });

  router.get('/telegram', requirePlayer, (req, res) => {
    res.render('player/telegram', {
      title: res.locals.t('Your Telegram'),
      hasBot: telegram.isConfigured,
      botLink: telegram.playerLink(res.locals.me.id),
    });
  });

  router.post('/telegram/disconnect', requirePlayer, (req, res) => {
    const { me, t } = res.locals;
    store.disconnectTelegramAccount(me.id);
    setFlash(req, res, 'ok', t('Changes saved.'));
    res.redirect(303, '/telegram');
  });

  router.post('/telegram', requirePlayer, (req, res) => {
    const { me, t } = res.locals;
    store.setTelegramUser(me.id, req.body?.telegram);
    setFlash(req, res, 'ok', t('Changes saved.'));
    res.redirect(303, '/party');
  });

  // Read again after the upload, which can be slow: the party may have been closed meanwhile.
  const requireOpen = (partyId) => {
    const { status } = store.getParty(partyId);
    if (status === 'voting') throw new UserError('The party is still choosing its games and does not take results yet.');
    if (status !== 'open') throw new UserError('The party is closed and no longer takes results.');
  };

  const loadGame = (req, res, next) => {
    const game = store.getGame(req.params.id);
    if (game.party_id !== res.locals.party.id || !game.is_selected) throw notFound();
    res.locals.game = game;
    next();
  };

  router.get('/games/:id', requirePlayer, loadGame, (req, res) => {
    const { me, party, game } = res.locals;
    const { players, results, gameRankings, conflicts } = store.partySummary(party.id);
    const matches = store.listMatches(game);
    const pending = matches.filter((m) => m.pending.some((p) => p.id === me.id));
    res.render('player/game', {
      title: game.name,
      ranking: gameRankings.find((g) => g.game.id === game.id),
      myResults: results.filter((r) => r.game_id === game.id && r.player_id === me.id),
      conflicts: conflicts.filter((c) => c.gameId === game.id),
      players,
      matches,
      selectedMatch: pending.find((m) => m.id === Number(req.query.match)) ?? pending[0],
      limit: store.positionLimit(game),
    });
  });

  const submissions = createCounter(MAX_SUBMISSIONS);
  const uploading = new Map();

  /** Reads the form of a result and passes its photo to `record`, or deletes it if that fails. */
  async function receiveResult(req, res, record) {
    const { me, party } = res.locals;
    requireOpen(party.id);
    const uploads = uploading.get(me.id) ?? 0;
    if (uploads >= MAX_UPLOADS_AT_ONCE) {
      throw new UserError('Your previous results are still being sent. Wait a moment and try again.', { status: 429 });
    }
    if (submissions.isFull(me.id)) {
      throw new UserError('You have sent too many results in a short time. Wait a few minutes and try again.', { status: 429 });
    }
    submissions.add(me.id);
    uploading.set(me.id, uploads + 1);
    try {
      await photos.upload(req, res);
      const photo = await photos.save(req.file);
      try {
        requireOpen(party.id);
        return telegram.track(party.id, () => record(photo));
      } catch (err) {
        if (photo) await photos.remove([photo]);
        throw err;
      }
    } finally {
      const left = uploading.get(me.id) - 1;
      if (left) uploading.set(me.id, left);
      else uploading.delete(me.id);
    }
  }

  router.post('/games/:id/results', requirePlayer, loadGame, async (req, res) => {
    const { me, game, t } = res.locals;
    const id = await receiveResult(req, res, (photo) =>
      store.addResult({ game, player: me, value: req.body?.value, match: req.body?.match, rivals: req.body?.rivals, photo }));
    const duplicate = req.body?.match === 'new' && store.findPossibleDuplicate(id);
    if (duplicate) {
      setFlash(req, res, 'warning', t('Result recorded as a new match. Match {number} has the same players and your position is missing. If it is the same match, edit your result and choose match {number}.', { number: duplicate.number }));
    } else {
      setFlash(req, res, 'ok', t('Result recorded!'));
    }
    res.redirect(303, `/games/${game.id}`);
  });

  const loadOwnResult = (req, res, next) => {
    const result = store.getResult(req.params.id);
    if (result.player_id !== res.locals.me.id) throw notFound();
    res.locals.result = result;
    res.locals.game = store.getGame(result.game_id);
    next();
  };

  router.get('/results/:id', requirePlayer, loadOwnResult, (req, res) => {
    const { game, result, t } = res.locals;
    res.render('player/result', {
      title: t(isLocked(result) ? 'Details' : 'Edit result'),
      players: store.listPlayers(game.party_id),
      matches: store.listMatches(game),
      limit: store.positionLimit(game),
      changes: store.listChanges(result.id),
    });
  });

  router.post('/results/:id', requirePlayer, loadOwnResult, async (req, res) => {
    const { game, result, t } = res.locals;
    await receiveResult(req, res, (photo) =>
      store.correctResult(result.id, { value: req.body?.value, match: req.body?.match, rivals: req.body?.rivals, photo }, 'player'));
    setFlash(req, res, 'ok', t('Changes saved.'));
    res.redirect(303, `/games/${game.id}`);
  });

  return router;
}
