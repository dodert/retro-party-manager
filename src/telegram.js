import crypto from 'node:crypto';
import { UserError } from './errors.js';
import { translators } from './i18n.js';

const TIMEOUT_MS = 10_000;
// Waits before trying again when Telegram cannot be reached. After the last one the message is dropped.
const RETRY_SECONDS = [5, 30, 120, 600];
// Telegram rejects messages of more than 4096 characters.
const MAX_LINES = 30;
// Leaves room for the link and the time at the end.
const MAX_LENGTH = 3800;
const MAX_NAMES = 8;
// The messages that are edited when they change, in the order in which they are first posted.
const BOARDS = ['ranking', 'standings', 'missing'];
const PINNED_BOARDS = ['ranking', 'standings'];
const MINUTE = 60_000;
// Telegram answers as soon as a message arrives, or after this time without any.
const READ_SECONDS = 50;
const PLAYER_CODE_MS = 60 * MINUTE;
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
 * Posts the news of each party in the results topic of its Telegram group, and reads the messages that
 * connect groups and players. It only makes requests to Telegram, so it needs no public address. The token is never stored, shown or logged.
 */
export function createTelegram({ config, store }) {
  const isConfigured = Boolean(config.telegramToken);
  const codes = new Map();
  const groups = new Map();
  const playerCodes = new Map();
  const stopping = new AbortController();
  const queues = new Map();
  const lastErrors = new Map();
  const waitingBoards = new Set();

  async function call(method, params = {}, timeout = TIMEOUT_MS) {
    let res, body;
    try {
      res = await fetch(`${config.telegramApi}/bot${config.telegramToken}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.any([stopping.signal, AbortSignal.timeout(timeout)]),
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

  /** The title and each line are a text or { html }, which is already escaped. A line can also be { heading: text }. */
  const format = ({ title, lines = [] }) => {
    const html = (text) => text.html ?? escapeHtml(text);
    const bold = (text) => `<b>${html(text)}</b>`;
    return [bold(title), ...lines.map((line) => (line.heading ? bold(line.heading) : html(line)))].join('\n');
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
        waitingBoards.delete(partyId);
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

  const cap = (lines) => (lines.length > MAX_LINES ? [...lines.slice(0, MAX_LINES), '…'] : lines);
  /** The name as HTML, with a mention if possible. Only for news: the boards change too often to mention anyone. */
  function mention(settings, { name, telegram, telegram_id: accountId }) {
    const html = escapeHtml(name);
    if (!settings.notify_mentions) return html;
    if (telegram) return `@${telegram} (${html})`;
    return accountId ? `<a href="tg://user?id=${accountId}">${html}</a>` : html;
  }
  const place = ({ ordinal }, row, name = row.player.name) => `${['🥇', '🥈', '🥉'][row.rank - 1] ?? ordinal(row.rank)} ${name}`;
  const rankingLines = (translator, rows, nameOf = (player) => escapeHtml(player.name)) => cap(rows.map((row) =>
    ({ html: `${place(translator, row, nameOf(row.player))}: ${translator.t('{points} pts', { points: translator.number(row.total) })}` })));
  const withPoints = (overall) => overall.filter((row) => row.total > 0);

  const lengthOf = (lines) => lines.reduce((sum, line) => sum + (line.heading ?? line).length + 1, 0);

  /**
   * Lines of the games and the ending of a message, within what Telegram accepts. `section` gives the
   * lines of a game with up to `max` players, and the first of `limits` that fits is used for all.
   */
  function fitGames({ t }, games, section, limits, ending) {
    const room = MAX_LENGTH - lengthOf(ending);
    let sections;
    for (const max of limits) {
      sections = games.map((game) => section(game, max));
      if (lengthOf(sections.flat()) <= room) break;
    }
    const total = sections.length;
    while (lengthOf(sections.flat()) > room) sections.pop();
    const hidden = total - sections.length;
    return [...sections.flat(), ...(hidden ? ['', t('Games that do not fit here: {count}', { count: hidden })] : []), ...ending];
  }

  const shortList = ({ t, list }, items, max) => (items.length > max
    ? t('{names} and {count} more', { names: items.slice(0, max).join(', '), count: items.length - max })
    : list(items));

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
      return { title: t('These are the games of {party}', { party: party.name }), lines: cap(store.partySummary(party.id).games.map((game) => `• ${game.name}`)) };
    },
    ranking(party, translator) {
      const { overall } = store.partySummary(party.id);
      return { title: translator.t('Ranking of {party}', { party: party.name }), lines: rankingLines(translator, withPoints(overall)) };
    },
    /** Who plays each game and their rank, with as many players per game as fit. */
    standings(party, translator) {
      const { t, resultValue } = translator;
      const played = store.partySummary(party.id).gameRankings.filter(({ rows }) => rows.length);
      const section = ({ game, rows }, max) => ['', { heading: `🎮 ${game.name}` },
        ...rows.slice(0, max).map((row) => place(translator, row) + (game.type === 'points' ? `: ${resultValue('points', row.best)}` : '')),
        ...(rows.length > max ? [t('…and {count} more', { count: rows.length - max })] : [])];
      const ending = config.baseUrl ? ['', t('More details on the web: {link}', { link: config.baseUrl })] : [];
      return {
        title: t('Ranking of each game of {party}', { party: party.name }),
        lines: fitGames(translator, played, section, [10, 9, 8, 7, 6, 5, 4, 3, 2, 1], ending),
      };
    },
    /** Who has not played each game yet. */
    missing(party, translator) {
      const { t } = translator;
      const { gameRankings, players } = store.partySummary(party.id);
      const games = gameRankings.map(({ game, rows }) => ({
        name: game.name,
        isPlayed: rows.length > 0,
        missing: players.filter((p) => !rows.some((row) => row.player.id === p.id)).map((p) => p.name),
      }));
      const unplayed = games.filter((game) => !game.isPlayed).map((game) => game.name);
      const incomplete = games.filter((game) => game.isPlayed && game.missing.length);
      const ending = unplayed.length ? ['', t('Nobody has played yet: {games}', { games: shortList(translator, unplayed, MAX_NAMES) })] : [];
      const section = ({ name, missing }, max) => ['', { heading: `🎮 ${name}` }, shortList(translator, missing, max)];
      return {
        title: t('Still to play in {party}', { party: party.name }),
        lines: incomplete.length || unplayed.length
          ? fitGames(translator, incomplete, section, [Infinity, 20, 10, 5, 3, 1], ending)
          : [t('Everyone has played every game! 🎉')],
      };
    },
    podium(party, translator, settings) {
      const { overall } = store.partySummary(party.id);
      return { title: translator.t('Final podium of {party}', { party: party.name }), lines: rankingLines(translator, withPoints(overall).filter((row) => row.rank <= 3), (player) => mention(settings, player)) };
    },
  };

  /** Kinds of message that the admin can post now by hand. */
  function postable(party) {
    if (party.status === 'voting') return party.voting_ends_at > new Date().toISOString() ? ['voting'] : [];
    if (!withPoints(store.partySummary(party.id).overall).length) return [];
    return party.status === 'closed' ? [...BOARDS, 'podium'] : BOARDS;
  }

  // Boards: the ranking, the standings of each game and who has not played them. One message per party, edited when it changes.

  const boardText = (settings, board) => format(messages[board](store.getParty(settings.party_id), translatorOf(settings)));
  const boardId = (settings, board) => settings?.[`${board}_message_id`];
  const isOutdated = (settings, board) =>
    Boolean(settings[`notify_${board}`]) && boardText(settings, board) !== settings[`${board}_text`];
  /** Its time is not part of the text that is compared, or it would always be different. */
  const withTime = (settings, text) => {
    const { t, dateTime } = translatorOf(settings);
    return `${text}\n\n<i>${escapeHtml(t('Updated: {time}', { time: dateTime(new Date()) }))}</i>`;
  };

  /** Posts a board in a new message, which is the one edited from now on. */
  async function postBoard(settings, board, isSilent) {
    const text = boardText(settings, board);
    const { message_id: id } = await sendText(settings, withTime(settings, text), isSilent);
    store.setBoardMessage(settings.party_id, board, id, text);
    if (PINNED_BOARDS.includes(board)) {
      // Useful but not essential, and the bot may lack the permission.
      await call('pinChatMessage', { chat_id: settings.chat_id, message_id: id, disable_notification: true }).catch(() => {});
    }
    const previous = boardId(settings, board);
    if (previous) await call('deleteMessage', { chat_id: settings.chat_id, message_id: previous }).catch(() => {});
  }

  /** Returns false if there was nothing to send. */
  async function updateBoard(settings, board) {
    if (!isOutdated(settings, board)) return false;
    const { party_id: partyId } = settings;
    const id = boardId(settings, board);
    if (!id) {
      if (!withPoints(store.partySummary(partyId).overall).length) return false;
      return postBoard(settings, board, true);
    }
    const text = boardText(settings, board);
    try {
      await call('editMessageText', { chat_id: settings.chat_id, message_id: id, ...textParams(withTime(settings, text)) });
    } catch (err) {
      if (/message to edit not found|message can't be edited|MESSAGE_ID_INVALID/i.test(err.message)) {
        // Someone deleted it, or the admin has just posted a newer one.
        if (boardId(connection(partyId), board) === id) await postBoard({ ...settings, [`${board}_message_id`]: null }, board, true);
        return;
      }
      if (!/message is not modified/i.test(err.message)) throw err;
    }
    if (boardId(connection(partyId), board) === id) store.setBoardMessage(partyId, board, id, text);
  }

  /** Several changes in a row are sent as one, because the boards are read when their turn comes. */
  function refreshBoards(partyId) {
    const settings = connection(partyId);
    if (waitingBoards.has(partyId) || !settings || !BOARDS.some((board) => isOutdated(settings, board))) return;
    waitingBoards.add(partyId);
    enqueueAction(partyId, async (current) => {
      waitingBoards.delete(partyId);
      let isSent = false;
      for (const board of BOARDS) isSent = (await updateBoard(current, board)) !== false || isSent;
      return isSent;
    });
  }

  /** Catches the changes that do not come from a result, such as a new player or a renamed one. */
  function refreshAllBoards() {
    if (!isConfigured) return;
    for (const { party_id: partyId } of store.listTelegramBoards()) {
      // A group that rejects the bot is not tried every minute, only with the next result.
      if (lastErrors.get(partyId)?.isTemporary !== false) refreshBoards(partyId);
    }
  }

  async function post(party, kind) {
    const settings = connection(party.id);
    if (!settings || !postable(party).includes(kind)) throw new UserError('This cannot be posted now.');
    await showErrors(() => (BOARDS.includes(kind)
      ? postBoard(settings, kind, false)
      : send(settings, messages[kind](party, translatorOf(settings), settings))));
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
      enqueue(party.id, messages.podium(party, translatorOf(settings), settings));
    }
  }

  function gamesChosen(partyId) {
    const settings = connection(partyId);
    if (settings?.notify_voting) enqueue(partyId, messages.games(store.getParty(partyId), translatorOf(settings)));
  }

  /** Runs a change in the results of a party, announces the records and leaders it brings and updates the boards. */
  function track(partyId, change) {
    const result = announce(partyId, change);
    refreshBoards(partyId);
    return result;
  }

  function announce(partyId, change) {
    const settings = connection(partyId);
    if (!settings || !(settings.notify_records || settings.notify_leader)) return change();
    const before = store.partySummary(partyId);
    const result = change();
    const after = store.partySummary(partyId);

    const { t, number, list } = translatorOf(settings);
    // Texts with mentions, so they are HTML.
    const news = [];
    if (settings.notify_records) {
      for (const { game, rows: [first] } of after.gameRankings) {
        // The first score of a game is not a record, because it beats nobody.
        const previous = before.gameRankings.find((g) => g.game.id === game.id)?.rows[0];
        if (game.type === 'points' && previous && first?.best > previous.best) {
          news.push(t('🔥 New record in {game}: {player}, {points} pts (it was {previous}, by {rival})', {
            game: escapeHtml(game.name), player: mention(settings, first.player), points: number(first.best), previous: number(previous.best), rival: mention(settings, previous.player),
          }));
        }
      }
    }
    if (settings.notify_leader) {
      const leaders = (summary) => withPoints(summary.overall).filter((row) => row.rank === 1);
      const ids = (rows) => rows.map((row) => row.player.id).sort().join();
      const [old, current] = [leaders(before), leaders(after)];
      if (old.length && current.length && ids(old) !== ids(current)) {
        const params = { players: list(current.map((row) => mention(settings, row.player))), points: number(current[0].total) };
        news.push(current.length === 1 ? t('👑 {players} takes the lead with {points} pts', params) : t('👑 Tie for the lead at {points} pts: {players}', params));
      }
    }
    // Silent, because there may be many during a party.
    if (news.length) enqueue(partyId, { title: { html: news[0] }, lines: news.slice(1).map((html) => ({ html })), isSilent: true });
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
    if (readError) throw readError;
    if (!groups.has(party.id)) throw new UserError('The message with the code has not arrived. Check that the bot is in the group, send it again and press Connect.');

    const chat = await call('getChat', { chat_id: groups.get(party.id) });
    if (!chat.is_forum) throw new UserError('Turn on Topics in the settings of the group, send the message again and press Connect.');
    const me = await call('getMe');
    const member = await call('getChatMember', { chat_id: chat.id, user_id: me.id });
    if (member.status !== 'administrator' || !member.can_manage_topics) {
      throw new UserError('Make the bot an administrator of the group, with permission to manage topics, and press Connect.');
    }

    const { t } = translatorOf(store.findTelegram(party.id));
    await openResultsTopic(party, chat);
    codes.delete(party.id);
    groups.delete(party.id);

    // Useful but not essential: the group works without them.
    await call('editGeneralForumTopic', { chat_id: chat.id, name: t('Chat') }).catch(() => {});
    if (!store.findTelegram(party.id).invite_link) {
      const link = await call('createChatInviteLink', { chat_id: chat.id, name: party.name.slice(0, 32) }).catch(() => null);
      if (link) store.setInviteLink(party.id, link.invite_link);
    }
    await startResultsTopic(party);
  });

  /** Boards with a message in the group, even if they are no longer updated. */
  const postedBoards = (partyId) => BOARDS.filter((board) => boardId(connection(partyId), board));

  /** Deletes the message of a board and turns the board off, or the next change would post it again. */
  const removeBoard = (party, board) => showErrors(async () => {
    if (!postedBoards(party.id).includes(board)) throw new UserError('This message is no longer in the group.');
    store.stopBoard(party.id, board);
    const settings = connection(party.id);
    try {
      await call('deleteMessage', { chat_id: settings.chat_id, message_id: boardId(settings, board) });
    } catch (err) {
      if (/message can't be deleted|not enough rights/i.test(err.message)) {
        throw new UserError('The bot will not update this message any more, but it cannot delete it. Give it permission to delete messages in the group and try again, or delete it by hand in Telegram.');
      }
      // Someone has already deleted it by hand.
      if (!/message to delete not found|MESSAGE_ID_INVALID/i.test(err.message)) throw err;
    }
    store.setBoardMessage(party.id, board, null, null);
  });

  /**
   * Deletes the results topic with all its messages and starts an empty one. The results of the party
   * stay, so its rankings are posted again.
   */
  const reset = (party) => showErrors(async () => {
    const settings = connection(party.id);
    if (!settings) throw new UserError('This cannot be posted now.');
    // Checked before deleting anything, because without both permissions it would be left halfway.
    const me = await call('getMe');
    const member = await call('getChatMember', { chat_id: settings.chat_id, user_id: me.id });
    if (member.status !== 'administrator' || !member.can_manage_topics || !member.can_delete_messages) {
      throw new UserError('Give the bot permission to delete messages and to manage topics in the group, and try again.');
    }
    try {
      await call('deleteForumTopic', { chat_id: settings.chat_id, message_thread_id: settings.topic_id });
    } catch (err) {
      // Someone deleted it, or an earlier reset did not finish.
      if (!/TOPIC_ID_INVALID|TOPIC_DELETED|thread not found/i.test(err.message)) throw err;
    }
    await openResultsTopic(party, { id: settings.chat_id, title: settings.chat_title });
    await startResultsTopic(party);
    refreshBoards(party.id);
  });

  async function openResultsTopic(party, chat) {
    const { t } = translatorOf(store.findTelegram(party.id));
    const topic = await call('createForumTopic', { chat_id: chat.id, name: t('Results') });
    store.connectTelegram(party.id, { chatId: chat.id, title: chat.title, topicId: topic.message_thread_id });
  }

  /** In a closed topic only those who can manage topics write, so its first message also checks that the bot can. */
  async function startResultsTopic(party) {
    const settings = store.findTelegram(party.id);
    const { t } = translatorOf(settings);
    await call('closeForumTopic', { chat_id: settings.chat_id, message_thread_id: settings.topic_id });
    await send(settings, {
      title: t('Results of {party}', { party: party.name }),
      lines: [t('The news of the party will be posted here. To talk, use the other topic.')],
    });
    lastErrors.delete(party.id);
  }

  function invitation(party) {
    const settings = store.findTelegram(party.id);
    const { t } = translatorOf(settings);
    return settings.invite_link && t('Join the Telegram group of {party}: {link}', { party: party.name, link: settings.invite_link });
  }

  /** Link that opens the bot and tells it who the player is, or null if the bot is not reachable yet. */
  function playerLink(playerId) {
    if (!botName) return null;
    let entry = playerCodes.get(playerId);
    if (!entry || entry.expiresAt <= Date.now()) {
      entry = { code: crypto.randomBytes(16).toString('base64url') };
      playerCodes.set(playerId, entry);
    }
    entry.expiresAt = Date.now() + PLAYER_CODE_MS;
    return `https://t.me/${botName}?start=${entry.code}`;
  }

  // Reading

  let botName = null;
  let nextUpdate;
  let readError = null;

  /** Someone has pressed Start in the bot. */
  async function connectPlayer({ chat, from }, code) {
    const [playerId] = [...playerCodes].find(([, entry]) => entry.code === code && entry.expiresAt > Date.now()) ?? [];
    const player = playerId && store.connectTelegramAccount(playerId, { accountId: from.id, userName: from.username });
    if (!player) {
      const { t } = translators[Object.hasOwn(translators, from.language_code) ? from.language_code : config.defaultLang];
      await call('sendMessage', { chat_id: chat.id, text: t('This link is not valid. Open your page of the party, press Connect Telegram and then Start.') });
      return;
    }
    const { t } = translatorOf(store.findTelegram(player.party_id));
    const party = store.getParty(player.party_id);
    await call('sendMessage', {
      chat_id: chat.id, text: t('Hi {name}! Your Telegram is connected to {party}. You can go back to the web.', { name: player.name, party: party.name }),
    });
  }

  async function readMessage(message) {
    const [, command, code = ''] = message.text?.match(/^\/(start|connect)(?:@\w+)?(?:\s+([\w-]+))?\s*$/) ?? [];
    if (command === 'start' && message.chat.type === 'private') await connectPlayer(message, code);
    if (command === 'connect') {
      const [partyId] = [...codes].find(([, partyCode]) => partyCode === code) ?? [];
      if (partyId) groups.set(partyId, message.chat.id);
    }
  }

  /** Reads the new messages, waiting for them up to `seconds`. Only one at a time: Telegram rejects the rest. */
  async function readUpdates(seconds = 0) {
    try {
      botName ??= (await call('getMe')).username;
      const updates = await call('getUpdates', { offset: nextUpdate, timeout: seconds, allowed_updates: ['message'] }, TIMEOUT_MS + seconds * 1000);
      readError = null;
      for (const update of updates) {
        nextUpdate = update.update_id + 1;
        // A reply that fails, for example because the person has blocked the bot, must not stop the rest.
        if (update.message) await readMessage(update.message).catch((err) => console.warn(`Telegram message not answered: ${err.message}`));
      }
    } catch (err) {
      readError = err;
      throw err;
    }
  }

  async function keepReading() {
    let failures = 0;
    let lastWarning;
    while (!stopping.signal.aborted) {
      try {
        await readUpdates(READ_SECONDS);
        failures = 0;
        lastWarning = null;
      } catch (err) {
        if (stopping.signal.aborted) return;
        if (err.message !== lastWarning) console.warn(`Telegram messages cannot be read: ${err.message}`);
        lastWarning = err.message;
        await wait((err.retryAfter ?? Math.min(5 * 2 ** failures++, 60)) * 1000);
      }
    }
  }

  let timer;
  return {
    isConfigured, playerLink, readUpdates, connectCode, connect, reset, postedBoards, removeBoard, invitation, postable, post, statusChanged, gamesChosen, track, refreshAllBoards,
    lastError: (partyId) => lastErrors.get(partyId)?.message,
    /** Resolves when everything queued so far has been sent or dropped. */
    settled: () => Promise.all(queues.values()),
    start() {
      timer = setInterval(() => {
        try {
          refreshAllBoards();
        } catch (err) {
          console.error(err);
        }
      }, MINUTE);
      if (isConfigured) keepReading();
    },
    stop() {
      clearInterval(timer);
      stopping.abort();
    },
  };
}
