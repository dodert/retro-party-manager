import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Path that serves the files of a folder. It changes with their content, so neither browsers nor
 * proxies such as Cloudflare can mix a new page with the scripts and styles of an older version.
 */
export function assetsPath(dir) {
  const hash = crypto.createHash('sha256');
  for (const name of fs.readdirSync(dir).sort()) {
    hash.update(name).update(fs.readFileSync(path.join(dir, name)));
  }
  return `/assets/${hash.digest('hex').slice(0, 12)}`;
}
