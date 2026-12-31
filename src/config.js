import net from 'node:net';
import path from 'node:path';
import { LANGUAGES } from './i18n.js';

const MIN_PASSWORD_LENGTH = 10;

const LANGUAGE_CODES = Object.keys(LANGUAGES);

const isNetwork = (text) => {
  const [address, bits, ...rest] = text.split('/');
  const maxBits = { 4: 32, 6: 128 }[net.isIP(address)];
  return Boolean(maxBits) && !rest.length && (bits === undefined || (/^\d+$/.test(bits) && Number(bits) >= 1 && Number(bits) <= maxBits));
};

/** Number of proxies in front, or the addresses of the ones to trust, separated by commas. */
function parseTrustProxy(input) {
  const text = input?.trim() || '1';
  if (/^\d+$/.test(text)) return Number(text);
  const networks = text.split(',').map((part) => part.trim());
  if (!networks.every(isNetwork)) {
    throw new Error('TRUST_PROXY must be a number of proxies or a list of addresses, for example 172.18.0.5 or 172.18.0.0/16.');
  }
  return networks;
}

export function loadConfig(env = process.env) {
  const adminUser = env.ADMIN_USER?.trim();
  const adminPassword = env.ADMIN_PASSWORD;
  if (!adminUser) throw new Error('ADMIN_USER is required.');
  if (!adminPassword || adminPassword.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`ADMIN_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters long.`);
  }

  let baseUrl = null;
  if (env.BASE_URL?.trim()) {
    const url = new URL(env.BASE_URL.trim());
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new Error('BASE_URL must start with http:// or https://.');
    }
    baseUrl = url.origin;
  }

  const defaultLang = env.DEFAULT_LANG?.trim() || 'es';
  if (!LANGUAGE_CODES.includes(defaultLang)) {
    throw new Error(`DEFAULT_LANG must be one of: ${LANGUAGE_CODES.join(', ')}.`);
  }

  const telegramToken = env.TELEGRAM_BOT_TOKEN?.trim() || null;
  if (telegramToken && !/^\d+:[\w-]+$/.test(telegramToken)) {
    throw new Error('TELEGRAM_BOT_TOKEN is not valid. Copy it whole from @BotFather.');
  }

  return {
    adminUser,
    adminPassword,
    baseUrl,
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    defaultLang,
    telegramToken,
    telegramApi: 'https://api.telegram.org',
    // Commit the image was built from.
    version: env.APP_VERSION?.slice(0, 7) || 'dev',
    dataDir: path.resolve(env.DATA_DIR || './data'),
    port: Number(env.PORT || 3000),
  };
}
