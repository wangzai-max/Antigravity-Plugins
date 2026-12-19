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

  const handlers = new Map();
  const listeners = new Map();
  const mockElectron = {
    ipcMain: {
      handle(ch, fn) { handlers.set(ch, fn); },
      on(ch, fn) { listeners.set(ch, fn); }
    }
  };
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sg-test-'));
  const fakeRequire = (name) => {
    if (name === 'electron') return mockElectron;
    if (name === 'os') return { homedir: () => tmpHome };
    return require(name);
  };
  const sandbox = { require: fakeRequire, globalThis: {}, console, process, Buffer, Date, Math, Set, Map, JSON, Object, Array, Number, String, Boolean, Promise };
  sandbox.globalThis = sandbox;

  try {
    vm.runInNewContext(mainSrc, sandbox);
    await handlers.get('agy-sidebar-groups:save')({}, {
      groups: [{ id: 'grp_hw', name: '硬件学习', collapsed: false }],
      assignments: {},
      titles: {}
    });

    let capturedMenuItems = null;
    mockElectron.ipcMain.handle('window:show-context-menu', async (_ev, items) => {
      capturedMenuItems = items;
      return '__agy_sg_move__:grp_hw';
    });

    const sentEvents = [];
    const mockEvent = { sender: { id: 42, send: (ch, data) => sentEvents.push({ ch, data }) } };
    const testCid = 'f8b92c95-f4f0-4d53-9c21-69c712be3ced';
    listeners.get('agy-sidebar-groups:right-clicked')(mockEvent, { convId: testCid, title: '水声学原理期末冲刺复习' });

    const ret = await handlers.get('window:show-context-menu')(mockEvent, [
      { id: 'rename', label: '重命名' },
      { id: 'pin', label: '置顶' },
      { type: 'separator' },
      { id: 'archive', label: '归档' },
      { id: 'delete', label: '永久删除' }
    ]);

    assert.strictEqual(ret, null);
    const moveMenu = capturedMenuItems.find((it) => it && it.id === '__agy_sg_submenu__');
    assert(moveMenu && moveMenu.label === '移至分区' && moveMenu.type === 'submenu');
    const saved = await handlers.get('agy-sidebar-groups:load')();
    assert.strictEqual(saved.assignments[testCid], 'grp_hw');
    assert(sentEvents.some((e) => e.ch === 'agy-sidebar-groups:store-updated'));
    console.log('[PASS] Native Electron window:show-context-menu interception & 移至分区 submenu E2E verified');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

function testPointerDragEngineHitTests() {
  const src = fs.readFileSync(path.join(__dirname, 'preload_groups.js'), 'utf8');
  const hitFnMatch = src.match(/function pointInRect[\s\S]*?function hitTestPointerDrop[\s\S]*?\n    \}/);
  assert(hitFnMatch, 'Missing hitTestPointerDrop');

  const secEmpty = {
    getAttribute: (k) => (k === 'data-group-id' ? 'grp_empty' : ''),
    getBoundingClientRect: () => ({ left: 8, top: 60, right: 248, bottom: 110, width: 240, height: 50 })
  };
  const secExpanded = {
    getAttribute: (k) => (k === 'data-group-id' ? 'grp_expanded' : ''),
    getBoundingClientRect: () => ({ left: 8, top: 118, right: 248, bottom: 280, width: 240, height: 162 })
  };
  const mockNativeList = { isConnected: true };
  const mockBox = {
    isConnected: true,
    parentElement: null,
    nextElementSibling: mockNativeList,
    getBoundingClientRect: () => ({ left: 0, top: 54, right: 256, bottom: 286, width: 256, height: 232 }),
    querySelectorAll: () => [secEmpty, secExpanded]
  };
  const mockSidebar = {
    isConnected: true,
    getBoundingClientRect: () => ({ left: 0, top: 54, right: 256, bottom: 720, width: 256, height: 666 })
  };
  mockBox.parentElement = mockSidebar;

  const sandbox = {
    IDS: { container: 'agy-sg-folders' },
    state: { cachedSidebar: mockSidebar },
    window: { innerHeight: 800 },
    document: { getElementById: (id) => (id === 'agy-sg-folders' ? mockBox : null) },
    isVisibleEl: () => true,
    findSidebarScrollContainer: () => mockSidebar,
    results: {}
  };

  const code = `
    ${hitFnMatch[0]}
    const cid = 'f8b92c95-f4f0-4d53-9c21-69c712be3ced';
    // 1. Drag unassigned conv into empty group
    results.intoEmpty = hitTestPointerDrop(120, 85, 'conv', cid, '', {});
    // 2. Drag unassigned conv into expanded group with items
    results.intoExpanded = hitTestPointerDrop(120, 210, 'conv', cid, '', {});
    // 3. Drag assigned conv from expanded group to empty group (cross-group move)
    results.crossGroup = hitTestPointerDrop(120, 85, 'conv', cid, '', { [cid]: 'grp_expanded' });
    // 4. Drag assigned conv down into Idle sidebar area (drag-out ungroup)
    results.dragOut = hitTestPointerDrop(120, 420, 'conv', cid, '', { [cid]: 'grp_expanded' });
    // 5. Drag unassigned conv over Idle sidebar (must NOT trigger ungroup)
    results.unassignedOverIdle = hitTestPointerDrop(120, 420, 'conv', cid, '', {});
    // 6. Drag group header onto another group (reorder)
    results.reorder = hitTestPointerDrop(120, 85, 'group', '', 'grp_expanded', {});
    // 7. Drag assigned conv over 8px gap between two sections (must NOT falsely trigger ungroup)
    results.betweenSectionsGap = hitTestPointerDrop(120, 114, 'conv', cid, '', { [cid]: 'grp_expanded' });
  `;
  vm.runInNewContext(code, sandbox);

  assert.strictEqual(sandbox.results.intoEmpty.targetKind, 'group');
  assert.strictEqual(sandbox.results.intoEmpty.targetGroupId, 'grp_empty');
  assert.strictEqual(sandbox.results.intoExpanded.targetKind, 'group');
  assert.strictEqual(sandbox.results.intoExpanded.targetGroupId, 'grp_expanded');
  assert.strictEqual(sandbox.results.crossGroup.targetKind, 'group');
  assert.strictEqual(sandbox.results.crossGroup.targetGroupId, 'grp_empty');
  assert.strictEqual(sandbox.results.dragOut.targetKind, 'ungroup');
  assert.strictEqual(sandbox.results.dragOut.targetEl, mockNativeList);
  assert.strictEqual(sandbox.results.unassignedOverIdle.targetKind, '');
  assert.strictEqual(sandbox.results.reorder.targetKind, 'reorder');
  assert.strictEqual(sandbox.results.reorder.targetGroupId, 'grp_empty');
  assert.strictEqual(sandbox.results.betweenSectionsGap.targetKind, '');
  console.log('[PASS] Pointer drag hit-testing verified (into-empty, into-expanded, cross-group, drag-out ungroup, gap-safe, reorder)');
}

function testPreloadBehaviors() {
  const src = fs.readFileSync(path.join(__dirname, 'preload_groups.js'), 'utf8');

  assert(!src.includes('if (box.innerHTML !=='), 'Must NEVER compare template string against box.innerHTML');
  assert(src.includes('if (!force && state.lastRenderedHtml === nextHtml) return;'), 'Must diff against state.lastRenderedHtml');
  assert(src.includes('isMutatingOwnDom') && src.includes('isOwnDomNode'), 'MutationObserver must ignore self-mutations');
  assert(src.includes('function syncDynamicHideRules('), 'Must use dynamic CSS attribute rules for zero flicker');
  assert(src.includes('[data-agy-sg-sidebar="1"] [data-cascade-id="${cid}" i]'), 'Must target data-cascade-id case-insensitively');
  assert(src.includes('[data-agy-sg-sidebar="1"] [data-sidebar-row-id="${cid}" i]') && src.includes('height: 0 !important;') && src.includes('padding: 0 !important;'), 'Must collapse TanStack Virtual row slot to exact 0px height/padding so ResizeObserver eliminates blank space');
  assert(!src.includes('findNativeRowSlot'), 'Must NOT climb arbitrary ancestor divs');
  assert(!src.includes('draggable="true"'), 'Must NOT use flaky HTML5 draggable attributes (uses pure Pointer drag engine)');
  assert(src.includes("document.addEventListener('pointerdown'") && src.includes("document.addEventListener('pointermove'") && src.includes("window.addEventListener('pointerup'"), 'Must use full Pointer drag lifecycle');
  assert(src.includes("item.textContent = '新建分区';"), 'Customize menu item must be plain text 新建分区');
  assert(src.includes('font-size: 13.5px;'), 'Group header font size must be 13.5px');
  const containerCss = src.match(/#\$\{IDS\.container\}\s*\{[\s\S]*?\}/);
  assert(containerCss && !containerCss[0].includes('border-bottom'), 'Folders container must NOT render a bottom divider line');
  assert(containerCss && containerCss[0].includes('max-height: none;') && containerCss[0].includes('overflow: visible;'), 'Folders container must have no height cap / independent scrollbar');
  assert(src.includes('sidebarScroll.insertBefore(box, sidebarScroll.firstChild)'), 'Folders container must mount inside sidebarScroll for unified scrolling');
  assert(src.includes('data-conv-archive=') && src.includes('data-conv-more='), 'Grouped conversation rows must include hover archive and vertical-more buttons');
  assert(src.includes('.agy-sg-item:hover .agy-sg-item-actions'), 'Hover action buttons must toggle via pure CSS :hover');
  assert(src.includes('translate3d(') && src.includes('grabOffsetX') && src.includes('grabOffsetY'), 'Ghost drag must use grab-point anchoring + GPU translate3d');
  assert(src.includes('agy-sg-gemini-grad') && src.includes('agySgGeminiDash') && src.includes('width: 16px;'), 'Sidebar running spinner must use 16px Gemini gradient breathing ring');
  assert(!src.includes('drop-shadow('), 'Spinner must NOT use CSS drop-shadow filter which blurs rotated small SVGs');
  assert(src.includes('function syncNativeSpinners(') && src.includes('agy-sg-native-gemini-wrap'), 'Must non-destructively replace native sidebar spinners across all sidebar conversations');
  assert(src.includes('agy-sg-unread-dot') && src.includes('agy-sg-waiting-dot') && src.includes('agy-sg-pin-ico'), 'Must render native-equivalent unread blue dot, waiting dot, and pinned icon');
  assert(src.includes('function harvestNativeRowState('), 'Must harvest native hidden row states (unread/waiting/pinned/running)');

  const ghostFnMatch = src.match(/function computeGhostPosition[\s\S]*?\n    \}/);
  assert(ghostFnMatch, 'Missing computeGhostPosition');
  const gBox = { out: null };
  vm.runInNewContext(`${ghostFnMatch[0]}; out = computeGhostPosition(145, 220, 85, 14, 240, 32, 1280, 800);`, gBox);
  assert.strictEqual(gBox.out.gx, 60);
  assert.strictEqual(gBox.out.gy, 206);

  const sortMatch = src.match(/function sortGroupItems[\s\S]*?\n    \}/);
  const sortBox = {
    items: [
      { id: 'idle-new', isRunning: false, isWaiting: false, isPinned: false, updatedMs: 9000 },
      { id: 'pin-old', isRunning: false, isWaiting: false, isPinned: true, updatedMs: 1500 },
      { id: 'wait-mid', isRunning: false, isWaiting: true, isPinned: false, updatedMs: 3000 },
      { id: 'run-new', isRunning: true, isWaiting: false, isPinned: false, updatedMs: 5000 }
    ]
  };
  vm.runInNewContext(`${sortMatch[0]}; sortGroupItems(items);`, sortBox);
  assert.deepStrictEqual(sortBox.items.map((x) => x.id), ['run-new', 'wait-mid', 'pin-old', 'idle-new']);
  console.log('[PASS] Preload zero-flicker CSS, anti-loop diffing, UI rules, and full native state sort verified');
}

(async () => {
  await testLiveConversationService();
  await testMainBridgeContextMenuHook();
  testPointerDragEngineHitTests();
  testPreloadBehaviors();
  console.log('[ALL SELF-CHECKS PASSED]');
})().catch((err) => {
  console.error('[SELF-CHECK FAILED]', err);
  process.exit(1);
});
