#!/usr/bin/env node
'use strict';

process.noAsar = true;

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const vm = require('vm');

async function testLiveConversationService() {
  const daemonDir = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
  if (!fs.existsSync(daemonDir)) {
    console.log('[SKIP] daemon dir not found');
    return;
  }
  const files = fs.readdirSync(daemonDir)
    .filter((f) => f.startsWith('hub_') && f.endsWith('.json'))
    .map((f) => ({ fp: path.join(daemonDir, f), m: fs.statSync(path.join(daemonDir, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);

  let hub = null;
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(f.fp, 'utf8'));
      if (j && j.csrfToken && (j.httpPort || j.httpsPort)) {
        try { process.kill(j.pid, 0); hub = j; break; } catch {}
      }
    } catch {}
  }
  assert(hub, 'Expected live Antigravity Language Server hub');

  const call = (port, useHttps) => new Promise((resolve) => {
    const mod = useHttps ? https : http;
    const r = mod.request({
      hostname: '127.0.0.1',
      port: Number(port),
      path: '/product.v1.ConversationService/ListConversations',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': hub.csrfToken,
        'x-codeium-csrf-token': hub.csrfToken
      },
      timeout: 3000,
      ...(useHttps ? { rejectUnauthorized: false } : {})
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, raw: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', (e) => resolve({ error: e.message }));
    r.write(JSON.stringify({ pageSize: 100, includeArchived: false }));
    r.end();
  });

  let out = hub.httpPort ? await call(hub.httpPort, false) : null;
  if (!out || out.status !== 200) out = hub.httpsPort ? await call(hub.httpsPort, true) : out;
  assert(out && out.status === 200, `ListConversations failed: ${out && (out.status || out.error)}`);
  const data = JSON.parse(out.raw);
  const list = data.conversations || [];
  assert(list.length > 0, 'Expected at least 1 conversation from ListConversations');
  const titledCount = list.filter((c) => ((c.annotations && c.annotations.title) || (c.state && c.state.summary) || '').trim().length > 0).length;
  assert(titledCount === list.length, `Some conversations missing title: ${titledCount}/${list.length}`);
  console.log(`[PASS] Live ConversationService returned ${list.length} conversations (all titled)`);
}

async function testMainBridgeContextMenuHook() {
  const mainSrc = fs.readFileSync(path.join(__dirname, 'main_bridge.js'), 'utf8');
  assert(mainSrc.includes("channel === 'window:show-context-menu'"), 'main_bridge must wrap window:show-context-menu');
  assert(mainSrc.includes("label: '移至分区'"), 'main_bridge must inject 移至分区 submenu');

  // Execute main_bridge inside a mock Electron sandbox to test real IPC menu interception end-to-end
  const handlers = new Map();
  const listeners = new Map();
  const mockElectron = {
    ipcMain: {
      handle(ch, fn) { handlers.set(ch, fn); },
      on(ch, fn) { listeners.set(ch, fn); }
    }
  };
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sg-test-'));
  const mockOs = { homedir: () => tmpHome };
  const fakeRequire = (name) => {
    if (name === 'electron') return mockElectron;
    if (name === 'os') return mockOs;
    return require(name);
  };
  const sandbox = { require: fakeRequire, globalThis: {}, console, process, Buffer, Date, Math, Set, Map, JSON, Object, Array, Number, String, Boolean, Promise };
  sandbox.globalThis = sandbox;

  try {
    vm.runInNewContext(mainSrc, sandbox);

    // Seed a group in temp store
    await handlers.get('agy-sidebar-groups:save')({}, {
      groups: [{ id: 'grp_hw', name: '硬件学习', collapsed: false }],
      assignments: {},
      titles: {}
    });

    // Simulate Antigravity registering 'window:show-context-menu' AFTER main_bridge ran
    let capturedMenuItems = null;
    mockElectron.ipcMain.handle('window:show-context-menu', async (_ev, items) => {
      capturedMenuItems = items;
      return '__agy_sg_move__:grp_hw';
    });

    // Simulate renderer notifying right-click on a conversation
    const sentEvents = [];
    const mockEvent = { sender: { id: 42, send: (ch, data) => sentEvents.push({ ch, data }) } };
    const testCid = 'f8b92c95-f4f0-4d53-9c21-69c712be3ced';
    listeners.get('agy-sidebar-groups:right-clicked')(mockEvent, { convId: testCid, title: '水声学原理期末冲刺复习' });

    // Simulate frontend invoking native context menu
    const ret = await handlers.get('window:show-context-menu')(mockEvent, [
      { id: 'rename', label: '重命名' },
      { id: 'pin', label: '置顶' },
      { type: 'separator' },
      { id: 'archive', label: '归档' },
      { id: 'delete', label: '永久删除' }
    ]);

    assert.strictEqual(ret, null, 'Handled custom menu action must return null to host frontend');
    assert(Array.isArray(capturedMenuItems), 'Host context menu handler must receive injected items');
    const moveMenu = capturedMenuItems.find((it) => it && it.id === '__agy_sg_submenu__');
    assert(moveMenu && moveMenu.label === '移至分区' && moveMenu.type === 'submenu', 'Must inject native 移至分区 submenu');
    assert(moveMenu.submenu.some((s) => s.id === '__agy_sg_move__:grp_hw' && s.label === '硬件学习'), 'Submenu must list groups');
    assert(moveMenu.submenu.some((s) => s.id === '__agy_sg_new__' && s.label === '新建分区...'), 'Submenu must include 新建分区...');

    // Verify store updated and pushed back to renderer
    const saved = await handlers.get('agy-sidebar-groups:load')();
    assert.strictEqual(saved.assignments[testCid], 'grp_hw', 'Conversation must be assigned to grp_hw');
    assert(sentEvents.some((e) => e.ch === 'agy-sidebar-groups:store-updated'), 'Must push store-updated event to renderer');
    console.log('[PASS] Native Electron window:show-context-menu interception & 移至分区 submenu E2E verified');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

function testPreloadBehaviors() {
  const src = fs.readFileSync(path.join(__dirname, 'preload_groups.js'), 'utf8');

  // 1. Plain-text "新建分区" without "+" inside customize sidebar menu
  assert(src.includes("item.textContent = '新建分区';"), 'Customize menu item must be plain text 新建分区 without +');

  // 2. GPT-style group menu items (重命名 / 归档聊天 / 新建分区 / 移除分区)
  assert(src.includes('<span>重命名</span>') && src.includes('<span>归档聊天</span>') && src.includes('<span>新建分区</span>') && src.includes('<span>移除分区</span>'), 'Group menu must match GPT reference options');

  // 3. No innerHTML-vs-template infinite loop, own-DOM MutationObserver guard, TextNode-safe drag, solid drop zone, no divider line, larger header font
  assert(!src.includes('if (box.innerHTML !=='), 'Must NEVER compare template string against box.innerHTML (causes infinite re-render flicker)');
  assert(src.includes('if (!force && state.lastRenderedHtml === nextHtml) return;'), 'Must diff against state.lastRenderedHtml');
  assert(src.includes('isMutatingOwnDom') && src.includes('isOwnDomNode'), 'MutationObserver must ignore self-mutations');
  assert(src.includes('function toElement(node)'), 'Must safely handle TextNode targets during drag/drop');
  assert(src.includes('.is-dragging-conv .agy-sg-section * {\n  pointer-events: none !important;'), 'Must make expanded sections solid drop zones during drag');
  const containerCss = src.match(/#\$\{IDS\.container\}\s*\{[\s\S]*?\}/);
  assert(containerCss && !containerCss[0].includes('border-bottom'), 'Folders container must NOT render a bottom divider line');
  assert(src.includes('font-size: 13.5px;'), 'Group header font size must be enlarged to 13.5px');
  assert(src.includes('function syncDynamicHideRules()'), 'Must use dynamic CSS attribute rules to prevent React className overwrite flicker');
  assert(src.includes('[data-agy-sg-sidebar="1"] [data-cascade-id="${cid}"]'), 'Dynamic hide CSS must target data-cascade-id inside sidebar');
  assert(src.includes('requestAnimationFrame(() => {\n              if (state.draggingConvId === startedCid) box.classList.add(\'is-dragging-conv\');'), 'Must defer is-dragging-conv by 1 rAF so dragging out of a group is never cancelled');
  assert(src.includes('isLeftSidebarUngroupZone'), 'Must support dragging assigned items out anywhere in the left sidebar below folders');
  assert(src.includes('bindFoldersContainerDelegation'), 'Must use delegated drag/drop listeners on folders container');
  assert(src.includes("document.addEventListener('dragstart'"), 'Must capture dragstart globally for reliable dragging');

  // 4. Zero-flicker off-screen hide & never un-hide in clickNativeRowByConvId
  assert(src.includes('left: -9999px !important'), 'Hidden native rows must stay off-screen for zero flicker');
  const clickFn = src.match(/function clickNativeRowByConvId[\s\S]*?\n    \}/);
  assert(clickFn && !clickFn[0].includes("classList.remove('agy-sg-hidden-native')"), 'clickNativeRowByConvId must NOT remove hidden class');

  // 5. Minimal header style + auto-collapse >5 + right spinner + in-group running #1 sort
  assert(!src.includes('agy-sg-folder-ico'), 'Header must not include folder icon');
  assert(src.includes('MAX_VISIBLE_PER_GROUP = 5'), 'Must enforce auto-collapse when items exceed 5');
  assert(src.includes('显示其余 ${hiddenCount} 项'), 'Must show native-style overflow toggle');
  assert(src.includes('agy-sg-spinner'), 'Must show right-side spinner for running tasks');

  const sortMatch = src.match(/function sortGroupItems[\s\S]*?\n    \}/);
  const sortBox = {
    items: [
      { id: 'idle-new', isRunning: false, updatedMs: 9000 },
      { id: 'run-old', isRunning: true, updatedMs: 1000 },
      { id: 'idle-old', isRunning: false, updatedMs: 2000 },
      { id: 'run-new', isRunning: true, updatedMs: 5000 }
    ]
  };
  vm.runInNewContext(`${sortMatch[0]}; sortGroupItems(items);`, sortBox);
  assert.deepStrictEqual(sortBox.items.map((x) => x.id), ['run-new', 'run-old', 'idle-new', 'idle-old']);
  console.log('[PASS] Preload UI, drag-freeze, delegation, zero-flicker click, and in-group running sort verified');
}

(async () => {
  await testLiveConversationService();
  await testMainBridgeContextMenuHook();
  testPreloadBehaviors();
  console.log('[ALL SELF-CHECKS PASSED]');
})().catch((err) => {
  console.error('[SELF-CHECK FAILED]', err);
  process.exit(1);
});
