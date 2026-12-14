#!/usr/bin/env node
'use strict';

process.noAsar = true;

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

function testPostCompactionReset() {
  const src = fs.readFileSync(path.join(__dirname, 'main_bridge.js'), 'utf8');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-qb-test-'));
  const cid = '11111111-2222-3333-4444-555555555555';
  const logDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 579, type: 'PLANNER_RESPONSE', input_tokens: 2240, cache_read_tokens: 457909, output_tokens: 500 }),
      JSON.stringify({ step_index: 580, type: 'USER_INPUT' }),
      JSON.stringify({ step_index: 581, type: 'CHECKPOINT', input_tokens: 2461, cache_read_tokens: 459203, output_tokens: 6378 })
    ].join('\n'),
    'utf8'
  );

  const fnMatch = src.match(/function parseTranscript[\s\S]*?(?=\n\s*function extractMetaFromGeneratorList)/);
  assert(fnMatch, 'Missing parseTranscript');
  const box = {
    fs,
    path,
    BRAIN_DIR: path.join(tmpHome, '.gemini', 'antigravity', 'brain'),
    transcriptCache: new Map(),
    out: null
  };
  try {
    vm.runInNewContext(`${fnMatch[0]}; out = parseTranscript('${cid}');`, box);
    assert.strictEqual(box.out.compactedAfterLastPlanner, true);
    assert.strictEqual(box.out.lastCheckpointStep, 581);
    assert.strictEqual(box.out.lastCheckpointOutTokens, 6378);
    assert.strictEqual(box.out.contextTokens, 0);
    assert(!src.includes('Math.max(parsed.contextTokens'), 'Must NOT use Math.max(parsed.contextTokens, ...) which locks pre-compaction highs');
    console.log('[PASS] Post-compaction CHECKPOINT reset & pre-compaction unlock verified');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

function testNativeRingParser() {
  const src = fs.readFileSync(path.join(__dirname, 'preload_bar.js'), 'utf8');
  const fnMatch = src.match(/function readNativeContextRingPct[\s\S]*?(?=\n\s*function bindNativeRingObserver)/);
  assert(fnMatch, 'Missing readNativeContextRingPct');
  const box = { res1: null, res2: null, res3: null };
  const mockDashOffsetBtn = {
    isConnected: true,
    getAttribute: () => null,
    querySelectorAll: () => [
      { getAttribute: (k) => (k === 'r' ? '10' : null), style: {} },
      {
        getAttribute: (k) => {
          if (k === 'r') return '10';
          if (k === 'stroke-dasharray') return '62.8318';
          if (k === 'stroke-dashoffset') return '56.5486'; // ~10%
          return null;
        },
        style: {}
      }
    ]
  };
  const mockDashPairBtn = {
    isConnected: true,
    getAttribute: () => null,
    querySelectorAll: () => [
      {
        getAttribute: (k) => {
          if (k === 'r') return '10';
          if (k === 'stroke-dasharray') return '20.73 62.83'; // ~33%
          return null;
        },
        style: {}
      }
    ]
  };
  const mockAriaBtn = {
    isConnected: true,
    getAttribute: (k) => (k === 'aria-label' ? 'Context window: 12% used' : null),
    querySelectorAll: () => []
  };

  vm.runInNewContext(`${fnMatch[0]};`, box);
  assert(Math.abs(box.readNativeContextRingPct(mockDashOffsetBtn) - 10) < 0.5);
  assert(Math.abs(box.readNativeContextRingPct(mockDashPairBtn) - 33) < 0.5);
  assert.strictEqual(box.readNativeContextRingPct(mockAriaBtn), 12);
  assert(src.includes('bindNativeRingObserver('), 'Must observe native context ring for instant compaction updates');
  console.log('[PASS] Native context ring SVG & ARIA parser verified');
}

async function testLiveGetState() {
  const src = fs.readFileSync(path.join(__dirname, 'main_bridge.js'), 'utf8');
  const handlers = new Map();
  const mockElectron = { ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) } };
  const sandbox = {
    require: (n) => (n === 'electron' ? mockElectron : require(n)),
    globalThis: {},
    console,
    process,
    Buffer,
    Date,
    Math,
    Set,
    Map,
    JSON,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Promise
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox);

  const brainDir = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  let sampleCid = '';
  if (fs.existsSync(brainDir)) {
    const dirs = fs.readdirSync(brainDir)
      .filter((d) => uuidRe.test(d) && fs.existsSync(path.join(brainDir, d, '.system_generated', 'logs', 'transcript.jsonl')))
      .map((d) => ({ d, m: fs.statSync(path.join(brainDir, d, '.system_generated', 'logs', 'transcript.jsonl')).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    if (dirs.length > 0) sampleCid = dirs[0].d;
  }

  const r1 = await handlers.get('agy-quota-bar:get-state')({}, sampleCid, { forceQuota: true, forceContext: true });
  assert(r1 && r1.ok, 'Expected ok response from live get-state');
  if (sampleCid) {
    assert(r1.conv && r1.conv.contextMaxTokens > 0, 'Expected live maxContextTokens > 0');
  }
  const r2 = await handlers.get('agy-quota-bar:get-state')({}, sampleCid, { forceQuota: false, forceContext: true });
  assert(r2 && r2.ok, 'Expected ok response from incremental get-state');
  console.log(`[PASS] Live quota-bar get-state & incremental offset refresh verified (${r2.conv ? `${r2.conv.contextPct}% of ${r2.conv.contextMaxTokens}` : 'no conv'})`);
}

function testUsagePriorityOverUnderestimatedCwm() {
  const src = fs.readFileSync(path.join(__dirname, 'main_bridge.js'), 'utf8');
  const fnMatch = src.match(/function extractMetaFromGeneratorList[\s\S]*?(?=\n\s*ipcMain\.handle)/);
  assert(fnMatch, 'Missing extractMetaFromGeneratorList');
  const box = { out: null };
  const sampleList = [{
    chatModel: {
      modelDisplayName: 'Gemini 4 Neon',
      usage: { inputTokens: '4354', cacheReadTokens: '415168', outputTokens: '708' },
      chatStartMetadata: {
        contextWindowMetadata: {
          estimatedTokensUsed: 335341,
          maxContextTokens: 512000,
          tokenBreakdown: { totalTokens: 335341, groups: [] }
        }
      }
    }
  }];
  vm.runInNewContext(`${fnMatch[0]}; out = extractMetaFromGeneratorList(${JSON.stringify(sampleList)}, new Map(), null);`, box);
  assert.strictEqual(box.out.usageTokens, 420230);
  assert.strictEqual(Math.round((box.out.usageTokens / box.out.maxContextTokens) * 100), 82);
  console.log('[PASS] Real usageTokens (420.2K / 512K = 82%) prioritized over underestimated local estimate (335.3K)');
}

(async () => {
  testPostCompactionReset();
  testUsagePriorityOverUnderestimatedCwm();
  testNativeRingParser();
  await testLiveGetState();
  console.log('[ALL QUOTA-BAR SELF-CHECKS PASSED]');
})().catch((err) => {
  console.error('[QUOTA-BAR SELF-CHECK FAILED]', err);
  process.exit(1);
});
