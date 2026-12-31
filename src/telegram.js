import crypto from 'node:crypto';
import { UserError } from './errors.js';
import { translators } from './i18n.js';

const TIMEOUT_MS = 10_000;
// Waits before trying again when Telegram cannot be reached. After the last one the message is dropped.
const RETRY_SECONDS = [5, 30, 120, 600];
// Telegram rejects messages of more than 4096 characters.
const MAX_LINES = 30;
const MINUTE = 60_000;
const UNREACHABLE = 'Telegram cannot be reached';

class TelegramError extends Error {
  constructor(message, { retryAfter = null, isTemporary = false } = {}) {
    super(message);
    this.retryAfter = retryAfter;
    this.isTemporary = isTemporary;
  }
}

const escapeHtml = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); });

/**
 * Posts the news of each party in the results topic of its Telegram group. It only makes requests to
 * Telegram, so it needs no public address. The token is never stored, shown or logged.
 */
export function createTelegram({ config, store }) {
  const isConfigured = Boolean(config.telegramToken);
  const codes = new Map();
  const queues = new Map();
  const lastErrors = new Map();
  const waitingRankings = new Set();

  async function call(method, params = {}) {
    let res, body;
    try {
      res = await fetch(`${config.telegramApi}/bot${config.telegramToken}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      body = await res.json();
    } catch {
      throw new TelegramError(UNREACHABLE, { isTemporary: true });
    }
    if (body.ok) return body.result;
    throw new TelegramError(body.description ?? `HTTP ${res.status}`, {
      retryAfter: body.parameters?.retry_after ?? null,
      isTemporary: res.status === 429 || res.status >= 500,
    });
  }

  /** For what the admin is waiting for: the error goes to the page instead of being tried again. */
  async function showErrors(fn) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof TelegramError)) throw err;
      if (err.message === UNREACHABLE) throw new UserError(UNREACHABLE);
      throw new UserError('Telegram has rejected the request: {error}.', { params: { error: err.message } });
    }
  }

  const translatorOf = (settings) => translators[settings.lang ?? config.defaultLang];

  // Sending

  const format = ({ title, lines = [] }) => {
    const shown = lines.length > MAX_LINES ? [...lines.slice(0, MAX_LINES), '…'] : lines;
    return [`<b>${escapeHtml(title)}</b>`, ...shown.map(escapeHtml)].join('\n');
  };
  const textParams = (text) => ({ text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } });

  const sendText = (settings, text, isSilent) => call('sendMessage', {
    chat_id: settings.chat_id,
    message_thread_id: settings.topic_id,
    ...textParams(text),
    disable_notification: isSilent,
  });
  const send = (settings, message) => sendText(settings, format(message), Boolean(message.isSilent));

  /** Runs `action` with the settings of the party until Telegram accepts it. */
  async function withRetries(partyId, action) {
    for (let attempt = 0; ; attempt++) {
      // Read again each time, because the group may have been disconnected while waiting.
      const settings = connection(partyId);
      if (!settings) {
        waitingRankings.delete(partyId);
        return;
      }
      try {
        // Nothing to send says nothing about the last error.
        if (await action(settings) !== false) lastErrors.delete(partyId);
        return;
      } catch (err) {
        if (!(err instanceof TelegramError)) throw err;
        lastErrors.set(partyId, err);
        if (!err.isTemporary || attempt >= RETRY_SECONDS.length) {
          console.warn(`Telegram message of party ${partyId} not sent: ${err.message}`);
          return;
        }
        await wait((err.retryAfter ?? RETRY_SECONDS[attempt]) * 1000);
      }
    }
  }

  /** Runs in the background and in order, so that Telegram never delays or breaks the web. */
  function enqueueAction(partyId, action) {
    const previous = queues.get(partyId) ?? Promise.resolve();
    queues.set(partyId, previous.then(() => withRetries(partyId, action)).catch((err) => console.error(err)));
  }
  const enqueue = (partyId, message) => enqueueAction(partyId, (settings) => send(settings, message));

  /** Settings of a party that can post, or null. */
  function connection(partyId) {
    const settings = isConfigured ? store.findTelegram(partyId) : null;
    return settings?.chat_id ? settings : null;
  }

  // Messages

  const rankingLines = ({ number, ordinal, t }, rows) => rows.map((row) =>
    `${['🥇', '🥈', '🥉'][row.rank - 1] ?? ordinal(row.rank)} ${row.player.name}: ${t('{points} pts', { points: number(row.total) })}`);
  const withPoints = (overall) => overall.filter((row) => row.total > 0);

  const messages = {
    voting(party, { t, dateTime }) {
      return {
        title: t('Voting is open: {party}', { party: party.name }),
        lines: [
          t('Sort the games you want to play with your personal link. You have until {time}.', { time: dateTime(party.voting_ends_at) }),
          ...(config.baseUrl ? [config.baseUrl] : []),
        ],
      };
    },
    games(party, { t }) {
      return { title: t('These are the games of {party}', { party: party.name }), lines: store.partySummary(party.id).games.map((game) => `• ${game.name}`) };
    },
    ranking(party, translator) {
      const { overall } = store.partySummary(party.id);
      return { title: translator.t('Ranking of {party}', { party: party.name }), lines: rankingLines(translator, withPoints(overall)) };
    },
    podium(party, translator) {
      const { overall } = store.partySummary(party.id);
      return { title: translator.t('Final podium of {party}', { party: party.name }), lines: rankingLines(translator, withPoints(overall).filter((row) => row.rank <= 3)) };
    },
  };

  /** Kinds of message that the admin can post now by hand. */
  function postable(party) {
    if (party.status === 'voting') return party.voting_ends_at > new Date().toISOString() ? ['voting'] : [];
    if (!withPoints(store.partySummary(party.id).overall).length) return [];
    return party.status === 'closed' ? ['ranking', 'podium'] : ['ranking'];
  }

  // The ranking: one message per party, edited when it changes

  const rankingText = (settings) => format(messages.ranking(store.getParty(settings.party_id), translatorOf(settings)));
  /** Its time is not part of the text that is compared, or it would always be different. */
  const withTime = (settings, text) => {
    const { t, dateTime } = translatorOf(settings);
    return `${text}\n\n<i>${escapeHtml(t('Updated: {time}', { time: dateTime(new Date()) }))}</i>`;
  };

  /** Posts the ranking in a new message, which is the one edited from now on. */
  async function postRanking(settings, isSilent) {
    const text = rankingText(settings);
    const { message_id: id } = await sendText(settings, withTime(settings, text), isSilent);
    store.setRankingMessage(settings.party_id, id, text);
    // Useful but not essential, and the bot may lack the permission.
    await call('pinChatMessage', { chat_id: settings.chat_id, message_id: id, disable_notification: true }).catch(() => {});
    if (settings.ranking_message_id) {
      await call('deleteMessage', { chat_id: settings.chat_id, message_id: settings.ranking_message_id }).catch(() => {});
    }
  }

  /** Returns false if there was nothing to send. */
  async function updateRanking(settings) {
    const { party_id: partyId, ranking_message_id: id } = settings;
    if (!settings.notify_ranking) return false;
    if (!id) {
      if (!withPoints(store.partySummary(partyId).overall).length) return false;
      return postRanking(settings, true);
    }
    const text = rankingText(settings);
    if (text === settings.ranking_text) return false;
    try {
      await call('editMessageText', { chat_id: settings.chat_id, message_id: id, ...textParams(withTime(settings, text)) });
    } catch (err) {
      if (/message to edit not found|message can't be edited|MESSAGE_ID_INVALID/i.test(err.message)) {
        // Someone deleted it, or the admin has just posted a newer one.
        if (connection(partyId)?.ranking_message_id === id) await postRanking({ ...settings, ranking_message_id: null }, true);
        return;
      }
      if (!/message is not modified/i.test(err.message)) throw err;
    }
    if (connection(partyId)?.ranking_message_id === id) store.setRankingMessage(partyId, id, text);
  }

  /** Several changes in a row are sent as one, because the ranking is read when its turn comes. */
  function refreshRanking(partyId) {
    if (waitingRankings.has(partyId) || !connection(partyId)?.notify_ranking) return;
    waitingRankings.add(partyId);
    enqueueAction(partyId, (settings) => {
      waitingRankings.delete(partyId);
      return updateRanking(settings);
    });
  }

  /** Catches the changes that do not come from a result, such as a new player or a renamed one. */
  function refreshRankings() {
    if (!isConfigured) return;
    for (const settings of store.listTelegramRankings()) {
      // A group that rejects the bot is not tried every minute, only with the next result.
      if (lastErrors.get(settings.party_id)?.isTemporary === false) continue;
      if (rankingText(settings) !== settings.ranking_text) refreshRanking(settings.party_id);
    }
  }

  async function post(party, kind) {
    const settings = connection(party.id);
    if (!settings || !postable(party).includes(kind)) throw new UserError('This cannot be posted now.');
    await showErrors(() => (kind === 'ranking'
      ? postRanking(settings, false)
      : send(settings, messages[kind](party, translatorOf(settings)))));
    lastErrors.delete(party.id);
  }

  // News

  /** Announces a change of status. `before` is the party as it was. */
  function statusChanged(before) {
    const settings = connection(before.id);
    const party = store.getParty(before.id);
    if (!settings || party.status === before.status) return;
    if (party.status === 'voting' && settings.notify_voting) {
      enqueue(party.id, messages.voting(party, translatorOf(settings)));
    }
    if (party.status === 'closed' && settings.notify_podium && postable(party).includes('podium')) {
      enqueue(party.id, messages.podium(party, translatorOf(settings)));
    }
  }

  function gamesChosen(partyId) {
    const settings = connection(partyId);
    if (settings?.notify_voting) enqueue(partyId, messages.games(store.getParty(partyId), translatorOf(settings)));
  }

  /** Runs a change in the results of a party, announces the records and leaders it brings and updates the ranking. */
  function track(partyId, change) {
    const result = announce(partyId, change);
    refreshRanking(partyId);
    return result;
  }

  function announce(partyId, change) {
    const settings = connection(partyId);
    if (!settings || !(settings.notify_records || settings.notify_leader)) return change();
    const before = store.partySummary(partyId);
    const result = change();
    const after = store.partySummary(partyId);

    const { t, number, list } = translatorOf(settings);
    const news = [];
    if (settings.notify_records) {
      for (const { game, rows: [first] } of after.gameRankings) {
        // The first score of a game is not a record, because it beats nobody.
        const previous = before.gameRankings.find((g) => g.game.id === game.id)?.rows[0];
        if (game.type === 'points' && previous && first?.best > previous.best) {
          news.push(t('🔥 New record in {game}: {player}, {points} pts (it was {previous}, by {rival})', {
            game: game.name, player: first.player.name, points: number(first.best), previous: number(previous.best), rival: previous.player.name,
          }));
        }
      }
    }
    if (settings.notify_leader) {
      const leaders = (summary) => withPoints(summary.overall).filter((row) => row.rank === 1);
      const ids = (rows) => rows.map((row) => row.player.id).sort().join();
      const [old, current] = [leaders(before), leaders(after)];
      if (old.length && current.length && ids(old) !== ids(current)) {
        const params = { players: list(current.map((row) => row.player.name)), points: number(current[0].total) };
        news.push(current.length === 1 ? t('👑 {players} takes the lead with {points} pts', params) : t('👑 Tie for the lead at {points} pts: {players}', params));
      }
    }
    // Silent, because there may be many during a party.
    if (news.length) enqueue(partyId, { title: news[0], lines: news.slice(1), isSilent: true });
    return result;
  }

  // Connection

  /** What the admin writes in the group to prove which one it is. */
  function connectCode(partyId) {
    if (!codes.has(partyId)) codes.set(partyId, crypto.randomBytes(5).toString('hex'));
    return codes.get(partyId);
  }

  /** Finds the group where the code was written and prepares its topics. */
  const connect = (party) => showErrors(async () => {
    if (!isConfigured) throw new UserError('Add the token of the bot first.');
    const code = connectCode(party.id);
    // A negative offset gives the last ones: the bot also receives what people say in its groups.
    const updates = await call('getUpdates', { offset: -100, limit: 100, allowed_updates: ['message'] });
    const found = updates.findLast((update) => update.message?.text?.includes(code));
    if (!found) throw new UserError('The message with the code has not arrived. Check that the bot is in the group, send it again and press Connect.');

    const chat = await call('getChat', { chat_id: found.message.chat.id });
    if (!chat.is_forum) throw new UserError('Turn on Topics in the settings of the group, send the message again and press Connect.');
    const me = await call('getMe');
    const member = await call('getChatMember', { chat_id: chat.id, user_id: me.id });
    if (member.status !== 'administrator' || !member.can_manage_topics) {
      throw new UserError('Make the bot an administrator of the group, with permission to manage topics, and press Connect.');
    }

    const { t } = translatorOf(store.findTelegram(party.id));
    const topic = await call('createForumTopic', { chat_id: chat.id, name: t('Results') });
    store.connectTelegram(party.id, { chatId: chat.id, title: chat.title, topicId: topic.message_thread_id });
    codes.delete(party.id);

    // Useful but not essential: the group works without them.
    await call('editGeneralForumTopic', { chat_id: chat.id, name: t('Chat') }).catch(() => {});
    if (!store.findTelegram(party.id).invite_link) {
      const link = await call('createChatInviteLink', { chat_id: chat.id, name: party.name.slice(0, 32) }).catch(() => null);
      if (link) store.setInviteLink(party.id, link.invite_link);
    }

    // In a closed topic only those who can manage topics write, so this message also checks that the bot can.
    await call('closeForumTopic', { chat_id: chat.id, message_thread_id: topic.message_thread_id });
    await send(store.findTelegram(party.id), {
      title: t('Results of {party}', { party: party.name }),
      lines: [t('The news of the party will be posted here. To talk, use the other topic.')],
    });
    lastErrors.delete(party.id);
  });

  function invitation(party) {
    const settings = store.findTelegram(party.id);
    const { t } = translatorOf(settings);
    return settings.invite_link && t('Join the Telegram group of {party}: {link}', { party: party.name, link: settings.invite_link });
  }

  let timer;
  return {
    isConfigured, connectCode, connect, invitation, postable, post, statusChanged, gamesChosen, track, refreshRankings,
    lastError: (partyId) => lastErrors.get(partyId)?.message,
    /** Resolves when everything queued so far has been sent or dropped. */
    settled: () => Promise.all(queues.values()),
    start() {
      timer = setInterval(() => {
        try {
          refreshRankings();
        } catch (err) {
          console.error(err);
        }
      }, MINUTE);
    },
    stop: () => clearInterval(timer),
  };
}
