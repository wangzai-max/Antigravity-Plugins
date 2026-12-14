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
    const transcriptCache = new Map();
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
      const empty = {
        sig: '',
        steps: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        contextTokens: 0,
        cacheHitPct: null,
        lastPlannerStep: -1,
        lastCheckpointStep: -1,
        lastCheckpointOutTokens: 0,
        compactedAfterLastPlanner: false
      };
      try {
        const tp = path.join(BRAIN_DIR, convId, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(tp)) return empty;
        const st = fs.statSync(tp);
        const sig = `${st.size}:${Math.floor(st.mtimeMs)}`;
        const prev = transcriptCache.get(convId);
        if (prev && prev.sig === sig) return prev;

        const out = { ...empty, sig };
        const lines = fs.readFileSync(tp, 'utf8').split('\n');
        for (const ln of lines) {
          const s = ln.trim();
          if (!s) continue;
          try {
            const obj = JSON.parse(s);
            const idx = typeof obj.step_index === 'number' ? obj.step_index : -1;
            if (idx + 1 > out.steps) out.steps = idx + 1;

            if (obj.type === 'CHECKPOINT') {
              if (idx >= out.lastCheckpointStep) {
                out.lastCheckpointStep = idx;
                out.lastCheckpointOutTokens = Number(obj.output_tokens) || 0;
              }
              // Prior context was compacted away; reset post-compaction planner context
              out.contextTokens = 0;
            } else if (obj.type === 'PLANNER_RESPONSE') {
              const i = Number(obj.input_tokens) || 0;
              const c = Number(obj.cache_read_tokens) || 0;
              const o = Number(obj.output_tokens) || 0;
              out.inputTokens += i;
              out.cacheReadTokens += c;
              out.outputTokens += o;
              if (idx >= out.lastPlannerStep) out.lastPlannerStep = idx;
              if (i + c + o > 0) out.contextTokens = i + c + o;
            }
          } catch {}
        }
        out.compactedAfterLastPlanner = out.lastCheckpointStep > out.lastPlannerStep;
        out.totalTokens = out.inputTokens + out.cacheReadTokens + out.outputTokens;
        const denom = out.inputTokens + out.cacheReadTokens;
        out.cacheHitPct = denom > 0 ? Math.min(100, Math.round((out.cacheReadTokens / denom) * 1000) / 10) : null;
        transcriptCache.set(convId, out);
        return out;
      } catch {
        return empty;
      }
    }

    function extractMetaFromGeneratorList(list, modelMap, prevData) {
      let maxContextTokens = (prevData && prevData.maxContextTokens) || 0;
      let estimatedTokensUsed = 0;
      let usageTokens = 0;
      let systemBaseTokens = (prevData && prevData.systemBaseTokens) || 0;
      let modelLabel = '';
      let lastBreakdownStep = (prevData && prevData.lastBreakdownStep) || -1;

      for (let i = list.length - 1; i >= 0; i--) {
        const item = list[i];
        const cm = item && item.chatModel;
        if (!cm) continue;
        if (!modelLabel) {
          const mEnum = (item.plannerConfig && item.plannerConfig.requestedModel && (item.plannerConfig.requestedModel.model || item.plannerConfig.requestedModel.alias)) || cm.model || '';
          const rawLbl = cm.modelDisplayName || (item.plannerConfig && item.plannerConfig.modelName) || cm.responseModel || '';
          modelLabel = (mEnum && modelMap.get(String(mEnum))) || (rawLbl && modelMap.get(String(rawLbl).toLowerCase())) || rawLbl || mEnum || '';
        }
        if (!usageTokens && cm.usage && typeof cm.usage === 'object') {
          const uIn = Number(cm.usage.inputTokens) || 0;
          const uCache = Number(cm.usage.cacheReadTokens) || 0;
          const uOut = Number(cm.usage.outputTokens) || 0;
          if (uIn + uCache + uOut > 0) usageTokens = uIn + uCache + uOut;
        }
        const cwm = cm.chatStartMetadata && cm.chatStartMetadata.contextWindowMetadata;
        if (cwm) {
          if (Number(cwm.maxContextTokens) > 0) maxContextTokens = Number(cwm.maxContextTokens);
          const tb = cwm.tokenBreakdown;
          const tbTotal = tb && Number(tb.totalTokens) > 0 ? Number(tb.totalTokens) : 0;
          if (!estimatedTokensUsed) {
            estimatedTokensUsed = tbTotal || (Number(cwm.estimatedTokensUsed) > 0 ? Number(cwm.estimatedTokensUsed) : 0);
          }
          if (tb && Array.isArray(tb.groups)) {
            let sysSum = 0;
            for (const g of tb.groups) {
              if (g && g.source === 'TOKEN_SOURCE_SYSTEM') {
                sysSum += Number(g.numTokens) || 0;
              } else if (g && g.type === 'TOKEN_TYPE_CHAT_MESSAGES' && Array.isArray(g.children) && g.children.length > 0) {
                const lastChild = g.children[g.children.length - 1];
                const m = lastChild && typeof lastChild.name === 'string' && lastChild.name.match(/^(\d+):/);
                if (m) lastBreakdownStep = Math.max(lastBreakdownStep, Number(m[1]));
              }
            }
            if (sysSum > 0) systemBaseTokens = sysSum;
          }
        }
        if ((usageTokens > 0 || estimatedTokensUsed > 0) && maxContextTokens > 0 && modelLabel) break;
      }

      return {
        maxContextTokens,
        estimatedTokensUsed: estimatedTokensUsed || (prevData && prevData.estimatedTokensUsed) || 0,
        usageTokens: usageTokens || (prevData && prevData.usageTokens) || 0,
        systemBaseTokens,
        modelLabel: modelLabel || (prevData && prevData.modelLabel) || '',
        lastBreakdownStep
      };
    }

    ipcMain.handle('agy-quota-bar:get-state', async (_event, rawConvId, rawOpts) => {
      const now = Date.now();
      const convId = (rawConvId && UUID_RE.test(String(rawConvId).trim())) ? String(rawConvId).trim().toLowerCase() : '';
      const forceQuota = typeof rawOpts === 'object' && rawOpts !== null ? Boolean(rawOpts.forceQuota) : Boolean(rawOpts);
      const forceContext = typeof rawOpts === 'object' && rawOpts !== null ? Boolean(rawOpts.forceContext) : Boolean(rawOpts);

      if (forceQuota || now - quotaCache.fetchedAt > 15000 || !quotaCache.data) {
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
        const transcriptChanged = !cached || cached.sig !== parsed.sig || cached.steps !== parsed.steps;
        let gm = (!forceContext && !transcriptChanged && cached && now - cached.ts < 800) ? cached.data : null;

        if (!gm) {
          const prevLen = (cached && Number(cached.gmLen)) || 0;
          const reqOffset = (!forceContext && prevLen >= 4) ? Math.max(0, prevLen - 2) : 0;
          const [gmRes, modelMap] = await Promise.all([
            callLs('GetCascadeTrajectoryGeneratorMetadata', {
              cascadeId: convId,
              generatorMetadataOffset: reqOffset,
              includeMessages: false
            }),
            getModelLabelMap(forceQuota)
          ]);
          let list = gmRes && Array.isArray(gmRes.generatorMetadata) ? gmRes.generatorMetadata : [];
          let nextLen = reqOffset + list.length;
          if (reqOffset > 0 && list.length === 0) {
            const fullRes = await callLs('GetCascadeTrajectoryGeneratorMetadata', {
              cascadeId: convId,
              generatorMetadataOffset: 0,
              includeMessages: false
            });
            list = fullRes && Array.isArray(fullRes.generatorMetadata) ? fullRes.generatorMetadata : [];
            nextLen = list.length;
          }
          gm = extractMetaFromGeneratorList(list, modelMap, cached ? cached.data : null);
          metaCache.set(convId, { ts: now, sig: parsed.sig, steps: parsed.steps, gmLen: nextLen, data: gm });
        }

        const gmIsPreCompaction = parsed.compactedAfterLastPlanner && gm.lastBreakdownStep < parsed.lastCheckpointStep;
        let ctxTok = 0;
        let postCompactEstimate = false;
        if (gmIsPreCompaction) {
          ctxTok = (gm.systemBaseTokens || 35000) + (parsed.lastCheckpointOutTokens || 0);
          postCompactEstimate = true;
        } else if (parsed.contextTokens > 0 && (parsed.lastPlannerStep > gm.lastBreakdownStep || !gm.usageTokens)) {
          ctxTok = parsed.contextTokens;
        } else if (gm.usageTokens > 0) {
          ctxTok = gm.usageTokens;
        } else if (gm.estimatedTokensUsed > 0) {
          ctxTok = gm.estimatedTokensUsed;
        } else {
          ctxTok = parsed.contextTokens || 0;
        }

        const ctxMax = gm.maxContextTokens || 0;
        const zeroPct = (parsed.steps === 0 && ctxTok === 0) ? 0 : null;
        conv = {
          id: convId,
          modelLabel: gm.modelLabel || '',
          contextTokens: ctxTok,
          contextMaxTokens: ctxMax,
          contextPct: ctxMax > 0 ? Math.min(100, Math.round((ctxTok / ctxMax) * 1000) / 10) : zeroPct,
          postCompactEstimate,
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
