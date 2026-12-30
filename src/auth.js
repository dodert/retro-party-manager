import crypto from 'node:crypto';
import net from 'node:net';
import { UserError } from './errors.js';

const DAY = 24 * 60 * 60 * 1000;
const COOKIES = {
  admin: { name: 'admin_session', maxAge: 7 * DAY },
  player: { name: 'player_session', maxAge: 60 * DAY },
};

const sha256 = (text) => crypto.createHash('sha256').update(text).digest();

export const safeEqual = (a, b) => crypto.timingSafeEqual(sha256(String(a ?? '')), sha256(String(b ?? '')));

export function readCookie(req, name) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [key, ...value] = part.trim().split('=');
    if (key !== name) continue;
    try {
      return decodeURIComponent(value.join('='));
    } catch {
      return null;
    }
  }
  return null;
}

export const cookieOptions = (req) => ({ httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/' });

/** Sessions live in the database; the cookie only holds a random id, stored hashed. */
export function createSessions(db) {
  const hash = (id) => sha256(id).toString('hex');

  // Admin sessions end on restart, so changing ADMIN_PASSWORD always logs everyone out.
  db.prepare('DELETE FROM sessions WHERE player_id IS NULL').run();

  function start(req, res, kind, playerId = null) {
    const { name, maxAge } = COOKIES[kind];
    end(req, res, kind);
    db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    const id = crypto.randomBytes(32).toString('base64url');
    db.prepare('INSERT INTO sessions (id_hash, player_id, expires_at) VALUES (?, ?, ?)')
      .run(hash(id), playerId, Date.now() + maxAge);
    res.cookie(name, id, { ...cookieOptions(req), maxAge });
  }

  function end(req, res, kind) {
    const id = readCookie(req, COOKIES[kind].name);
    if (id) db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(hash(id));
    res.clearCookie(COOKIES[kind].name, cookieOptions(req));
  }

  function find(req, kind) {
    const id = readCookie(req, COOKIES[kind].name);
    if (!id) return null;
    const session = db.prepare('SELECT * FROM sessions WHERE id_hash = ? AND expires_at > ?').get(hash(id), Date.now());
    const isAdminSession = session?.player_id === null;
    return session && isAdminSession === (kind === 'admin') ? session : null;
  }

  return {
    startAdmin: (req, res) => start(req, res, 'admin'),
    startPlayer: (req, res, playerId) => start(req, res, 'player', playerId),
    endAdmin: (req, res) => end(req, res, 'admin'),
    endPlayer: (req, res) => end(req, res, 'player'),
    isAdmin: (req) => Boolean(find(req, 'admin')),
    playerId: (req) => find(req, 'player')?.player_id ?? null,
  };
}

/** An IPv6 user owns at least a whole /64 network, so all its addresses count as one. */
export function networkOf(ip) {
  if (!net.isIPv6(ip) || ip.includes('.')) return ip;
  const [head, tail] = ip.split('::').map((part) => (part ? part.split(':') : []));
  const groups = tail ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  return groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':');
}

/** Counts events by key. Once a key has `max` of them, `isFull` until `windowMs` after the first one. */
export function createCounter({ max, windowMs }) {
  const entries = new Map();
  const current = (key) => {
    const entry = entries.get(key);
    return entry && entry.resetAt > Date.now() ? entry : null;
  };
  return {
    isFull: (key) => (current(key)?.count ?? 0) >= max,
    add(key) {
      const time = Date.now();
      for (const [other, entry] of entries) if (entry.resetAt <= time) entries.delete(other);
      const entry = current(key) ?? { count: 0, resetAt: time + windowMs };
      entry.count += 1;
      entries.set(key, entry);
    },
  };
}

/** Limits failed attempts per IP. Successful ones do not count: a whole party shares one IP. */
export function createFailureLimiter(options) {
  const failures = createCounter(options);
  return {
    check(ip) {
      if (failures.isFull(networkOf(ip))) {
        throw new UserError('Too many failed attempts. Wait a few minutes and try again.', { status: 429 });
      }
    },
    fail: (ip) => failures.add(networkOf(ip)),
  };
}

/** Rejects form posts that come from another website. */
export function rejectCrossSite(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const site = req.get('sec-fetch-site');
  const origin = req.get('origin');
  let allowed = true;
  if (site) allowed = site === 'same-origin' || site === 'none';
  else if (origin) allowed = URL.canParse(origin) && new URL(origin).host === req.get('host');
  next(allowed ? undefined : new UserError('Request rejected: it comes from another website.', { status: 403 }));
}
