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

function testPreloadClickDispatchAndFiltering() {
  const src = fs.readFileSync(path.join(__dirname, 'preload_groups.js'), 'utf8');
  assert(src.includes('findClickableTargetInsideRow'), 'Missing findClickableTargetInsideRow');
  assert(src.includes('dispatchRealClick'), 'Missing dispatchRealClick');
  assert(src.includes('tryExpandShowMoreInSidebar'), 'Missing tryExpandShowMoreInSidebar');
  assert(!src.includes('display: none !important;\n}\n.agy-sg-ungroup-hover'), 'Hidden native rows must not use display:none');

  // Extract helper functions into a sandboxed VM and verify click targeting & event sequence
  const fnMatch = src.match(/function getReactProps[\s\S]*?function dispatchRealClick[\s\S]*?\n    \}/);
  assert(fnMatch, 'Could not extract click helper functions');

  const eventsFired = [];
  let reactClicked = false;
  let iconClicked = false;

  const iconBtn = {
    tagName: 'BUTTON',
    closest: () => null,
    getBoundingClientRect: () => ({ width: 24, height: 24 }),
    __reactProps$abc: { onClick: () => { iconClicked = true; } },
    dispatchEvent: () => { iconClicked = true; }
  };
  const mainBtn = {
    tagName: 'DIV',
    closest: () => null,
    getBoundingClientRect: () => ({ width: 220, height: 32 }),
    __reactProps$abc: { onClick: () => { reactClicked = true; } },
    dispatchEvent: (ev) => {
      eventsFired.push(ev.type);
      if (ev.type === 'click') reactClicked = true;
    }
  };
  const row = {
    tagName: 'LI',
    closest: () => null,
    getBoundingClientRect: () => ({ width: 240, height: 32 }),
    querySelectorAll: () => [iconBtn, mainBtn],
    querySelector: () => null,
    dispatchEvent: () => {}
  };

  class MockEvent { constructor(type, opts) { this.type = type; this.opts = opts; } }
  const sandbox = {
    window: {},
    MouseEvent: MockEvent,
    PointerEvent: MockEvent,
    row,
    result: null
  };
  vm.runInNewContext(`${fnMatch[0]}\nconst target = findClickableTargetInsideRow(row);\nresult = dispatchRealClick(target);`, sandbox);

  assert.strictEqual(sandbox.result, true, 'dispatchRealClick should return true');
  assert.strictEqual(iconClicked, false, 'Must NOT click small right-side icon button');
  assert.strictEqual(reactClicked, true, 'Must trigger main conversation React click handler');
  assert.deepStrictEqual(eventsFired, ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'], 'Must dispatch full pointer+mouse click sequence');
  console.log('[PASS] Click targeting skips small action icons and dispatches full pointer+mouse sequence to React row');
}

(async () => {
  await testLiveConversationService();
  testPreloadClickDispatchAndFiltering();
  console.log('[ALL SELF-CHECKS PASSED]');
})().catch((err) => {
  console.error('[SELF-CHECK FAILED]', err);
  process.exit(1);
});
