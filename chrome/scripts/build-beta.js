#!/usr/bin/env node
// Local test copy: same code as the store build, but named "Folio Beta" so it can sit
// next to the store install. Load release/beta with "Load unpacked".
// Prints the extension id Chrome will give it (derived from the folder path); the
// login service only accepts ids listed in EXT_IDS (cloudflare/wrangler-oauth.toml).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
const SRC = path.join(ROOT, 'chrome', 'build');
const DEST = fs.realpathSync(path.join(ROOT, 'release')) + '/beta';

fs.rmSync(DEST, { recursive: true, force: true });
fs.cpSync(SRC, DEST, { recursive: true });
const mf = path.join(DEST, 'manifest.json');
const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
m.name = 'Folio Beta';
if (m.action) m.action.default_title = 'Folio Beta';
fs.writeFileSync(mf, JSON.stringify(m, null, 2));

const id = [...crypto.createHash('sha256').update(DEST).digest().subarray(0, 16)]
  .map(b => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 15))).join('');
console.log(`Beta build: ${DEST}\nComputed id (a guess; Chrome may differ, check chrome://extensions): ${id}`);
