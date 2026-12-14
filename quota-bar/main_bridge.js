// ===== AGY_QUOTA_BAR_BEGIN =====
(function () {
  try {
    const electron = require('electron');
    const ipcMain = electron && electron.ipcMain;
    if (!ipcMain || globalThis.__AGY_QUOTA_BAR_MAIN__) return;
    globalThis.__AGY_QUOTA_BAR_MAIN__ = true;

    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const http = require('http');
    const https = require('https');

    const DAEMON_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
    const BRAIN_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    let cachedHub = { info: null, checkedAt: 0 };
    let quotaCache = { data: null, fetchedAt: 0 };
    let modelMapCache = { map: new Map(), fetchedAt: 0 };
    const metaCache = new Map();

    function readJsonSafe(fp) {
      try {
        if (!fs.existsSync(fp)) return null;
        return JSON.parse(fs.readFileSync(fp, 'utf8'));
      } catch {
        return null;
      }
    }

    function isPidAlive(pid) {
      const n = Number(pid);
      if (!Number.isInteger(n) || n <= 0) return false;
      try {
        process.kill(n, 0);
        return true;
      } catch (err) {
        return Boolean(err && err.code === 'EPERM');
      }
    }

    function httpJsonRequest({ host = '127.0.0.1', port, path: reqPath, method = 'POST', headers = {}, body = null, useHttps = false, timeoutMs = 2500 }) {
      return new Promise((resolve) => {
        const mod = useHttps ? https : http;
        const opts = {
          hostname: host,
          port: Number(port),
          path: reqPath,
          method,
          headers: { Accept: 'application/json', ...headers },
          timeout: timeoutMs,
          ...(useHttps ? { rejectUnauthorized: false } : {})
        };
        const req = mod.request(opts, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8').trim();
            if (res.statusCode < 200 || res.statusCode >= 300) {
              resolve({ ok: false, status: res.statusCode });
              return;
            }
            try {
              resolve({ ok: true, data: raw ? JSON.parse(raw) : {} });
            } catch {
              resolve({ ok: false, status: res.statusCode });
            }
          });
        });
        req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: 0 }); });
        req.on('error', () => resolve({ ok: false, status: 0 }));
        if (body !== null) req.write(typeof body === 'string' ? body : JSON.stringify(body));
        req.end();
      });
    }

    function discoverLiveHubDaemon() {
      const now = Date.now();
      if (cachedHub.info && now - cachedHub.checkedAt < 10000 && isPidAlive(cachedHub.info.pid)) {
        return cachedHub.info;
      }
      try {
        if (!fs.existsSync(DAEMON_DIR)) return null;
        const files = fs.readdirSync(DAEMON_DIR)
          .filter((n) => n.startsWith('hub_') && n.endsWith('.json'))
          .map((n) => {
            const fp = path.join(DAEMON_DIR, n);
            try { return { fp, mtimeMs: fs.statSync(fp).mtimeMs }; } catch { return null; }
          })
          .filter(Boolean)
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const f of files) {
          const info = readJsonSafe(f.fp);
          if (info && info.csrfToken && (info.httpPort || info.httpsPort) && isPidAlive(info.pid)) {
            cachedHub = { info, checkedAt: now };
            return info;
          }
        }
      } catch {}
      return null;
    }

    async function callLs(method, bodyObj) {
      const hub = discoverLiveHubDaemon();
      if (!hub) return null;
      const headers = {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': hub.csrfToken
      };
      const reqPath = `/exa.language_server_pb.LanguageServerService/${method}`;
      if (hub.httpPort) {
        const res = await httpJsonRequest({ port: hub.httpPort, path: reqPath, headers, body: bodyObj || {}, useHttps: false });
        if (res.ok) return res.data;
      }
      if (hub.httpsPort) {
        const res = await httpJsonRequest({ port: hub.httpsPort, path: reqPath, headers, body: bodyObj || {}, useHttps: true });
        if (res.ok) return res.data;
      }
      return null;
    }

    async function getModelLabelMap(forceRefresh) {
      const now = Date.now();
      if (!forceRefresh && modelMapCache.map.size > 0 && now - modelMapCache.fetchedAt < 300000) {
        return modelMapCache.map;
      }
      try {
        const mcRes = await callLs('GetCascadeModelConfigData', {});
        const configs = mcRes && Array.isArray(mcRes.clientModelConfigs) ? mcRes.clientModelConfigs : [];
        if (configs.length > 0) {
          const nextMap = new Map();
          for (const cfg of configs) {
            if (!cfg || !cfg.label) continue;
            const label = String(cfg.label).trim();
            const mId = cfg.modelOrAlias && (cfg.modelOrAlias.model || cfg.modelOrAlias.alias);
            if (mId) nextMap.set(String(mId).trim(), label);
            const slug = label.toLowerCase().replace(/\s*\([^)]*\)\s*/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
            if (slug && !nextMap.has(slug)) nextMap.set(slug, label);
          }
          modelMapCache = { map: nextMap, fetchedAt: now };
        }
      } catch {}
      return modelMapCache.map;
    }

    function parseTranscript(convId) {
      const out = {
        steps: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        contextTokens: 0,
        cacheHitPct: null
      };
      try {
        const tp = path.join(BRAIN_DIR, convId, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(tp)) return out;
        const lines = fs.readFileSync(tp, 'utf8').split('\n');
        for (const ln of lines) {
          const s = ln.trim();
          if (!s) continue;
          try {
            const obj = JSON.parse(s);
            if (typeof obj.step_index === 'number' && obj.step_index + 1 > out.steps) {
              out.steps = obj.step_index + 1;
            }
            if (obj.type === 'PLANNER_RESPONSE') {
              const i = Number(obj.input_tokens) || 0;
              const c = Number(obj.cache_read_tokens) || 0;
              const o = Number(obj.output_tokens) || 0;
              out.inputTokens += i;
              out.cacheReadTokens += c;
              out.outputTokens += o;
              if (i + c > 0) out.contextTokens = i + c;
            }
          } catch {}
        }
        out.totalTokens = out.inputTokens + out.cacheReadTokens + out.outputTokens;
        const denom = out.inputTokens + out.cacheReadTokens;
        out.cacheHitPct = denom > 0 ? Math.min(100, Math.round((out.cacheReadTokens / denom) * 1000) / 10) : null;
      } catch {}
      return out;
    }

    ipcMain.handle('agy-quota-bar:get-state', async (_event, rawConvId, forceRefresh) => {
      const now = Date.now();
      const convId = (rawConvId && UUID_RE.test(String(rawConvId).trim())) ? String(rawConvId).trim().toLowerCase() : '';

      if (forceRefresh || now - quotaCache.fetchedAt > 15000 || !quotaCache.data) {
        const qRes = await callLs('RetrieveUserQuotaSummary', {
          metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' }
        });
        const rawGroups = qRes && qRes.response && Array.isArray(qRes.response.groups) ? qRes.response.groups : [];
        if (rawGroups.length > 0) {
          const groups = rawGroups.map((g) => ({
            label: g.displayName || 'Quota',
            buckets: (g.buckets || []).map((b) => {
              const rem = typeof b.remainingFraction === 'number' ? Math.max(0, Math.min(1, b.remainingFraction)) : 0;
              const resetMs = b.resetTime ? Date.parse(b.resetTime) || 0 : 0;
              return {
                windowKind: b.window || 'other',
                remainingPct: Math.round(rem * 1000) / 10,
                resetMs
              };
            })
          }));
          quotaCache = { data: { groups }, fetchedAt: now };
        }
      }

      let conv = null;
      if (convId) {
        const parsed = parseTranscript(convId);
        const cached = metaCache.get(convId);
        let gm = (!forceRefresh && cached && now - cached.ts < 3500 && cached.steps === parsed.steps) ? cached.data : null;
        if (!gm) {
          const [gmRes, modelMap] = await Promise.all([
            callLs('GetCascadeTrajectoryGeneratorMetadata', {
              cascadeId: convId,
              generatorMetadataOffset: 0,
              includeMessages: false
            }),
            getModelLabelMap(Boolean(forceRefresh))
          ]);
          const list = gmRes && Array.isArray(gmRes.generatorMetadata) ? gmRes.generatorMetadata : [];
          let maxContextTokens = 0;
          let estimatedTokensUsed = 0;
          let modelLabel = '';
          for (let i = list.length - 1; i >= 0; i--) {
            const item = list[i];
            const cm = item && item.chatModel;
            if (!cm) continue;
            if (!modelLabel) {
              const mEnum = (item.plannerConfig && item.plannerConfig.requestedModel && (item.plannerConfig.requestedModel.model || item.plannerConfig.requestedModel.alias)) || cm.model || '';
              const rawLbl = cm.modelDisplayName || (item.plannerConfig && item.plannerConfig.modelName) || cm.responseModel || '';
              modelLabel = (mEnum && modelMap.get(String(mEnum))) || (rawLbl && modelMap.get(String(rawLbl).toLowerCase())) || rawLbl || mEnum || '';
            }
            const cwm = cm.chatStartMetadata && cm.chatStartMetadata.contextWindowMetadata;
            if (cwm) {
              if (!maxContextTokens && Number(cwm.maxContextTokens) > 0) maxContextTokens = Number(cwm.maxContextTokens);
              if (!estimatedTokensUsed && Number(cwm.estimatedTokensUsed) > 0) estimatedTokensUsed = Number(cwm.estimatedTokensUsed);
            }
            if (maxContextTokens > 0 && modelLabel) break;
          }
          gm = { maxContextTokens, estimatedTokensUsed, modelLabel };
          metaCache.set(convId, { ts: now, steps: parsed.steps, data: gm });
        }

        const ctxTok = Math.max(parsed.contextTokens, gm.estimatedTokensUsed || 0);
        const ctxMax = gm.maxContextTokens || 0;
        const zeroPct = (parsed.steps === 0 && ctxTok === 0) ? 0 : null;
        conv = {
          id: convId,
          modelLabel: gm.modelLabel || '',
          contextTokens: ctxTok,
          contextMaxTokens: ctxMax,
          contextPct: ctxMax > 0 ? Math.min(100, Math.round((ctxTok / ctxMax) * 1000) / 10) : zeroPct,
          totalTokens: parsed.totalTokens,
          cacheHitPct: parsed.cacheHitPct
        };
      }

      return { ok: true, ts: now, conv, quota: quotaCache.data };
    });
  } catch (err) {
    try { console.error('[AGY-Quota-Bar] main bridge error:', err); } catch {}
  }
})();
// ===== AGY_QUOTA_BAR_END =====
