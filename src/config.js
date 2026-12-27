import path from 'node:path';

const MIN_PASSWORD_LENGTH = 10;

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

  const trustProxy = Number(env.TRUST_PROXY || 1);
  if (!Number.isInteger(trustProxy) || trustProxy < 0) {
    throw new Error('TRUST_PROXY must be an integer greater than or equal to 0.');
  }

  return {
    adminUser,
    adminPassword,
    baseUrl,
    trustProxy,
    dataDir: path.resolve(env.DATA_DIR || './data'),
    port: Number(env.PORT || 3000),
  };
}
