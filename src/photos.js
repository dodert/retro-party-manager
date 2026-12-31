import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import sharp from 'sharp';
import { UserError } from './errors.js';

const MAX_UPLOAD_MB = 20;
// A form can carry one field per rival, and a match has at most 99 players.
const MAX_FIELDS = 120;
const MAX_FIELD_BYTES = 1024;
const MAX_MEGAPIXELS = 64;
const MAX_SIDE = 1600;
const FORMATS = ['jpeg', 'png', 'webp', 'heif', 'gif'];

// Every upload is different, so the cache would only keep decoded pictures in memory.
sharp.cache(false);
// Uploads only ever reach the decoders of the formats above.
sharp.block({ operation: ['VipsForeignLoad'] });
sharp.unblock({ operation: ['Jpeg', 'Png', 'Webp', 'Heif', 'Nsgif'].map((name) => `VipsForeignLoad${name}`) });

export function createPhotos(dataDir) {
  const dir = path.join(dataDir, 'photos');
  fs.mkdirSync(dir, { recursive: true });

  const parser = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: MAX_FIELDS, fieldSize: MAX_FIELD_BYTES },
  }).single('photo');

  /** Parses the form and leaves the picture, if any, in req.file. */
  const upload = (req, res) => new Promise((resolve, reject) => {
    parser(req, res, (err) => {
      if (err?.code === 'LIMIT_FILE_SIZE') return reject(new UserError('The photo cannot be larger than {max} MB.', { params: { max: MAX_UPLOAD_MB } }));
      // Fields such as value[a]=1 arrive as objects, and no form sends them. Only the rivals can be a list.
      const isText = (value) => typeof value === 'string';
      const isValid = !err && Object.entries(req.body ?? {}).every(([name, value]) =>
        isText(value) || (name === 'rivals' && Array.isArray(value) && value.every(isText)));
      if (isValid) resolve();
      else reject(new UserError('The form could not be read.'));
    });
  });

  // A small file can hold a huge picture, so they are decoded one at a time to bound the memory.
  let queue = Promise.resolve();
  function save(file) {
    if (!file?.size) return Promise.resolve(null);
    const saved = queue.then(() => encode(file));
    queue = saved.catch(() => {});
    return saved;
  }

  /** Re-encodes the picture, which also drops its metadata, such as the GPS location. */
  async function encode(file) {
    const name = `${crypto.randomUUID()}.jpg`;
    let image;
    try {
      const { format, width, height } = await sharp(file.buffer, { limitInputPixels: false }).metadata();
      if (!FORMATS.includes(format)) throw new Error(`Unsupported format: ${format}`);
      if (width * height > MAX_MEGAPIXELS * 1e6) {
        throw new UserError('The photo cannot have more than {max} megapixels.', { params: { max: MAX_MEGAPIXELS } });
      }
      image = await sharp(file.buffer)
        .rotate()
        .resize(MAX_SIDE, MAX_SIDE, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 80 })
        .toBuffer();
    } catch (err) {
      if (err instanceof UserError) throw err;
      throw new UserError('The photo could not be read. Try a JPG or PNG image.');
    }
    await fs.promises.writeFile(path.join(dir, name), image);
    return name;
  }

  const remove = (names) =>
    Promise.all(names.map((name) => fs.promises.rm(path.join(dir, name), { force: true })));

  const send = (res, name) =>
    res.sendFile(name, { root: dir, headers: { 'Cache-Control': 'private, no-cache' } });

  return { upload, save, remove, send };
}
