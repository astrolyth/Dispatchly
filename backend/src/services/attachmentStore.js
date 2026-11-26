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

const buildStorageKey = (ticketId, mime) => {
  const ext = extensionFor(mime);
  if (!ext) {
    const err = new Error(`Unsupported attachment type: ${JSON.stringify(mime)}`);
    err.status = 400;
    throw err;
  }
  return `dispatch/${ticketId}/${crypto.randomUUID()}.${ext}`;
};

// Compare resolved absolute paths; scanning the key for ".." would miss absolute paths.
const resolvePath = (storageKey) => {
  const full = path.resolve(UPLOADS_ROOT, String(storageKey));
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
