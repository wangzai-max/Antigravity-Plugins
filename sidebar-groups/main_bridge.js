// ===== AGY_SIDEBAR_GROUPS_BEGIN =====
(function () {
  try {
    const electron = require('electron');
    const ipcMain = electron && electron.ipcMain;
    if (!ipcMain || globalThis.__AGY_SIDEBAR_GROUPS_MAIN__) return;
    globalThis.__AGY_SIDEBAR_GROUPS_MAIN__ = true;

    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const http = require('http');
    const https = require('https');

    const CONFIG_DIR = path.join(os.homedir(), '.gemini', 'config');
    const STORE_PATH = path.join(CONFIG_DIR, 'agy-sidebar-groups.json');
    const DAEMON_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    let cachedHub = { info: null, checkedAt: 0 };
    let cachedTraj = { data: null, fetchedAt: 0 };

    function readJsonSafe(fp) {
      try {
        if (!fs.existsSync(fp)) return null;
        return JSON.parse(fs.readFileSync(fp, 'utf8'));
      } catch {
        return null;
      }
    }

    function normalizeStore(raw) {
      const groups = [];
      const seenIds = new Set();
      if (raw && Array.isArray(raw.groups)) {
        for (const g of raw.groups) {
          if (!g || typeof g !== 'object') continue;
          const id = String(g.id || '').trim();
          const name = String(g.name || '').trim().slice(0, 32);
          if (!id || !name || seenIds.has(id)) continue;
          seenIds.add(id);
          groups.push({ id, name, collapsed: Boolean(g.collapsed) });
        }
      }
      const assignments = {};
      if (raw && raw.assignments && typeof raw.assignments === 'object') {
        for (const [convId, gid] of Object.entries(raw.assignments)) {
          const k = String(convId || '').trim().toLowerCase();
          const v = String(gid || '').trim();
          // Strictly accept valid 36-char UUIDs only
          if (UUID_RE.test(k) && v && seenIds.has(v)) {
            assignments[k] = v;
          }
        }
      }
      const titles = {};
      if (raw && raw.titles && typeof raw.titles === 'object') {
        for (const [convId, t] of Object.entries(raw.titles)) {
          const k = String(convId || '').trim().toLowerCase();
          const v = String(t || '').trim().slice(0, 120);
          if (UUID_RE.test(k) && v) {
            titles[k] = v;
          }
        }
      }
      return { version: 2, groups, assignments, titles };
    }

    function loadStore() {
      return normalizeStore(readJsonSafe(STORE_PATH));
    }

    function saveStore(next) {
      const clean = normalizeStore(next);
      try {
        fs.mkdirSync(CONFIG_DIR, { recursive: true });
        const tmp = `${STORE_PATH}.tmp.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmp, JSON.stringify(clean, null, 2), 'utf8');
        try {
          fs.renameSync(tmp, STORE_PATH);
        } catch {
          fs.copyFileSync(tmp, STORE_PATH);
          try { fs.unlinkSync(tmp); } catch {}
        }
      } catch {}
      return clean;
    }

    function isPidAlive(pid) {
      const n = Number(pid);
      if (!Number.isInteger(n) || n <= 0) return false;
      try { process.kill(n, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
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

    function httpJsonRequest({ port, path: reqPath, headers = {}, body = {}, useHttps = false, timeoutMs = 2000 }) {
      return new Promise((resolve) => {
        const mod = useHttps ? https : http;
        const req = mod.request({
          hostname: '127.0.0.1',
          port: Number(port),
          path: reqPath,
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json', ...headers },
          timeout: timeoutMs,
          ...(useHttps ? { rejectUnauthorized: false } : {})
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8').trim();
            if (res.statusCode < 200 || res.statusCode >= 300) return resolve(null);
            try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve(null); }
          });
        });
        req.on('timeout', () => { req.destroy(); resolve(null); });
        req.on('error', () => resolve(null));
        req.write(JSON.stringify(body));
        req.end();
      });
    }

    async function fetchTrajectoriesMeta(forceRefresh) {
      const now = Date.now();
      if (!forceRefresh && cachedTraj.data && now - cachedTraj.fetchedAt < 3000) {
        return cachedTraj.data;
      }
      const hub = discoverLiveHubDaemon();
      if (!hub) return cachedTraj.data || { conversations: {}, titleToId: {} };
      const headers = { 'x-codeium-csrf-token': hub.csrfToken };
      const reqPath = '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories';
      let res = null;
      if (hub.httpPort) res = await httpJsonRequest({ port: hub.httpPort, path: reqPath, headers, body: {}, useHttps: false });
      if (!res && hub.httpsPort) res = await httpJsonRequest({ port: hub.httpsPort, path: reqPath, headers, body: {}, useHttps: true });

      const summaries = (res && res.trajectorySummaries && typeof res.trajectorySummaries === 'object') ? res.trajectorySummaries : {};
      const conversations = {};
      const titleCounts = {};
      const titleFirstId = {};

      for (const [id, item] of Object.entries(summaries)) {
        if (!item || typeof item !== 'object') continue;
        const cid = String(id).trim().toLowerCase();
        if (!UUID_RE.test(cid)) continue;
        const title = String(
          (item.annotations && item.annotations.title) ||
          item.title ||
          (item.trajectoryMetadata && item.trajectoryMetadata.title) ||
          item.summary ||
          ''
        ).trim();
        const updatedMs = item.lastModifiedTime ? (Date.parse(item.lastModifiedTime) || 0) : 0;
        const isRunning = item.status === 'CASCADE_RUN_STATUS_RUNNING' ||
          (Array.isArray(item.waitingSteps) && item.waitingSteps.length > 0);
        const archived = Boolean(item.annotations && item.annotations.archived);
        conversations[cid] = { id: cid, title, updatedMs, isRunning, archived };
        if (title) {
          titleCounts[title] = (titleCounts[title] || 0) + 1;
          if (!titleFirstId[title]) titleFirstId[title] = cid;
        }
      }

      // Only map unambiguous unique titles as fallback lookup
      const titleToId = {};
      for (const [t, cnt] of Object.entries(titleCounts)) {
        if (cnt === 1 && titleFirstId[t]) titleToId[t] = titleFirstId[t];
      }

      cachedTraj = { data: { conversations, titleToId }, fetchedAt: now };
      return cachedTraj.data;
    }

    ipcMain.handle('agy-sidebar-groups:load', async () => loadStore());
    ipcMain.handle('agy-sidebar-groups:save', async (_event, next) => saveStore(next));
    ipcMain.handle('agy-sidebar-groups:meta', async (_event, force) => fetchTrajectoriesMeta(Boolean(force)));
  } catch (err) {
    try { console.error('[AGY-Sidebar-Groups] main bridge error:', err); } catch {}
  }
})();
// ===== AGY_SIDEBAR_GROUPS_END =====
