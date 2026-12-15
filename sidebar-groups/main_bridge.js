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
    let cachedMeta = { data: null, fetchedAt: 0 };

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
      if (cachedHub.info && now - cachedHub.checkedAt < 8000 && isPidAlive(cachedHub.info.pid)) {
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

    function httpPostJson({ port, path: reqPath, headers = {}, body = {}, useHttps = false, timeoutMs = 2500 }) {
      return new Promise((resolve) => {
        const mod = useHttps ? https : http;
        const req = mod.request({
          hostname: '127.0.0.1',
          port: Number(port),
          path: reqPath,
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            ...headers
          },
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

    async function callConnectApi(hub, reqPath, body) {
      const headers = {
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': hub.csrfToken,
        'x-codeium-csrf-token': hub.csrfToken
      };
      if (hub.httpPort) {
        const res = await httpPostJson({ port: hub.httpPort, path: reqPath, headers, body, useHttps: false });
        if (res) return res;
      }
      if (hub.httpsPort) {
        const res = await httpPostJson({ port: hub.httpsPort, path: reqPath, headers, body, useHttps: true });
        if (res) return res;
      }
      return null;
    }

    async function fetchAllConversationsMeta(forceRefresh) {
      const now = Date.now();
      if (!forceRefresh && cachedMeta.data && now - cachedMeta.fetchedAt < 2500) {
        return cachedMeta.data;
      }
      const hub = discoverLiveHubDaemon();
      if (!hub) return cachedMeta.data || { conversations: {} };

      const conversations = {};
      let pageToken = '';
      for (let page = 0; page < 6; page++) {
        const body = { pageSize: 100, includeArchived: true };
        if (pageToken) body.pageToken = pageToken;
        const res = await callConnectApi(hub, '/product.v1.ConversationService/ListConversations', body);
        if (!res || !Array.isArray(res.conversations)) break;

        for (const c of res.conversations) {
          if (!c || !c.id) continue;
          const cid = String(c.id).trim().toLowerCase();
          if (!UUID_RE.test(cid)) continue;
          const ann = (c.annotations && typeof c.annotations === 'object') ? c.annotations : {};
          const st = (c.state && typeof c.state === 'object') ? c.state : {};
          const meta = (c.metadata && typeof c.metadata === 'object') ? c.metadata : {};
          const title = String(ann.title || st.summary || '').trim();
          const updatedMs = st.updateTime ? (Date.parse(st.updateTime) || 0) : (meta.createTime ? (Date.parse(meta.createTime) || 0) : 0);
          const isRunning = st.runState === 'RUN_STATE_RUNNING' || st.runState === 'RUN_STATE_CANCELLING';
          conversations[cid] = {
            id: cid,
            title,
            updatedMs,
            isRunning,
            isWaiting: false,
            isUnread: false,
            lastUserViewMs: 0,
            pinned: Boolean(ann.pinned),
            archived: Boolean(ann.archived)
          };
        }

        if (res.nextPageToken && typeof res.nextPageToken === 'string') {
          pageToken = res.nextPageToken;
        } else {
          break;
        }
      }

      const trajRes = await callConnectApi(hub, '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories', {});
      const summaries = (trajRes && trajRes.trajectorySummaries && typeof trajRes.trajectorySummaries === 'object') ? trajRes.trajectorySummaries : {};
      for (const [id, item] of Object.entries(summaries)) {
        if (!item || typeof item !== 'object') continue;
        const cid = String(id).trim().toLowerCase();
        if (!UUID_RE.test(cid)) continue;
        const ann = (item.annotations && typeof item.annotations === 'object') ? item.annotations : {};
        const isWaiting = (Array.isArray(item.waitingSteps) && item.waitingSteps.length > 0) || /WAITING/i.test(String(item.status || ''));
        const isRun = !isWaiting && item.status === 'CASCADE_RUN_STATUS_RUNNING';
        const tTitle = String(ann.title || item.summary || '').trim();
        const tMs = item.lastModifiedTime ? (Date.parse(item.lastModifiedTime) || 0) : 0;
        const viewMs = ann.lastUserViewTime ? (Date.parse(ann.lastUserViewTime) || 0) : 0;
        if (conversations[cid]) {
          if (isWaiting) {
            conversations[cid].isWaiting = true;
            conversations[cid].isRunning = false;
          } else if (isRun) {
            conversations[cid].isRunning = true;
          }
          if (!conversations[cid].title && tTitle) conversations[cid].title = tTitle;
          if (tMs > conversations[cid].updatedMs) conversations[cid].updatedMs = tMs;
          if (viewMs > conversations[cid].lastUserViewMs) conversations[cid].lastUserViewMs = viewMs;
          if (ann.pinned) conversations[cid].pinned = true;
          const finalUpd = conversations[cid].updatedMs || tMs;
          const finalView = conversations[cid].lastUserViewMs || viewMs;
          conversations[cid].isUnread = !conversations[cid].isRunning && !conversations[cid].isWaiting && (
            Boolean(ann.unread) || (finalView > 0 && finalUpd > finalView + 1500)
          );
        } else {
          const unread = !isRun && !isWaiting && (Boolean(ann.unread) || (viewMs > 0 && tMs > viewMs + 1500));
          conversations[cid] = {
            id: cid,
            title: tTitle,
            updatedMs: tMs,
            isRunning: isRun,
            isWaiting,
            isUnread: unread,
            lastUserViewMs: viewMs,
            pinned: Boolean(ann.pinned),
            archived: Boolean(ann.archived)
          };
        }
      }

      cachedMeta = { data: { conversations }, fetchedAt: now };
      return cachedMeta.data;
    }

    async function updateConversationAnnotations(convId, annotations) {
      const cid = String(convId || '').trim().toLowerCase();
      if (!UUID_RE.test(cid) || !annotations || typeof annotations !== 'object') return { ok: false };
      const hub = discoverLiveHubDaemon();
      if (!hub) return { ok: false };
      const res = await callConnectApi(hub, '/product.v1.ConversationService/UpdateConversation', {
        conversationId: cid,
        annotations
      });
      cachedMeta.fetchedAt = 0;
      return { ok: Boolean(res), conversation: res && res.conversation };
    }

    async function deleteConversationApi(convId) {
      const cid = String(convId || '').trim().toLowerCase();
      if (!UUID_RE.test(cid)) return { ok: false };
      const hub = discoverLiveHubDaemon();
      if (!hub) return { ok: false };
      const res = await callConnectApi(hub, '/product.v1.ConversationService/DeleteConversation', {
        conversationId: cid
      });
      cachedMeta.fetchedAt = 0;
      return { ok: Boolean(res) };
    }

    ipcMain.handle('agy-sidebar-groups:load', async () => loadStore());
    ipcMain.handle('agy-sidebar-groups:save', async (_event, next) => saveStore(next));
    ipcMain.handle('agy-sidebar-groups:meta', async (_event, force) => fetchAllConversationsMeta(Boolean(force)));
    ipcMain.handle('agy-sidebar-groups:update-conv', async (_event, convId, annotations) => updateConversationAnnotations(convId, annotations));
    ipcMain.handle('agy-sidebar-groups:delete-conv', async (_event, convId) => deleteConversationApi(convId));

    // Track last right-clicked sidebar conversation per webContents so we can inject "移至分区" into native Electron context menus
    const lastRightClickBySender = new Map();
    ipcMain.on('agy-sidebar-groups:right-clicked', (event, payload) => {
      try {
        const senderId = event && event.sender ? event.sender.id : 0;
        const cid = payload && typeof payload.convId === 'string' ? payload.convId.trim().toLowerCase() : '';
        const title = payload && typeof payload.title === 'string' ? payload.title.trim().slice(0, 120) : '';
        if (senderId && UUID_RE.test(cid)) {
          lastRightClickBySender.set(senderId, { convId: cid, title, at: Date.now() });
        }
      } catch {}
    });

    function buildNativeMoveSubmenuFromStore(store, convId) {
      const curGid = (store.assignments && store.assignments[convId]) || '';
      const curGrp = (store.groups || []).find((g) => g.id === curGid) || null;
      const submenu = [];
      for (const g of (store.groups || [])) {
        submenu.push({
          id: `__agy_sg_move__:${g.id}`,
          label: g.name,
          type: 'checkbox',
          checked: curGid === g.id
        });
      }
      if (curGrp) {
        submenu.push({
          id: '__agy_sg_remove__',
          label: `从“${curGrp.name}”中移除`
        });
      }
      if (submenu.length > 0) submenu.push({ type: 'separator' });
      submenu.push({
        id: '__agy_sg_new__',
        label: '新建分区...'
      });
      return {
        id: '__agy_sg_submenu__',
        label: '移至分区',
        type: 'submenu',
        submenu
      };
    }

    function isConversationMenuItems(items) {
      if (!Array.isArray(items) || items.length === 0) return false;
      const joined = items.map((it) => String((it && it.label) || '')).join(' ');
      return /Rename|Pin|Archive|Delete|Unread|重命名|置顶|归档|删除|未读/i.test(joined);
    }

    // Wrap ipcMain.handle BEFORE app.whenReady() registers 'window:show-context-menu'
    const origIpcMainHandle = ipcMain.handle.bind(ipcMain);
    ipcMain.handle = function (channel, listener) {
      if (channel === 'window:show-context-menu' && typeof listener === 'function') {
        return origIpcMainHandle(channel, async (event, items, ...rest) => {
          try {
            const senderId = event && event.sender ? event.sender.id : 0;
            const ctx = senderId ? lastRightClickBySender.get(senderId) : null;
            const alreadyInjected = Array.isArray(items) && items.some((it) => it && it.id === '__agy_sg_submenu__');
            if (
              ctx &&
              Date.now() - ctx.at < 2500 &&
              Array.isArray(items) &&
              !alreadyInjected &&
              isConversationMenuItems(items)
            ) {
              const store = loadStore();
              const nextItems = [...items];
              const submenuItem = buildNativeMoveSubmenuFromStore(store, ctx.convId);
              const sepIdx = nextItems.findIndex((it, idx) =>
                idx > 0 && /Archive|Delete|归档|删除/i.test(String((it && it.label) || ''))
              );
              if (sepIdx > 0) {
                const insertPos = (nextItems[sepIdx - 1] && nextItems[sepIdx - 1].type === 'separator') ? sepIdx - 1 : sepIdx;
                nextItems.splice(insertPos, 0, { type: 'separator' }, submenuItem);
              } else {
                nextItems.push({ type: 'separator' }, submenuItem);
              }

              const picked = await listener(event, nextItems, ...rest);
              if (typeof picked === 'string' && picked.startsWith('__agy_sg_')) {
                if (picked.startsWith('__agy_sg_move__:')) {
                  const targetGid = picked.slice('__agy_sg_move__:'.length);
                  const latest = loadStore();
                  latest.assignments[ctx.convId] = targetGid;
                  if (ctx.title) latest.titles[ctx.convId] = ctx.title;
                  const saved = saveStore(latest);
                  try { event.sender.send('agy-sidebar-groups:store-updated', saved); } catch {}
                } else if (picked === '__agy_sg_remove__') {
                  const latest = loadStore();
                  delete latest.assignments[ctx.convId];
                  const saved = saveStore(latest);
                  try { event.sender.send('agy-sidebar-groups:store-updated', saved); } catch {}
                } else if (picked === '__agy_sg_new__') {
                  try { event.sender.send('agy-sidebar-groups:open-new-modal', { convId: ctx.convId, title: ctx.title }); } catch {}
                }
                return null;
              }
              return picked;
            }
          } catch {}
          return listener(event, items, ...rest);
        });
      }
      return origIpcMainHandle(channel, listener);
    };
  } catch (err) {
    try { console.error('[AGY-Sidebar-Groups] main bridge error:', err); } catch {}
  }
})();
// ===== AGY_SIDEBAR_GROUPS_END =====
