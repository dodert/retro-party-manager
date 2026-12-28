import { cookieOptions, readCookie } from './auth.js';

const NAME = 'flash';
const TYPES = ['ok', 'warning', 'error'];

/** One-time message shown on the next page, for the redirect after a form post. */
export function setFlash(req, res, type, text) {
  res.cookie(NAME, JSON.stringify({ type, text }), { ...cookieOptions(req), maxAge: 60_000 });
}

export function takeFlash(req, res) {
  const raw = readCookie(req, NAME);
  if (!raw) return null;
  res.clearCookie(NAME, cookieOptions(req));
  try {
    const { type, text } = JSON.parse(raw);
    return { type: TYPES.includes(type) ? type : 'ok', text: String(text) };
  } catch {
    return null;
  }
}
