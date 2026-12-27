import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import sharp from 'sharp';
import { UserError } from './errors.js';

const MAX_UPLOAD_MB = 20;
// A form can carry one field per rival, and a match has at most 99 players.
const MAX_FIELDS = 120;
const MAX_SIDE = 1600;
const FORMATS = ['jpeg', 'png', 'webp', 'heif', 'gif'];

export function createPhotos(dataDir) {
  const dir = path.join(dataDir, 'photos');
  fs.mkdirSync(dir, { recursive: true });

  const parser = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: MAX_FIELDS },
  }).single('photo');

  /** Express middleware: parses the form and leaves the picture, if any, in req.file. */
  const upload = (req, res, next) =>
    parser(req, res, (err) => {
      if (err?.code === 'LIMIT_FILE_SIZE') return next(new UserError('The photo cannot be larger than {max} MB.', { params: { max: MAX_UPLOAD_MB } }));
      if (err instanceof multer.MulterError) return next(new UserError('The form could not be read.'));
      next(err);
    });

  /** Re-encodes the picture, which also drops its metadata, such as the GPS location. */
  async function save(file) {
    if (!file?.size) return null;
    const name = `${crypto.randomUUID()}.jpg`;
    let image;
    try {
      const { format } = await sharp(file.buffer).metadata();
      if (!FORMATS.includes(format)) throw new Error(`Unsupported format: ${format}`);
      image = await sharp(file.buffer)
        .rotate()
        .resize(MAX_SIDE, MAX_SIDE, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 80 })
        .toBuffer();
    } catch {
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
