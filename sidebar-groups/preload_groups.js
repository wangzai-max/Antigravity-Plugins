// ===== AGY_SIDEBAR_GROUPS_BEGIN =====
(function () {
  try {
    if (typeof window === 'undefined' || window.__AGY_SIDEBAR_GROUPS_PRELOAD__) return;
    window.__AGY_SIDEBAR_GROUPS_PRELOAD__ = true;

    const electron = require('electron');
    const ipcRenderer = electron && electron.ipcRenderer;
    if (!ipcRenderer) return;

    const IDS = {
      style: 'agy-sg-style',
      container: 'agy-sg-folders',
      menu: 'agy-sg-ctx-menu',
      modal: 'agy-sg-modal'
    };

    const MAX_VISIBLE_PER_GROUP = 5;
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const URL_UUID_RE = /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
    const ROW_SELECTOR = '[data-cascade-id], [data-conversation-id], a[href*="/c/"]';
    const REL_TIME_RE = /^(\d+\s*[smhdw]|刚刚|刚才|刚刚更新|\d+\s*(秒|分钟|小时|天|周|个月)前?|\d+mo)$/i;

    const state = {
      store: { version: 2, groups: [], assignments: {}, titles: {} },
      meta: { conversations: {} },
      domMeta: {},
      expandedOverflowGroups: new Set(),
      draggingConvId: '',
      draggingTitle: '',
      draggingGroupId: '',
      lastRightClicked: null,
      rightClickAt: 0
    };

    function isVisibleEl(el) {
      if (!el || !el.isConnected) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left > -4000;
    }

    function escapeHtml(s) {
      return String(s || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    }

    function fmtRelativeTime(ms) {
      if (!ms || ms <= 0) return '';
      const sec = Math.max(1, Math.floor((Date.now() - ms) / 1000));
      if (sec < 60) return `${sec}s`;
      const min = Math.floor(sec / 60);
      if (min < 60) return `${min}m`;
      const hr = Math.floor(min / 60);
      if (hr < 24) return `${hr}h`;
      const day = Math.floor(hr / 24);
      if (day < 30) return `${day}d`;
      return `${Math.floor(day / 30)}mo`;
    }

    function getActiveConvId() {
      const p = (window.location && window.location.pathname) || '';
      const h = (window.location && window.location.hash) || '';
      const m = `${p} ${h}`.match(URL_UUID_RE);
      if (m) return m[1].toLowerCase();
      const view = document.querySelector('[data-testid="conversation-view"][data-cascade-id]');
      if (view) {
        const attr = (view.getAttribute('data-cascade-id') || '').trim().toLowerCase();
        if (UUID_RE.test(attr)) return attr;
      }
      return '';
    }

    function injectStyles() {
      if (document.getElementById(IDS.style)) return;
      const style = document.createElement('style');
      style.id = IDS.style;
      style.textContent = `
#${IDS.container} {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 6px 8px 8px;
  max-height: 48vh;
  overflow-y: auto;
  flex-shrink: 0;
  position: relative;
  z-index: 5;
  font-family: inherit;
  user-select: none;
  border-bottom: 1px solid color-mix(in srgb, var(--foreground, #fff) 7%, transparent);
  -webkit-app-region: no-drag;
}
#${IDS.container}.is-empty {
  display: none;
}
.agy-sg-section {
  display: flex;
  flex-direction: column;
  border-radius: 8px;
  transition: background 0.14s ease, outline-color 0.14s ease;
}
.agy-sg-section.is-drop-hover {
  background: rgba(69, 117, 180, 0.16);
  outline: 1px solid rgba(69, 117, 180, 0.72);
}
.agy-sg-section.is-group-drop-before {
  box-shadow: inset 0 2px 0 0 #4575B4;
}
.agy-sg-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  height: 26px;
  padding: 0 8px;
  border-radius: 6px;
  font-family: inherit;
  font-size: 12px;
  font-weight: 400;
  color: var(--muted-foreground, #8e929b);
  cursor: pointer;
}
.agy-sg-header:hover {
  color: var(--foreground, #d4d4d8);
}
.agy-sg-header-left {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}
.agy-sg-header-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agy-sg-chevron {
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  opacity: 0.75;
  transition: transform 0.15s ease;
}
.agy-sg-section.is-collapsed .agy-sg-chevron {
  transform: rotate(-90deg);
}
.agy-sg-header-more {
  display: none;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: 5px;
  border: none;
  background: transparent;
  color: var(--muted-foreground, #8e929b);
  cursor: pointer;
  padding: 0;
  font-size: 13px;
  line-height: 1;
  flex-shrink: 0;
}
.agy-sg-header:hover .agy-sg-header-more {
  display: inline-flex;
}
.agy-sg-header-more:hover {
  color: var(--foreground, #e5e7eb);
  background: color-mix(in srgb, var(--foreground, #fff) 10%, transparent);
}
.agy-sg-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 2px 0 0;
}
.agy-sg-section.is-collapsed .agy-sg-list {
  display: none;
}
.agy-sg-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  height: 32px;
  padding: 0 8px;
  border-radius: 8px;
  font-family: inherit;
  font-size: 13px;
  line-height: 1.3;
  color: var(--foreground, #d4d4d8);
  cursor: pointer;
  transition: background 0.12s ease;
}
.agy-sg-item:hover {
  background: color-mix(in srgb, var(--foreground, #fff) 7%, transparent);
}
.agy-sg-item.is-current {
  background: color-mix(in srgb, var(--foreground, #fff) 11%, transparent);
  color: var(--foreground, #ffffff);
  font-weight: 500;
}
.agy-sg-item-title {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agy-sg-item-right {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}
.agy-sg-item-time {
  font-size: 11.5px;
  color: var(--muted-foreground, #8e929b);
  font-variant-numeric: tabular-nums;
}
.agy-sg-spinner {
  display: block;
  width: 13px;
  height: 13px;
  flex-shrink: 0;
  color: var(--muted-foreground, #9ca3af);
  animation: agySgSpin 0.9s linear infinite;
}
@keyframes agySgSpin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
.agy-sg-more-toggle {
  display: flex;
  align-items: center;
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  font-family: inherit;
  font-size: 12px;
  color: var(--muted-foreground, #8e929b);
  cursor: pointer;
  transition: color 0.12s ease, background 0.12s ease;
}
.agy-sg-more-toggle:hover {
  color: var(--foreground, #d4d4d8);
  background: color-mix(in srgb, var(--foreground, #fff) 5%, transparent);
}
.agy-sg-empty-hint {
  padding: 4px 8px;
  font-size: 11.5px;
  color: var(--muted-foreground, #71717a);
  opacity: 0.7;
}
/* Off-screen hidden native rows keep layout size so React click events fire cleanly with ZERO flicker */
.agy-sg-hidden-native {
  position: fixed !important;
  left: -9999px !important;
  top: -9999px !important;
  width: 240px !important;
  height: 32px !important;
  opacity: 0 !important;
  overflow: hidden !important;
  pointer-events: none !important;
  margin: 0 !important;
}
.agy-sg-ungroup-hover {
  outline: 1px dashed rgba(156, 163, 175, 0.55);
  outline-offset: -2px;
}
.agy-sg-native-sep {
  height: 1px;
  margin: 4px 6px;
  background: color-mix(in srgb, var(--foreground, #fff) 10%, transparent);
}
.agy-sg-native-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  margin: 0 4px;
  border-radius: 6px;
  font-family: inherit;
  font-size: 12.5px;
  line-height: 1.3;
  color: var(--foreground, #e5e7eb);
  cursor: pointer;
  user-select: none;
}
.agy-sg-native-item:hover {
  background: color-mix(in srgb, var(--foreground, #fff) 9%, transparent);
}
#${IDS.menu} {
  position: fixed;
  z-index: 2147483640;
  min-width: 176px;
  max-width: 244px;
  padding: 5px;
  border-radius: 10px;
  background: var(--popover, #1e1f23);
  color: var(--popover-foreground, #e5e7eb);
  border: 1px solid color-mix(in srgb, var(--foreground, #fff) 12%, transparent);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
  font-family: inherit;
  font-size: 12.5px;
  line-height: 1.35;
  user-select: none;
}
#${IDS.menu} .agy-sg-m-title {
  padding: 4px 8px 5px;
  font-size: 11px;
  color: var(--muted-foreground, #8e929b);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#${IDS.menu} .agy-sg-m-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  cursor: pointer;
  color: var(--foreground, #e5e7eb);
}
#${IDS.menu} .agy-sg-m-item:hover {
  background: color-mix(in srgb, var(--foreground, #fff) 9%, transparent);
}
#${IDS.menu} .agy-sg-m-item.is-danger {
  color: #f87171;
}
#${IDS.menu} .agy-sg-m-check {
  color: #07C160;
  font-weight: 600;
  font-size: 12px;
}
#${IDS.modal} {
  position: fixed;
  inset: 0;
  z-index: 2147483645;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.48);
  font-family: inherit;
}
#${IDS.modal} .agy-sg-dialog {
  width: 300px;
  padding: 14px 16px;
  border-radius: 12px;
  background: var(--popover, #1e1f23);
  color: var(--popover-foreground, #e5e7eb);
  border: 1px solid color-mix(in srgb, var(--foreground, #fff) 14%, transparent);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
}
#${IDS.modal} .agy-sg-dialog-title {
  font-size: 13.5px;
  font-weight: 600;
  margin-bottom: 10px;
}
#${IDS.modal} .agy-sg-input {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 10px;
  border-radius: 7px;
  border: 1px solid color-mix(in srgb, var(--foreground, #fff) 18%, transparent);
  background: color-mix(in srgb, var(--foreground, #fff) 5%, transparent);
  color: var(--foreground, #f3f4f6);
  font-family: inherit;
  font-size: 12.5px;
  outline: none;
}
#${IDS.modal} .agy-sg-input:focus {
  border-color: #4575B4;
}
#${IDS.modal} .agy-sg-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 12px;
}
#${IDS.modal} .agy-sg-btn {
  padding: 5px 12px;
  border-radius: 7px;
  border: 1px solid color-mix(in srgb, var(--foreground, #fff) 14%, transparent);
  background: transparent;
  color: var(--foreground, #e5e7eb);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
}
#${IDS.modal} .agy-sg-btn.is-primary {
  background: #4575B4;
  border-color: #4575B4;
  color: #ffffff;
}
`;
      (document.head || document.documentElement).appendChild(style);
    }

    async function persistStore() {
      try {
        const saved = await ipcRenderer.invoke('agy-sidebar-groups:save', state.store);
        if (saved) state.store = saved;
      } catch {}
      renderAll();
    }

    function closeFloatingMenu() {
      const m = document.getElementById(IDS.menu);
      if (m) m.remove();
    }

    function openNameDialog(title, initialValue, onSubmit) {
      const old = document.getElementById(IDS.modal);
      if (old) old.remove();
      const overlay = document.createElement('div');
      overlay.id = IDS.modal;
      overlay.innerHTML = `
        <div class="agy-sg-dialog">
          <div class="agy-sg-dialog-title">${escapeHtml(title)}</div>
          <input class="agy-sg-input" type="text" maxlength="32" placeholder="输入分组名称..." value="${escapeHtml(initialValue || '')}" />
          <div class="agy-sg-actions">
            <button type="button" class="agy-sg-btn" data-act="cancel">取消</button>
            <button type="button" class="agy-sg-btn is-primary" data-act="ok">确定</button>
          </div>
        </div>
      `;
      const input = overlay.querySelector('.agy-sg-input');
      const finish = (confirm) => {
        const val = (input.value || '').trim();
        overlay.remove();
        if (confirm && val) onSubmit(val);
      };
      overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(false); });
      overlay.querySelector('[data-act="cancel"]').addEventListener('click', () => finish(false));
      overlay.querySelector('[data-act="ok"]').addEventListener('click', () => finish(true));
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); finish(true); }
        else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      });
      document.body.appendChild(overlay);
      setTimeout(() => { input.focus(); input.select(); }, 20);
    }

    function createGroupFlow(assignConvId, explicitTitle) {
      openNameDialog('新建分组', '', (name) => {
        const id = 'grp_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
        state.store.groups.push({ id, name, collapsed: false });
        if (assignConvId && UUID_RE.test(assignConvId)) {
          const cid = assignConvId.toLowerCase();
          state.store.assignments[cid] = id;
          const t = String(explicitTitle || resolveConvTitle(cid) || '').trim();
          if (t) {
            if (!state.store.titles) state.store.titles = {};
            state.store.titles[cid] = t;
          }
        }
        persistStore();
      });
    }

    function renameGroupFlow(group) {
      openNameDialog('重命名分组', group.name, (name) => {
        group.name = name;
        persistStore();
      });
    }

    function deleteGroup(groupId) {
      state.store.groups = state.store.groups.filter((g) => g.id !== groupId);
      state.expandedOverflowGroups.delete(groupId);
      for (const [k, v] of Object.entries(state.store.assignments)) {
        if (v === groupId) delete state.store.assignments[k];
      }
      persistStore();
    }

    function reorderGroup(srcGroupId, targetGroupId) {
      if (!srcGroupId || !targetGroupId || srcGroupId === targetGroupId) return;
      const list = state.store.groups;
      const fromIdx = list.findIndex((g) => g.id === srcGroupId);
      const toIdx = list.findIndex((g) => g.id === targetGroupId);
      if (fromIdx < 0 || toIdx < 0) return;
      const [moved] = list.splice(fromIdx, 1);
      list.splice(toIdx, 0, moved);
      persistStore();
    }

    function resolveConvTitle(cid) {
      const ls = state.meta && state.meta.conversations && state.meta.conversations[cid];
      const dm = state.domMeta[cid];
      const sv = state.store && state.store.titles && state.store.titles[cid];
      return (ls && ls.title) || (dm && dm.title) || sv || '';
    }

    function assignConversation(convId, groupId, explicitTitle) {
      const cid = String(convId || '').trim().toLowerCase();
      if (!UUID_RE.test(cid)) return;
      if (!state.store.titles || typeof state.store.titles !== 'object') state.store.titles = {};
      const t = String(explicitTitle || resolveConvTitle(cid) || '').trim();
      if (t) state.store.titles[cid] = t;
      if (!groupId) {
        delete state.store.assignments[cid];
      } else {
        state.store.assignments[cid] = groupId;
      }
      persistStore();
    }

    function sortGroupItems(items) {
      // Running conversations stay in their own group and float to the top of that group
      return items.sort((a, b) => {
        if (Boolean(a.isRunning) !== Boolean(b.isRunning)) {
          return a.isRunning ? -1 : 1;
        }
        return (b.updatedMs || 0) - (a.updatedMs || 0);
      });
    }

    function getReactProps(el) {
      if (!el) return null;
      const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'));
      return key ? el[key] : null;
    }

    function findClickableTargetInsideRow(row) {
      if (!row) return null;
      const candidates = [row, ...Array.from(row.querySelectorAll('a, button, [role="button"], div, span'))];
      for (const el of candidates) {
        if (el !== row && el.tagName === 'BUTTON') {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.width <= 36 && r.height <= 36) continue;
        }
        const rp = getReactProps(el);
        if (rp && (typeof rp.onClick === 'function' || typeof rp.onMouseDown === 'function' || typeof rp.onPointerDown === 'function')) {
          return el;
        }
      }
      const anchor = row.querySelector('a[href*="/c/"], a');
      if (anchor) return anchor;
      const btns = Array.from(row.querySelectorAll('button, [role="button"]')).filter((b) => {
        const r = b.getBoundingClientRect();
        return r.width === 0 || r.width > 40;
      });
      return btns[0] || row;
    }

    function dispatchRealClick(target) {
      if (!target) return false;
      const common = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, buttons: 1 };
      try {
        if (typeof PointerEvent === 'function') {
          target.dispatchEvent(new PointerEvent('pointerdown', { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true }));
        }
        target.dispatchEvent(new MouseEvent('mousedown', common));
        if (typeof PointerEvent === 'function') {
          target.dispatchEvent(new PointerEvent('pointerup', { ...common, pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons: 0 }));
        }
        target.dispatchEvent(new MouseEvent('mouseup', { ...common, buttons: 0 }));
        target.dispatchEvent(new MouseEvent('click', { ...common, buttons: 0 }));
        return true;
      } catch {
        try { target.click(); return true; } catch { return false; }
      }
    }

    function tryExpandShowMoreInSidebar() {
      const sidebar = findSidebarScrollContainer();
      if (!sidebar) return false;
      const btns = Array.from(sidebar.querySelectorAll('button, [role="button"], div, span')).filter((el) => {
        if (!isVisibleEl(el) || el.closest(`#${IDS.container}`)) return false;
        const txt = (el.textContent || '').trim();
        return /^显示其余\s*\d+\s*项|^Show\s+\d+\s+more/i.test(txt);
      });
      if (btns.length > 0) {
        dispatchRealClick(btns[0]);
        return true;
      }
      return false;
    }

    // Zero-flicker click: keep .agy-sg-hidden-native off-screen at (-9999px) without ever un-hiding it in place
    function clickNativeRowByConvId(cid) {
      const sidebar = findSidebarScrollContainer();
      const scope = sidebar || document;
      const candidates = Array.from(scope.querySelectorAll(
        `[data-agy-sg-native-id="${cid}"], [data-cascade-id="${cid}"], [data-conversation-id="${cid}"], a[href*="/c/${cid}"]`
      )).filter((el) => {
        if (el.closest(`#${IDS.container}`)) return false;
        if (el.getAttribute('data-testid') === 'conversation-view') return false;
        return true;
      });
      const nativeRow = candidates[0] || null;
      if (!nativeRow) return false;

      const target = findClickableTargetInsideRow(nativeRow);
      return dispatchRealClick(target);
    }

    function fallbackUrlNavigate(cid) {
      try {
        window.history.pushState({}, '', `/c/${cid}`);
        window.dispatchEvent(new PopStateEvent('popstate'));
      } catch {
        window.location.href = `/c/${cid}`;
      }
    }

    function navigateToConversation(convId) {
      const cid = String(convId || '').trim().toLowerCase();
      if (!UUID_RE.test(cid)) return;

      if (clickNativeRowByConvId(cid)) {
        setTimeout(() => renderAll(), 80);
        return;
      }

      if (tryExpandShowMoreInSidebar()) {
        setTimeout(() => {
          const sidebar = findSidebarScrollContainer();
          if (sidebar) syncNativeRows(sidebar);
          if (!clickNativeRowByConvId(cid)) {
            fallbackUrlNavigate(cid);
          }
          setTimeout(() => renderAll(), 80);
        }, 160);
        return;
      }

      fallbackUrlNavigate(cid);
    }

    function extractUuidFromEl(el) {
      if (!el) return '';
      const attr = (el.getAttribute('data-cascade-id') || el.getAttribute('data-conversation-id') || '').trim();
      if (attr && UUID_RE.test(attr)) return attr.toLowerCase();
      const href = el.getAttribute('href') || '';
      const m = href.match(URL_UUID_RE);
      if (m) return m[1].toLowerCase();
      return '';
    }

    function extractTitleAndTimeFromRow(row) {
      if (!row) return { title: '', time: '' };
      const parts = [];
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const t = (node.nodeValue || '').replace(/\s+/g, ' ').trim();
        if (t) parts.push(t);
      }
      let time = '';
      const titleParts = [];
      for (const p of parts) {
        if (!time && REL_TIME_RE.test(p)) time = p;
        else titleParts.push(p);
      }
      return { title: titleParts[0] || '', time };
    }

    function findSidebarScrollContainer() {
      const els = Array.from(document.querySelectorAll(ROW_SELECTOR)).filter((el) => {
        if (el.closest(`#${IDS.container}`) || !isVisibleEl(el)) return false;
        const r = el.getBoundingClientRect();
        return r.left < 360 && r.width >= 100 && r.width <= 420 && r.height >= 18 && r.height <= 90;
      });
      if (els.length > 0) {
        let cur = els[0].parentElement;
        while (cur && cur !== document.body) {
          const r = cur.getBoundingClientRect();
          if (r.left <= 60 && r.width >= 160 && r.width <= 440 && r.height >= 200) {
            const cs = window.getComputedStyle(cur);
            if (cs.overflowY === 'auto' || cs.overflowY === 'scroll') {
              return cur;
            }
          }
          cur = cur.parentElement;
        }
      }
      const candidates = Array.from(document.querySelectorAll('aside, nav, [data-testid*="sidebar" i]')).filter((el) => {
        if (!isVisibleEl(el)) return false;
        const r = el.getBoundingClientRect();
        return r.left <= 60 && r.width >= 160 && r.width <= 440 && r.height >= 260;
      });
      candidates.sort((a, b) => b.getBoundingClientRect().height - a.getBoundingClientRect().height);
      return candidates[0] || null;
    }

    function getNativeSidebarRows(sidebar) {
      if (!sidebar) return [];
      const raw = Array.from(sidebar.querySelectorAll(ROW_SELECTOR)).filter((el) => !el.closest(`#${IDS.container}`));
      const byConvId = new Map();

      for (const el of raw) {
        const convId = extractUuidFromEl(el);
        if (!convId) continue;
        const r = el.getBoundingClientRect();
        if (r.width > 440 || r.height > 110) continue;

        let row = el;
        if (row.parentElement && row.parentElement.tagName === 'LI' && sidebar.contains(row.parentElement)) {
          row = row.parentElement;
        }
        const existing = byConvId.get(convId);
        if (!existing || row.contains(existing.row)) {
          byConvId.set(convId, { row, convId });
        }
      }
      return Array.from(byConvId.values());
    }

    function bindNativeDropToUngroup(sidebarScroll) {
      if (!sidebarScroll || sidebarScroll.dataset.agySgDropBound) return;
      sidebarScroll.dataset.agySgDropBound = '1';
      const onOver = (e) => {
        if (!state.draggingConvId) return;
        if (!state.store.assignments[state.draggingConvId]) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        sidebarScroll.classList.add('agy-sg-ungroup-hover');
      };
      sidebarScroll.addEventListener('dragenter', onOver);
      sidebarScroll.addEventListener('dragover', onOver);
      sidebarScroll.addEventListener('dragleave', (e) => {
        if (!sidebarScroll.contains(e.relatedTarget)) {
          sidebarScroll.classList.remove('agy-sg-ungroup-hover');
        }
      });
      sidebarScroll.addEventListener('drop', (e) => {
        sidebarScroll.classList.remove('agy-sg-ungroup-hover');
        const cid = state.draggingConvId ||
          (e.dataTransfer && (e.dataTransfer.getData('text/agy-conv-id') || e.dataTransfer.getData('text/plain'))) || '';
        const clean = String(cid).trim().toLowerCase();
        if (clean && UUID_RE.test(clean) && state.store.assignments[clean]) {
          e.preventDefault();
          e.stopPropagation();
          assignConversation(clean, '');
        }
      });
    }

    function ensureFoldersContainer(sidebarScroll) {
      let box = document.getElementById(IDS.container);
      if (!box) {
        box = document.createElement('div');
        box.id = IDS.container;
      }
      const parent = sidebarScroll && sidebarScroll.parentElement;
      if (parent) {
        if (box.nextElementSibling !== sidebarScroll) {
          parent.insertBefore(box, sidebarScroll);
        }
      } else if (sidebarScroll && !sidebarScroll.contains(box)) {
        sidebarScroll.insertBefore(box, sidebarScroll.firstChild);
      }
      return box;
    }

    const SPINNER_SVG = `<svg class="agy-sg-spinner" viewBox="0 0 16 16" fill="none" aria-label="执行中"><circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-opacity="0.24" stroke-width="1.8"/><path d="M13.5 8a5.5 5.5 0 0 0-5.5-5.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;

    function renderFolders(sidebarScroll) {
      const box = ensureFoldersContainer(sidebarScroll);
      if (!box) return;

      if (state.store.groups.length === 0) {
        box.classList.add('is-empty');
        if (box.innerHTML !== '') box.innerHTML = '';
        return;
      }
      box.classList.remove('is-empty');

      const activeConvId = getActiveConvId();
      const convMap = (state.meta && state.meta.conversations) || {};

      const byGroup = new Map(state.store.groups.map((g) => [g.id, []]));
      for (const [cid, gid] of Object.entries(state.store.assignments)) {
        if (!byGroup.has(gid)) continue;
        const lsInfo = convMap[cid] || {};
        if (lsInfo.archived) continue;
        const domInfo = state.domMeta[cid] || {};
        const title = resolveConvTitle(cid) || `对话 ${cid.slice(0, 8)}`;
        const timeStr = fmtRelativeTime(lsInfo.updatedMs) || domInfo.time || '';
        byGroup.get(gid).push({
          id: cid,
          title,
          timeStr,
          updatedMs: lsInfo.updatedMs || 0,
          isRunning: Boolean(lsInfo.isRunning)
        });
      }
      for (const list of byGroup.values()) {
        sortGroupItems(list);
      }

      const sectionsHtml = state.store.groups.map((g) => {
        const items = byGroup.get(g.id) || [];
        const isOverflowExpanded = state.expandedOverflowGroups.has(g.id);
        const hiddenCount = Math.max(0, items.length - MAX_VISIBLE_PER_GROUP);
        const visibleItems = (hiddenCount > 0 && !isOverflowExpanded) ? items.slice(0, MAX_VISIBLE_PER_GROUP) : items;

        let listInnerHtml = '';
        if (items.length === 0) {
          listInnerHtml = `<div class="agy-sg-empty-hint">拖动对话或右键移入</div>`;
        } else {
          listInnerHtml = visibleItems.map((c) => {
            const isCur = c.id === activeConvId;
            const rightHtml = c.isRunning
              ? `<span class="agy-sg-item-right" title="执行中">${SPINNER_SVG}</span>`
              : (c.timeStr ? `<span class="agy-sg-item-right"><span class="agy-sg-item-time">${escapeHtml(c.timeStr)}</span></span>` : '');
            return `
              <div class="agy-sg-item ${isCur ? 'is-current' : ''}" data-conv-id="${escapeHtml(c.id)}" draggable="true" title="${escapeHtml(c.title)}">
                <span class="agy-sg-item-title">${escapeHtml(c.title)}</span>
                ${rightHtml}
              </div>
            `;
          }).join('');

          if (hiddenCount > 0) {
            listInnerHtml += isOverflowExpanded
              ? `<div class="agy-sg-more-toggle" data-toggle-more="${escapeHtml(g.id)}">收起</div>`
              : `<div class="agy-sg-more-toggle" data-toggle-more="${escapeHtml(g.id)}">显示其余 ${hiddenCount} 项</div>`;
          }
        }

        return `
          <div class="agy-sg-section ${g.collapsed ? 'is-collapsed' : ''}" data-group-id="${escapeHtml(g.id)}">
            <div class="agy-sg-header" data-group-header="${escapeHtml(g.id)}" draggable="true" title="点击折叠/展开 · 拖动调整分组顺序 · 右键管理">
              <div class="agy-sg-header-left">
                <span class="agy-sg-header-name">${escapeHtml(g.name)}</span>
                <svg class="agy-sg-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg>
              </div>
              <button type="button" class="agy-sg-header-more" data-group-more="${escapeHtml(g.id)}" title="管理分组">⋯</button>
            </div>
            <div class="agy-sg-list">${listInnerHtml}</div>
          </div>
        `;
      }).join('');

      if (box.innerHTML !== sectionsHtml) {
        box.innerHTML = sectionsHtml;
        bindFolderEvents(box);
      }
    }

    function bindFolderEvents(box) {
      box.querySelectorAll('.agy-sg-section[data-group-id]').forEach((sec) => {
        const gid = sec.getAttribute('data-group-id');
        const group = state.store.groups.find((g) => g.id === gid);

        const onDragOver = (e) => {
          if (state.draggingGroupId && state.draggingGroupId !== gid) {
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
            sec.classList.add('is-group-drop-before');
            return;
          }
          if (!state.draggingConvId && !(e.dataTransfer && e.dataTransfer.types && e.dataTransfer.types.length > 0)) return;
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
          sec.classList.add('is-drop-hover');
        };
        sec.addEventListener('dragenter', onDragOver);
        sec.addEventListener('dragover', onDragOver);
        sec.addEventListener('dragleave', (e) => {
          if (!sec.contains(e.relatedTarget)) {
            sec.classList.remove('is-drop-hover');
            sec.classList.remove('is-group-drop-before');
          }
        });
        sec.addEventListener('drop', (e) => {
          e.preventDefault();
          e.stopPropagation();
          sec.classList.remove('is-drop-hover');
          sec.classList.remove('is-group-drop-before');
          if (state.draggingGroupId) {
            const srcGid = state.draggingGroupId;
            state.draggingGroupId = '';
            reorderGroup(srcGid, gid);
            return;
          }
          const cid = state.draggingConvId ||
            (e.dataTransfer && (e.dataTransfer.getData('text/agy-conv-id') || e.dataTransfer.getData('text/plain'))) || '';
          const clean = String(cid).trim().toLowerCase();
          if (clean && UUID_RE.test(clean)) assignConversation(clean, gid, state.draggingTitle);
        });

        const hdr = sec.querySelector('[data-group-header]');
        if (hdr && group) {
          hdr.addEventListener('click', (e) => {
            if (e.target.closest('[data-group-more]')) return;
            e.stopPropagation();
            group.collapsed = !group.collapsed;
            persistStore();
          });
          hdr.addEventListener('dragstart', (e) => {
            state.draggingGroupId = gid;
            state.draggingConvId = '';
            if (e.dataTransfer) {
              e.dataTransfer.setData('text/agy-group-id', gid);
              e.dataTransfer.effectAllowed = 'move';
            }
          });
          hdr.addEventListener('dragend', () => {
            state.draggingGroupId = '';
            document.querySelectorAll('.is-group-drop-before').forEach((n) => n.classList.remove('is-group-drop-before'));
          });
          hdr.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openGroupManageMenu(e.clientX, e.clientY, group);
          });
        }

        const moreBtn = sec.querySelector('[data-group-more]');
        if (moreBtn && group) {
          moreBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            const r = moreBtn.getBoundingClientRect();
            openGroupManageMenu(r.right + 4, r.bottom + 2, group);
          });
        }

        const toggleMore = sec.querySelector('[data-toggle-more]');
        if (toggleMore) {
          toggleMore.addEventListener('click', (e) => {
            e.stopPropagation();
            if (state.expandedOverflowGroups.has(gid)) {
              state.expandedOverflowGroups.delete(gid);
            } else {
              state.expandedOverflowGroups.add(gid);
            }
            renderAll();
          });
        }
      });

      box.querySelectorAll('.agy-sg-item[data-conv-id]').forEach((item) => {
        const cid = item.getAttribute('data-conv-id');
        item.addEventListener('click', (e) => {
          e.stopPropagation();
          navigateToConversation(cid);
        });
        item.addEventListener('dragstart', (e) => {
          e.stopPropagation();
          state.draggingGroupId = '';
          state.draggingConvId = cid;
          state.draggingTitle = (item.querySelector('.agy-sg-item-title')?.textContent || '').trim();
          if (e.dataTransfer) {
            e.dataTransfer.setData('text/plain', cid);
            e.dataTransfer.setData('text/agy-conv-id', cid);
            e.dataTransfer.effectAllowed = 'move';
          }
        });
        item.addEventListener('dragend', () => {
          state.draggingConvId = '';
          state.draggingTitle = '';
          document.querySelectorAll('.is-drop-hover, .agy-sg-ungroup-hover').forEach((n) => {
            n.classList.remove('is-drop-hover');
            n.classList.remove('agy-sg-ungroup-hover');
          });
        });
        item.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const title = (item.querySelector('.agy-sg-item-title')?.textContent || '').trim();
          openAssignSubmenu(e.clientX, e.clientY, cid, title);
        });
      });
    }

    function syncNativeRows(sidebarScroll) {
      const groupById = new Map(state.store.groups.map((g) => [g.id, g]));
      const rows = getNativeSidebarRows(sidebarScroll);
      let titlesDirty = false;
      if (!state.store.titles || typeof state.store.titles !== 'object') state.store.titles = {};

      for (const { row, convId } of rows) {
        row.setAttribute('data-agy-sg-native-id', convId);

        const harvested = extractTitleAndTimeFromRow(row);
        if (harvested.title) {
          state.domMeta[convId] = harvested;
          if (state.store.assignments[convId] && state.store.titles[convId] !== harvested.title) {
            state.store.titles[convId] = harvested.title;
            titlesDirty = true;
          }
        }

        if (!row.dataset.agySgBound) {
          row.dataset.agySgBound = '1';
          row.setAttribute('draggable', 'true');
          row.addEventListener('dragstart', (e) => {
            state.draggingGroupId = '';
            state.draggingConvId = convId;
            state.draggingTitle = resolveConvTitle(convId) || extractTitleAndTimeFromRow(row).title || '';
            if (e.dataTransfer) {
              e.dataTransfer.setData('text/plain', convId);
              e.dataTransfer.setData('text/agy-conv-id', convId);
              e.dataTransfer.effectAllowed = 'move';
            }
          });
          row.addEventListener('dragend', () => {
            state.draggingConvId = '';
            state.draggingTitle = '';
            document.querySelectorAll('.is-drop-hover, .agy-sg-ungroup-hover').forEach((n) => {
              n.classList.remove('is-drop-hover');
              n.classList.remove('agy-sg-ungroup-hover');
            });
          });
          row.addEventListener('contextmenu', (e) => {
            const title = resolveConvTitle(convId) || extractTitleAndTimeFromRow(row).title || '';
            state.lastRightClicked = { convId, title, x: e.clientX, y: e.clientY };
            state.rightClickAt = Date.now();
            setTimeout(() => tryInjectIntoNativeMenus(), 50);
            setTimeout(() => tryInjectIntoNativeMenus(), 160);
          });
        }

        // Assigned conversations ALWAYS stay in their own group (whether idle or running)
        const gid = state.store.assignments[convId];
        const grp = gid ? groupById.get(gid) : null;
        if (grp) {
          row.classList.add('agy-sg-hidden-native');
        } else {
          row.classList.remove('agy-sg-hidden-native');
        }
      }

      if (titlesDirty) {
        ipcRenderer.invoke('agy-sidebar-groups:save', state.store).catch(() => {});
      }
    }

    function openGroupManageMenu(x, y, group) {
      closeFloatingMenu();
      const menu = document.createElement('div');
      menu.id = IDS.menu;
      menu.style.left = Math.min(x, window.innerWidth - 200) + 'px';
      menu.style.top = Math.min(y, window.innerHeight - 160) + 'px';
      menu.innerHTML = `
        <div class="agy-sg-m-title">分组：${escapeHtml(group.name)}</div>
        <div class="agy-sg-m-item" data-act="rename"><span>重命名分组</span></div>
        <div class="agy-sg-m-item" data-act="new"><span>+ 新建分组</span></div>
        <div class="agy-sg-native-sep"></div>
        <div class="agy-sg-m-item is-danger" data-act="delete"><span>删除分组</span></div>
      `;
      menu.querySelector('[data-act="rename"]').addEventListener('click', () => { closeFloatingMenu(); renameGroupFlow(group); });
      menu.querySelector('[data-act="new"]').addEventListener('click', () => { closeFloatingMenu(); createGroupFlow('', ''); });
      menu.querySelector('[data-act="delete"]').addEventListener('click', () => { closeFloatingMenu(); deleteGroup(group.id); });
      document.body.appendChild(menu);
    }

    function openAssignSubmenu(x, y, convId, convTitle) {
      closeFloatingMenu();
      const curGid = state.store.assignments[convId] || '';
      const menu = document.createElement('div');
      menu.id = IDS.menu;
      menu.style.left = Math.min(x, Math.max(8, window.innerWidth - 220)) + 'px';
      menu.style.top = Math.min(y, Math.max(8, window.innerHeight - 280)) + 'px';

      let html = `<div class="agy-sg-m-title">移入分组${convTitle ? ' · ' + escapeHtml(convTitle) : ''}</div>`;
      if (state.store.groups.length === 0) {
        html += `<div class="agy-sg-m-title" style="opacity:0.7;">暂无分组</div>`;
      } else {
        for (const g of state.store.groups) {
          const checked = curGid === g.id;
          html += `<div class="agy-sg-m-item" data-gid="${escapeHtml(g.id)}"><span>${escapeHtml(g.name)}</span>${checked ? '<span class="agy-sg-m-check">✓</span>' : ''}</div>`;
        }
      }
      if (curGid) {
        html += `<div class="agy-sg-native-sep"></div><div class="agy-sg-m-item" data-act="remove"><span>移出当前分组</span></div>`;
      }
      html += `<div class="agy-sg-native-sep"></div><div class="agy-sg-m-item" data-act="new"><span>+ 新建分组并移入</span></div>`;
      menu.innerHTML = html;

      menu.querySelectorAll('[data-gid]').forEach((it) => {
        it.addEventListener('click', (e) => {
          e.stopPropagation();
          assignConversation(convId, it.getAttribute('data-gid'), convTitle);
          closeFloatingMenu();
        });
      });
      const rmBtn = menu.querySelector('[data-act="remove"]');
      if (rmBtn) rmBtn.addEventListener('click', (e) => { e.stopPropagation(); assignConversation(convId, ''); closeFloatingMenu(); });
      const newBtn = menu.querySelector('[data-act="new"]');
      if (newBtn) newBtn.addEventListener('click', (e) => { e.stopPropagation(); closeFloatingMenu(); createGroupFlow(convId, convTitle); });
      document.body.appendChild(menu);
    }

    function findMenuSectionHost(pop, anchorRegex) {
      // Find the direct child of pop (or inner list) matching anchorRegex (e.g. "高级" / "Advanced") so we insert cleanly BEFORE it without clipping the bottom border
      const els = Array.from(pop.querySelectorAll('button, [role="menuitem"], div')).filter(isVisibleEl);
      for (const el of els) {
        const txt = (el.textContent || '').trim();
        if (txt.length <= 24 && anchorRegex.test(txt)) {
          // Walk up to a direct child of pop or of pop's primary flex column container
          let cur = el;
          while (cur && cur.parentElement && cur.parentElement !== pop) {
            const p = cur.parentElement;
            const r = cur.getBoundingClientRect();
            const pr = p.getBoundingClientRect();
            if (r.height <= 46 && pr.height > 80) {
              return { parent: p, beforeEl: cur };
            }
            cur = p;
          }
          if (cur && cur.parentElement) return { parent: cur.parentElement, beforeEl: cur };
        }
      }
      return null;
    }

    function tryInjectIntoNativeMenus() {
      const popups = Array.from(document.querySelectorAll('[role="menu"], [role="dialog"], [data-radix-menu-content], [data-radix-popper-content-wrapper] > div')).filter(isVisibleEl);
      for (const pop of popups) {
        if (pop.id === IDS.menu || pop.closest(`#${IDS.menu}`) || pop.closest(`#${IDS.modal}`)) continue;
        const text = (pop.textContent || '').trim();

        // 1. "自定义侧边栏" main popover ONLY (skip submenus like "项目 / 状态 / 无")
        const isCustomizeMain = /分组方式|Group By/i.test(text) && /排序方式|Sort By|仅已归档|Archived Only|高级|Advanced/i.test(text);
        if (isCustomizeMain && !pop.querySelector('[data-agy-sg-new-item]')) {
          const item = document.createElement('div');
          item.className = 'agy-sg-native-item';
          item.setAttribute('role', 'menuitem');
          item.setAttribute('data-agy-sg-new-item', '1');
          item.innerHTML = '<span>+ 新建分组</span>';
          item.addEventListener('click', (e) => {
            e.stopPropagation();
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            setTimeout(() => createGroupFlow('', ''), 40);
          });

          // Insert cleanly right ABOVE "高级 / Advanced" so the bottom of the popover is never clipped
          const advAnchor = findMenuSectionHost(pop, /^(高级|Advanced)$/);
          if (advAnchor && advAnchor.parent && advAnchor.beforeEl) {
            const sep = document.createElement('div');
            sep.className = 'agy-sg-native-sep';
            advAnchor.parent.insertBefore(sep, advAnchor.beforeEl);
            advAnchor.parent.insertBefore(item, advAnchor.beforeEl);
          } else {
            const sep = document.createElement('div');
            sep.className = 'agy-sg-native-sep';
            item.style.marginBottom = '4px';
            pop.appendChild(sep);
            pop.appendChild(item);
          }
        }

        // 2. Conversation right-click menu -> add "移入分组 ▸"
        if (state.lastRightClicked && Date.now() - state.rightClickAt < 1500 && !pop.querySelector('[data-agy-sg-move-item]')) {
          if (/置顶|归档|重命名|删除|Pin|Archive|Rename|Delete/i.test(text) && !isCustomizeMain) {
            const ctx = { ...state.lastRightClicked };
            const curGid = state.store.assignments[ctx.convId];
            const curGrp = state.store.groups.find((g) => g.id === curGid);
            const sep = document.createElement('div');
            sep.className = 'agy-sg-native-sep';
            const item = document.createElement('div');
            item.className = 'agy-sg-native-item';
            item.setAttribute('role', 'menuitem');
            item.setAttribute('data-agy-sg-move-item', '1');
            item.style.marginBottom = '3px';
            item.innerHTML = `<span>移入分组${curGrp ? ` (${escapeHtml(curGrp.name)})` : ''}</span><span style="opacity:0.6;">▸</span>`;
            item.addEventListener('click', (e) => {
              e.stopPropagation();
              const rect = item.getBoundingClientRect();
              document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
              setTimeout(() => openAssignSubmenu(rect.right + 4, rect.top, ctx.convId, ctx.title), 30);
            });
            pop.appendChild(sep);
            pop.appendChild(item);
          }
        }
      }
    }

    function renderAll() {
      injectStyles();
      const sidebarScroll = findSidebarScrollContainer();
      if (!sidebarScroll) return;
      bindNativeDropToUngroup(sidebarScroll);
      syncNativeRows(sidebarScroll);
      renderFolders(sidebarScroll);
    }

    async function refreshMeta(force = false) {
      try {
        const meta = await ipcRenderer.invoke('agy-sidebar-groups:meta', force);
        if (meta && meta.conversations) state.meta = meta;
      } catch {}
      renderAll();
    }

    async function init() {
      injectStyles();
      try {
        const loaded = await ipcRenderer.invoke('agy-sidebar-groups:load');
        if (loaded) state.store = loaded;
      } catch {}
      await refreshMeta(true);

      document.addEventListener('click', (e) => {
        const m = document.getElementById(IDS.menu);
        if (m && !m.contains(e.target)) closeFloatingMenu();
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeFloatingMenu();
      });

      let timer = null;
      const mo = new MutationObserver(() => {
        tryInjectIntoNativeMenus();
        if (timer) return;
        timer = setTimeout(() => {
          timer = null;
          renderAll();
        }, 240);
      });
      if (document.body) {
        mo.observe(document.body, { childList: true, subtree: true });
      }

      setInterval(() => {
        if (document.hidden) return;
        refreshMeta(false);
      }, 3500);
    }

    if (document.readyState === 'loading') {
      window.addEventListener('DOMContentLoaded', () => setTimeout(init, 700), { once: true });
    } else {
      setTimeout(init, 700);
    }
  } catch (err) {
    try { console.error('[AGY-Sidebar-Groups] preload error:', err); } catch {}
  }
})();
// ===== AGY_SIDEBAR_GROUPS_END =====
