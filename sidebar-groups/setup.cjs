#!/usr/bin/env node
'use strict';

process.noAsar = true;

const fs = require('fs');
const os = require('os');
const path = require('path');
const { readAsarLayout, patchAsarArchive } = require('../shared/asar_patcher');

const BEGIN_MARK = '// ===== AGY_SIDEBAR_GROUPS_BEGIN =====';
const END_MARK = '// ===== AGY_SIDEBAR_GROUPS_END =====';

function resolveResourcesDir() {
  const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const candidates = [
    path.join(localApp, 'Programs', 'antigravity', 'resources'),
    path.join(localApp, 'Programs', 'Antigravity', 'resources')
  ];
  for (const d of candidates) {
    if (fs.existsSync(path.join(d, 'app.asar'))) return d;
  }
  throw new Error('Could not find Antigravity resources/app.asar');
}

function stripBlock(text) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`\\n?${esc(BEGIN_MARK)}[\\s\\S]*?${esc(END_MARK)}\\n?`, 'g');
  return String(text || '').replace(re, '').trimEnd();
}

function applyPatch(uninstall = false) {
  const resourcesDir = resolveResourcesDir();
  const asarPath = path.join(resourcesDir, 'app.asar');
  const mainBridge = fs.readFileSync(path.join(__dirname, 'main_bridge.js'), 'utf8').trim();
  const preloadGroups = fs.readFileSync(path.join(__dirname, 'preload_groups.js'), 'utf8').trim();

  const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sidebar-groups-'));
  try {
    const srcCopy = path.join(buildDir, 'source.asar');
    const outCopy = path.join(buildDir, 'patched.asar');
    fs.copyFileSync(asarPath, srcCopy);

    const modifierMap = new Map([
      ['dist/main.js', (orig) => {
        const clean = stripBlock(orig);
        return uninstall ? clean + '\n' : clean + '\n\n' + mainBridge + '\n';
      }],
      ['dist/preload.js', (orig) => {
        const clean = stripBlock(orig);
        return uninstall ? clean + '\n' : clean + '\n\n' + preloadGroups + '\n';
      }]
    ]);

    patchAsarArchive(srcCopy, outCopy, modifierMap);
    fs.copyFileSync(outCopy, asarPath);
    console.log(uninstall ? '[OK] AGY Sidebar Groups removed from app.asar' : '[OK] AGY Sidebar Groups installed into app.asar');
  } finally {
    fs.rmSync(buildDir, { recursive: true, force: true });
  }
}

function checkPatch() {
  const resourcesDir = resolveResourcesDir();
  const asarPath = path.join(resourcesDir, 'app.asar');
  const layout = readAsarLayout(asarPath);
  const mainBuf = layout.files.get('dist/main.js')?.body || Buffer.alloc(0);
  const preloadBuf = layout.files.get('dist/preload.js')?.body || Buffer.alloc(0);
  console.log(JSON.stringify({
    asarPath,
    mainPatched: mainBuf.includes(BEGIN_MARK),
    preloadPatched: preloadBuf.includes(BEGIN_MARK)
  }, null, 2));
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes('--check')) checkPatch();
  else if (args.includes('--uninstall')) applyPatch(true);
  else applyPatch(false);
}

module.exports = { applyPatch, checkPatch };
