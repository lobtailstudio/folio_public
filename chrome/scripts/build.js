#!/usr/bin/env node
// Chrome build: source -> chrome/build (load this folder in Chrome) -> release zip.
//
//   chrome/src/extension/   hand-written extension files (manifest, background, icons)
//   shared/                 sync code shared with the macOS bridge (copied in)
//   chrome/src/ui/          React UI, compiled by Vite
//   chrome/build/           generated, never edited by hand, not in git
//   release/chrome/         zip for the Chrome Web Store, not in git

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const AdmZip = require('adm-zip');

const CHROME = path.join(__dirname, '..');
const ROOT = path.join(CHROME, '..');
const BUILD = path.join(CHROME, 'build');
const RELEASE = path.join(ROOT, 'release', 'chrome');
const SHARED_FILES = ['crypto.js', 'sync-engine.js'];

// Step 1: clean build folder, copy hand-written + shared files
fs.rmSync(BUILD, { recursive: true, force: true });
fs.mkdirSync(BUILD, { recursive: true });
fs.cpSync(path.join(CHROME, 'src', 'extension'), BUILD, { recursive: true });
for (const f of SHARED_FILES) fs.copyFileSync(path.join(ROOT, 'shared', f), path.join(BUILD, f));

// Step 2: React + Kumo UI with Vite (writes into chrome/build)
console.log('Building React UI assets...');
execSync('npx vite build', { stdio: 'inherit', cwd: CHROME });

// Step 3: zip for the Chrome Web Store
const version = JSON.parse(fs.readFileSync(path.join(BUILD, 'manifest.json'), 'utf8')).version;
fs.mkdirSync(RELEASE, { recursive: true });
const zipFileName = `folio-v${version}.zip`;
const zipPath = path.join(RELEASE, zipFileName);
if (fs.existsSync(zipPath)) {
  fs.unlinkSync(zipPath);
  console.log(`Removed existing: ${zipFileName}`);
}

console.log(`Building Chrome Web Store package...\nVersion: ${version}`);

try {
  const zip = new AdmZip();
  (function addDir(dirPath, zipRelPath) {
    for (const entry of fs.readdirSync(dirPath)) {
      if (entry === '.DS_Store') continue;
      const fullPath = path.join(dirPath, entry);
      const relPath = zipRelPath ? `${zipRelPath}/${entry}` : entry;
      if (fs.statSync(fullPath).isDirectory()) addDir(fullPath, relPath);
      else zip.addLocalFile(fullPath, zipRelPath || '');
    }
  })(BUILD, '');
  zip.writeZip(zipPath);

  console.log(`\n✓ Package created: release/chrome/${zipFileName}`);
  console.log(`  Size: ${(fs.statSync(zipPath).size / (1024 * 1024)).toFixed(2)} MB`);
  console.log(`\nReady to upload to Chrome Web Store!`);
} catch (error) {
  console.error('Error creating zip:', error.message);
  process.exit(1);
}
