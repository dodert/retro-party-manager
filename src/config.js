import path from 'node:path';

const MIN_PASSWORD_LENGTH = 10;

export function loadConfig(env = process.env) {
  const adminUser = env.ADMIN_USER?.trim();
  const adminPassword = env.ADMIN_PASSWORD;
  if (!adminUser) throw new Error('Falta la variable ADMIN_USER.');
  if (!adminPassword || adminPassword.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`ADMIN_PASSWORD debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.`);
  }

  let baseUrl = null;
  if (env.BASE_URL?.trim()) {
    const url = new URL(env.BASE_URL.trim());
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new Error('BASE_URL debe empezar por http:// o https://.');
    }
    baseUrl = url.origin;
  }

  const trustProxy = Number(env.TRUST_PROXY || 1);
  if (!Number.isInteger(trustProxy) || trustProxy < 0) {
    throw new Error('TRUST_PROXY debe ser un número entero igual o mayor que 0.');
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
