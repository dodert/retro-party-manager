import path from 'node:path';
import express from 'express';
import { assetsPath } from './assets.js';
import { cookieOptions, createSessions, readCookie, rejectCrossSite } from './auth.js';
import { avatarOf, avatarSvg } from './avatars.js';
import { openDb } from './db.js';
import { UserError, notFound } from './errors.js';
import { setFlash, takeFlash } from './flash.js';
import { LANGUAGES, translators } from './i18n.js';
import { createPhotos } from './photos.js';
import { adminRoutes } from './routes/admin.js';
import { playerRoutes } from './routes/player.js';
import { TELEGRAM_USER_PATTERN, createStore, isLocked, isVotingOpen, statusLabel } from './store.js';
import { createTelegram } from './telegram.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const FONTS = path.join(ROOT, 'node_modules/@fontsource');

const CSP = [
  "default-src 'none'", "style-src 'self'", "script-src 'self'", "font-src 'self'", "img-src 'self' blob:",
  "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'",
].join('; ');

const LANG_COOKIE = 'lang';
const LANG_MAX_AGE = 365 * 24 * 60 * 60 * 1000;

const formatCode = (code) => `${code.slice(0, 4)}-${code.slice(4)}`;

/** Value of a datetime-local field, in the time zone of the server like every date shown. */
function dateTimeInput(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function createApp(config) {
  const db = openDb(config.dataDir);
  const store = createStore(db);
  const telegram = createTelegram({ config, store });
  const context = {
    config,
    store,
    telegram,
    sessions: createSessions(db),
    photos: createPhotos(config.dataDir),
  };

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  // Otherwise /ADMIN would also work, and avoid a rule for /admin in the proxy or in Cloudflare.
  app.enable('case sensitive routing');
  app.set('view engine', 'ejs');
  app.set('views', path.join(ROOT, 'views'));
  const assets = assetsPath(PUBLIC);
  Object.assign(app.locals, { assets, version: config.version, code: formatCode, languages: LANGUAGES, avatarOf, isLocked, isVotingOpen, statusLabel, dateTimeInput, telegramUserPattern: TELEGRAM_USER_PATTERN });

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Robots-Tag': 'noindex, nofollow',
    });
    next();
  });
  // Before any route, because the error page needs the language too.
  app.use((req, res, next) => {
    const chosen = readCookie(req, LANG_COOKIE);
    Object.assign(res.locals, translators[Object.hasOwn(translators, chosen) ? chosen : config.defaultLang]);
    next();
  });
  app.get('/healthz', (req, res) => {
    db.prepare('SELECT 1').get();
    res.type('text').send('ok');
  });
  // In development the files change while the server runs, so they are always checked again.
  const isRelease = config.version !== 'dev';
  app.use(assets, express.static(PUBLIC, { maxAge: isRelease ? '1y' : 0, immutable: isRelease, index: false }));
  app.get('/avatars/:id.svg', (req, res, next) => {
    const svg = avatarSvg(req.params.id);
    if (!svg) return next();
    res.set('Cache-Control', 'public, max-age=3600').type('svg').send(svg);
  });
  app.use('/fonts', express.static(FONTS, { maxAge: '30d', index: false }));

  app.use(rejectCrossSite);
  app.use(express.urlencoded({ extended: false, limit: '100kb' }));
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method === 'GET') res.locals.flash = takeFlash(req, res);
    next();
  });

  app.post('/language', (req, res) => {
    const lang = req.body?.lang;
    if (Object.hasOwn(translators, lang)) {
      res.cookie(LANG_COOKIE, lang, { ...cookieOptions(req), maxAge: LANG_MAX_AGE });
    }
    res.redirect(303, refererPath(req) ?? '/');
  });

  app.use('/admin', adminRoutes(context));
  app.use('/', playerRoutes(context));

  app.use((req, res, next) => next(notFound()));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    // http-errors raised by Express (malformed body, bad URL…) carry a 4xx status.
    const known = err instanceof UserError;
    const status = known ? err.status : err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) console.error(err);

    const { t } = res.locals;
    // A mistake in a form goes back to the form it came from.
    const back = req.method === 'POST' && known && status === 400 && refererPath(req);
    if (back) {
      setFlash(req, res, 'error', t(err.message, err.params));
      return res.redirect(303, back);
    }
    const message = known ? t(err.message, err.params)
      : status === 500 ? t('Something went wrong. Try again.') : t('Invalid request.');
    res.status(status).render('error', { title: 'Error', message, isAdminArea: req.originalUrl.startsWith('/admin') });
  });

  return { app, db, store, telegram };
}

function refererPath(req) {
  const referer = req.get('referer');
  if (!referer || !URL.canParse(referer)) return null;
  const url = new URL(referer);
  return url.host === req.get('host') ? url.pathname.replace(/^\/+/, '/') + url.search : null;
}
