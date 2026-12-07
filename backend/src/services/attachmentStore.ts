// File-storage seam for dispatch photos and ticket attachments. This module owns where uploads live.
// shortcut: local disk, single API server; move to S3-compatible storage when running more than one instance.
import { UPLOAD_MIME_ALLOWLIST } from '../config/constants.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// This file runs from src/services (tsx) or dist/src/services (compiled); uploads/ is always backend/uploads.
const UPLOADS_ROOT = path.resolve(
  import.meta.dirname,
  import.meta.filename.endsWith('.js') ? '../../..' : '../..',
  'uploads'
);

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};

const extensionFor = (mime: string) => (UPLOAD_MIME_ALLOWLIST.includes(mime) ? EXT[mime] : null);

const badRequest = (message: string) => Object.assign(new Error(message), { status: 400 });

const buildStorageKey = (ticketId: number, mime: string) => {
  const id = Number(ticketId);
  if (!Number.isInteger(id) || id <= 0) {
    throw badRequest(`Invalid ticket id: ${JSON.stringify(ticketId)}`);
  }
  const ext = extensionFor(mime);
  if (!ext) {
    throw badRequest(`Unsupported attachment type: ${JSON.stringify(mime)}`);
  }
  return `dispatch/${id}/${crypto.randomUUID()}.${ext}`;
};

// Ticket attachments accept any file type, so the key carries no extension; the type lives in the DB row.
const buildTicketFileKey = (ticketId: number) => {
  if (!Number.isInteger(ticketId) || ticketId <= 0) throw badRequest(`Invalid ticket id: ${ticketId}`);
  return `tickets/${ticketId}/${crypto.randomUUID()}`;
};

// Only these are ever served inline; every other type downloads as application/octet-stream.
const INLINE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** The name shown and offered on download: basename only, no control characters, at most 200 chars. */
const safeDisplayName = (name: string) => {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
  const base = (name.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return base === '' || base === '.' || base === '..' ? 'file' : base.slice(-200);
};

// Compare resolved absolute paths; scanning the key for ".." would miss absolute paths.
const resolvePath = (storageKey: string) => {
  if (typeof storageKey !== 'string' || storageKey.includes('\0')) {
    throw badRequest('Invalid storage key');
  }
  const full = path.resolve(UPLOADS_ROOT, storageKey);
  if (!full.startsWith(UPLOADS_ROOT + path.sep)) {
    throw badRequest('Invalid storage key: outside the uploads root');
  }
  return full;
};

const writeBuffer = async (storageKey: string, buffer: Buffer) => {
  const full = resolvePath(storageKey);
  await fs.promises.mkdir(path.dirname(full), { recursive: true });
  await fs.promises.writeFile(full, buffer);
};

const removeKey = async (storageKey: string) => {
  try {
    await fs.promises.unlink(resolvePath(storageKey));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
};

export {
  extensionFor,
  buildStorageKey,
  buildTicketFileKey,
  safeDisplayName,
  INLINE_TYPES,
  resolvePath,
  writeBuffer,
  removeKey,
};
