import path from 'node:path';
import express from 'express';
import { createSessions, rejectCrossSite } from './auth.js';
import { openDb } from './db.js';
import { UserError, notFound } from './errors.js';
import { setFlash, takeFlash } from './flash.js';
import { createPhotos } from './photos.js';
import { adminRoutes } from './routes/admin.js';
import { playerRoutes } from './routes/player.js';
import { createStore } from './store.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const FONTS = path.join(ROOT, 'node_modules/@fontsource');

const CSP = [
  "default-src 'none'", "style-src 'self'", "script-src 'self'", "font-src 'self'", "img-src 'self' blob:",
  "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'",
].join('; ');

const numberFormat = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 1, useGrouping: 'always' });
const dateTimeFormat = new Intl.DateTimeFormat('es-ES', { dateStyle: 'short', timeStyle: 'short' });
const dateFormat = new Intl.DateTimeFormat('es-ES', { dateStyle: 'long', timeZone: 'UTC' });

const helpers = {
  number: (n) => numberFormat.format(n),
  dateTime: (iso) => dateTimeFormat.format(new Date(iso)),
  date: (iso) => dateFormat.format(new Date(iso)),
  code: (code) => `${code.slice(0, 4)}-${code.slice(4)}`,
  resultValue: (type, value) => (type === 'points' ? `${numberFormat.format(value)} pts` : `${value}.º`),
};

export function createApp(config) {
  const db = openDb(config.dataDir);
  const context = {
    config,
    store: createStore(db),
    sessions: createSessions(db),
    photos: createPhotos(config.dataDir),
  };

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.set('view engine', 'ejs');
  app.set('views', path.join(ROOT, 'views'));
  Object.assign(app.locals, helpers);

  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Robots-Tag': 'noindex, nofollow',
    });
    next();
  });
  app.get('/healthz', (req, res) => {
    db.prepare('SELECT 1').get();
    res.type('text').send('ok');
  });
  app.use(express.static(path.join(ROOT, 'public'), { maxAge: '1h' }));
  app.use('/fonts', express.static(FONTS, { maxAge: '30d', index: false }));

  app.use(rejectCrossSite);
  app.use(express.urlencoded({ extended: false, limit: '100kb' }));
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method === 'GET') res.locals.flash = takeFlash(req, res);
    next();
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

    // A mistake in a form goes back to the form it came from.
    const back = req.method === 'POST' && known && status === 400 && refererPath(req);
    if (back) {
      setFlash(req, res, 'error', err.message);
      return res.redirect(303, back);
    }
    const message = known ? err.message : status === 500 ? 'Algo ha fallado. Vuelve a intentarlo.' : 'Petición no válida.';
    res.status(status).render('error', { title: 'Error', message, isAdminArea: req.originalUrl.startsWith('/admin') });
  });

  return { app, db, store: context.store };
}

function refererPath(req) {
  const referer = req.get('referer');
  if (!referer || !URL.canParse(referer)) return null;
  const url = new URL(referer);
  return url.host === req.get('host') ? url.pathname.replace(/^\/+/, '/') + url.search : null;
}
