// File-storage seam for dispatch attachments. This module owns where uploads live.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { UPLOAD_MIME_ALLOWLIST } = require('../config/constants');

const UPLOADS_ROOT = path.resolve(__dirname, '..', '..', 'uploads');

const EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};

const extensionFor = (mime) => (UPLOAD_MIME_ALLOWLIST.includes(mime) ? EXT[mime] : null);

const badRequest = (message) => Object.assign(new Error(message), { status: 400 });

const buildStorageKey = (ticketId, mime) => {
  const id = Number(ticketId);
  if (ticketId === null || ticketId === '' || !Number.isInteger(id) || id <= 0) {
    throw badRequest(`Invalid ticket id: ${JSON.stringify(ticketId)}`);
  }
  const ext = extensionFor(mime);
  if (!ext) {
    const err = new Error(`Unsupported attachment type: ${JSON.stringify(mime)}`);
    err.status = 400;
    throw err;
  }
  return `dispatch/${id}/${crypto.randomUUID()}.${ext}`;
};

// Compare resolved absolute paths; scanning the key for ".." would miss absolute paths.
const resolvePath = (storageKey) => {
  if (typeof storageKey !== 'string' || storageKey.includes('\0')) {
    throw badRequest('Invalid storage key');
  }
  const full = path.resolve(UPLOADS_ROOT, storageKey);
  if (!full.startsWith(UPLOADS_ROOT + path.sep)) {
    const err = new Error('Invalid storage key: outside the uploads root');
    err.status = 400;
    throw err;
  }
  return full;
};

const writeBuffer = async (storageKey, buffer) => {
  const full = resolvePath(storageKey);
  await fs.promises.mkdir(path.dirname(full), { recursive: true });
  await fs.promises.writeFile(full, buffer);
};

const removeKey = async (storageKey) => {
  try {
    await fs.promises.unlink(resolvePath(storageKey));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
};

module.exports = { extensionFor, buildStorageKey, resolvePath, writeBuffer, removeKey };
