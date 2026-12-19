// ===== AGY_SIDEBAR_GROUPS_BEGIN =====
(function () {
  try {
    if (typeof window === 'undefined' || window.__AGY_SIDEBAR_GROUPS_PRELOAD__) return;
    window.__AGY_SIDEBAR_GROUPS_PRELOAD__ = true;

    const electron = require('electron');
    const ipcRenderer = electron && electron.ipcRenderer;
    if (!ipcRenderer) return;

    const origInvoke = ipcRenderer.invoke.bind(ipcRenderer);

    const IDS = {
      style: 'agy-sg-style',
      hideStyle: 'agy-sg-hide-style',
      svgDefs: 'agy-sg-svg-defs',
      container: 'agy-sg-folders',
      ghost: 'agy-sg-drag-ghost',
      menu: 'agy-sg-ctx-menu',
      modal: 'agy-sg-modal'
    };

    const MAX_VISIBLE_PER_GROUP = 5;
    const DRAG_THRESHOLD_PX = 4;
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const URL_UUID_RE = /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
    const ROW_SELECTOR = '[data-cascade-id], [data-conversation-id], a[href*="/c/"]';
    const REL_TIME_RE = /^(\d+\s*[smhdw]|刚刚|刚才|刚刚更新|\d+\s*(秒|分钟|小时|天|周|个月)前?|\d+mo)$/i;

    const state = {
      store: { version: 2, groups: [], assignments: {}, titles: {} },
      meta: { conversations: {} },
      domMeta: {},
      localReadAt: new Map(),
      expandedOverflowGroups: new Set(),
      // Unified pointer drag state (zero reliance on flaky HTML5 DnD)
      drag: {
        active: false,
        pending: false,
        kind: '', // 'conv' | 'group'
        convId: '',
        title: '',
        groupId: '',
        sourceEl: null,
        ghostEl: null,
        startX: 0,
        startY: 0,
        lastX: 0,
        lastY: 0,
        grabOffsetX: 16,
        grabOffsetY: 16,
        width: 224,
        height: 32,
        pointerId: null,
        autoScrollRaf: 0,
        targetKind: '', // 'group' | 'ungroup' | 'reorder' | ''
        targetGroupId: '',
        targetEl: null
      },
      suppressClickUntil: 0,
      lastRightClicked: null,
      rightClickAt: 0,
      lastRenderedHtml: '__init__',
      lastHideCss: '__init__',
      lastMetaSig: '',
      cachedSidebar: null,
      isMutatingOwnDom: false
    };

    function toElement(node) {
      if (!node) return null;
      return node.nodeType === 1 ? node : (node.parentElement || null);
    }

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

    function buildMoveToGroupSubmenu(convId) {
      const curGid = state.store.assignments[convId] || '';
      const curGrp = state.store.groups.find((g) => g.id === curGid) || null;
      const submenu = [];
      for (const g of state.store.groups) {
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
      submenu.push({ id: '__agy_sg_new__', label: '新建分区...' });
      return { id: '__agy_sg_submenu__', label: '移至分区', type: 'submenu', submenu };
    }

    function handleContextMenuAction(actionId, convId, convTitle) {
      if (actionId.startsWith('__agy_sg_move__:')) {
        assignConversation(convId, actionId.slice('__agy_sg_move__:'.length), convTitle);
      } else if (actionId === '__agy_sg_remove__') {
        assignConversation(convId, '');
      } else if (actionId === '__agy_sg_new__') {
        createGroupFlow(convId, convTitle);
      } else if (actionId === '__agy_sg_rename_conv__') {
        openNameDialog('重命名对话', convTitle || resolveConvTitle(convId), async (newTitle) => {
          const res = await origInvoke('agy-sidebar-groups:update-conv', convId, { title: newTitle });
          if (res && res.ok) {
            if (!state.store.titles) state.store.titles = {};
            state.store.titles[convId] = newTitle;
            if (state.meta.conversations[convId]) state.meta.conversations[convId].title = newTitle;
            await persistStore();
            await refreshMeta(true);
          }
        });
      } else if (actionId === '__agy_sg_pin_conv__') {
        const curPinned = Boolean(state.meta.conversations[convId] && state.meta.conversations[convId].pinned);
        origInvoke('agy-sidebar-groups:update-conv', convId, { pinned: !curPinned }).then(() => refreshMeta(true));
      } else if (actionId === '__agy_sg_archive_conv__') {
        archiveSingleConversation(convId);
      } else if (actionId === '__agy_sg_delete_conv__') {
        openConfirmDialog('永久删除对话', `确定要永久删除「${convTitle || resolveConvTitle(convId) || convId.slice(0, 8)}」吗？此操作无法撤销。`, async () => {
          await origInvoke('agy-sidebar-groups:delete-conv', convId);
          delete state.store.assignments[convId];
          if (state.store.titles) delete state.store.titles[convId];
          await persistStore();
          await refreshMeta(true);
        });
      }
    }

    async function showNativeGroupItemContextMenu(convId, convTitle) {
      const cInfo = (state.meta && state.meta.conversations && state.meta.conversations[convId]) || {};
      const items = [
        { id: '__agy_sg_rename_conv__', label: '重命名' },
        { id: '__agy_sg_pin_conv__', label: cInfo.pinned ? '取消置顶' : '置顶' },
        { type: 'separator' },
        buildMoveToGroupSubmenu(convId),
        { type: 'separator' },
        { id: '__agy_sg_archive_conv__', label: '归档' },
        { id: '__agy_sg_delete_conv__', label: '永久删除' }
      ];
      try {
        const picked = await origInvoke('window:show-context-menu', items);
        if (typeof picked === 'string' && picked.startsWith('__agy_sg_')) {
          handleContextMenuAction(picked, convId, convTitle);
        }
      } catch {
        openAssignSubmenu(window.innerWidth / 2, window.innerHeight / 2, convId, convTitle);
      }
    }

    function injectStyles() {
      ensureSharedSvgDefs();
      if (document.getElementById(IDS.style)) return;
      const style = document.createElement('style');
      style.id = IDS.style;
      style.textContent = `
#${IDS.container} {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 4px 8px 8px;
  flex: 0 0 auto;
  flex-shrink: 0;
  width: 100%;
  box-sizing: border-box;
  max-height: none;
  overflow: visible;
  position: relative;
  z-index: 2;
  font-family: inherit;
  user-select: none;
  -webkit-app-region: no-drag;
}
#${IDS.container}.is-empty {
  display: none;
}
.agy-sg-section {
  display: flex;
  flex-direction: column;
  border-radius: 8px;
  padding-bottom: 2px;
  transition: background 0.12s ease, outline-color 0.12s ease;
}
.agy-sg-section.is-drop-hover {
  background: rgba(69, 117, 180, 0.22);
  outline: 1.5px solid rgba(69, 117, 180, 0.85);
}
.agy-sg-section.is-group-drop-before {
  box-shadow: inset 0 2px 0 0 #4575B4;
}
.agy-sg-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  font-family: inherit;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--muted-foreground, #9ca3af);
  cursor: pointer;
}
.agy-sg-header:hover {
  color: var(--foreground, #e5e7eb);
}
.agy-sg-header-left {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}
.agy-sg-header-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agy-sg-chevron {
  width: 13px;
  height: 13px;
  flex-shrink: 0;
  opacity: 0.78;
  transition: transform 0.15s ease;
}
.agy-sg-section.is-collapsed .agy-sg-chevron {
  transform: rotate(-90deg);
}
.agy-sg-header-more {
  display: none;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: 5px;
  border: none;
  background: transparent;
  color: var(--muted-foreground, #8e929b);
  cursor: pointer;
  padding: 0;
  font-size: 14px;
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
.agy-sg-item.is-unread,
.agy-sg-item.is-waiting {
  color: var(--foreground, #ffffff);
  font-weight: 500;
}
.agy-sg-unread-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: #3B82F6;
  flex-shrink: 0;
}
.agy-sg-waiting-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: #F59E0B;
  flex-shrink: 0;
  animation: agySgWaitPulse 1.6s ease-in-out infinite;
}
@keyframes agySgWaitPulse {
  0%, 100% { transform: scale(0.92); opacity: 0.85; }
  50% { transform: scale(1.15); opacity: 1; }
}
.agy-sg-pin-ico {
  display: block;
  width: 12px;
  height: 12px;
  color: var(--muted-foreground, #8e929b);
  opacity: 0.85;
  flex-shrink: 0;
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
  gap: 4px;
  flex-shrink: 0;
}
.agy-sg-item-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}
.agy-sg-item-actions {
  display: none;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.agy-sg-item:hover .agy-sg-item-status {
  display: none;
}
.agy-sg-item:hover .agy-sg-item-actions {
  display: inline-flex;
}
.agy-sg-item-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 5px;
  background: transparent;
  color: var(--muted-foreground, #9ca3af);
  cursor: pointer;
  flex-shrink: 0;
  transition: background 0.12s ease, color 0.12s ease;
}
.agy-sg-item-action svg {
  width: 15px;
  height: 15px;
  display: block;
}
.agy-sg-item-action:hover {
  color: var(--foreground, #f3f4f6);
  background: color-mix(in srgb, var(--foreground, #fff) 10%, transparent);
}
.agy-sg-item-time {
  font-size: 11.5px;
  color: var(--muted-foreground, #8e929b);
  font-variant-numeric: tabular-nums;
}
.agy-sg-spinner {
  display: block;
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  animation: agySgSpin 1.45s linear infinite;
}
.agy-sg-spinner-arc {
  animation: agySgGeminiDash 1.45s ease-in-out infinite;
}
.agy-sg-native-spin-hidden {
  display: none !important;
}
.agy-sg-native-gemini-wrap {
  display: none;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  pointer-events: none;
}
.agy-sg-native-spin-hidden + .agy-sg-native-gemini-wrap {
  display: inline-flex;
}
.agy-sg-draggable-row:hover .agy-sg-native-gemini-wrap {
  display: none !important;
}
@keyframes agySgSpin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
@keyframes agySgGeminiDash {
  0% { stroke-dasharray: 6 54; stroke-dashoffset: 0; }
  50% { stroke-dasharray: 36 24; stroke-dashoffset: -14; }
  100% { stroke-dasharray: 6 54; stroke-dashoffset: -53.4; }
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
  padding: 6px 8px;
  font-size: 11.5px;
  color: var(--muted-foreground, #71717a);
  opacity: 0.72;
}
.agy-sg-draggable-row {
  user-select: none !important;
  -webkit-user-select: none !important;
}
.agy-sg-ungroup-hover {
  outline: 1.5px dashed rgba(156, 163, 175, 0.72) !important;
  outline-offset: -2px;
  background: color-mix(in srgb, var(--foreground, #fff) 4%, transparent) !important;
}
.agy-sg-dragging-source {
  opacity: 0.28 !important;
}
#${IDS.ghost} {
  position: fixed;
  left: 0;
  top: 0;
  z-index: 2147483647;
  pointer-events: none;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 8px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--popover, #24262d) 94%, transparent);
  color: var(--foreground, #f3f4f6);
  border: 1px solid rgba(69, 117, 180, 0.72);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.52);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.3;
  white-space: nowrap;
  overflow: hidden;
  will-change: transform;
  contain: layout style;
}
#${IDS.ghost}.is-group-ghost {
  font-size: 13.5px;
  font-weight: 500;
}
#${IDS.ghost} .agy-sg-ghost-title {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#${IDS.ghost} .agy-sg-ghost-tag {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: rgba(69, 117, 180, 0.36);
  color: #dbeafe;
  flex-shrink: 0;
}
body.agy-sg-dragging-body {
  user-select: none !important;
  cursor: grabbing !important;
}
.agy-sg-native-sep {
  height: 1px;
  margin: 4px 0;
  background: color-mix(in srgb, var(--foreground, #fff) 10%, transparent);
}
.agy-sg-customize-item {
  display: flex;
  align-items: center;
  width: 100%;
  box-sizing: border-box;
  border-radius: 6px;
  font-family: inherit;
  color: var(--foreground, #e5e7eb);
  cursor: pointer;
  user-select: none;
  transition: background 0.12s ease;
}
.agy-sg-customize-item:hover {
  background: color-mix(in srgb, var(--foreground, #fff) 9%, transparent);
}
#${IDS.menu} {
  position: fixed;
  z-index: 2147483640;
  min-width: 184px;
  max-width: 244px;
  padding: 6px;
  border-radius: 12px;
  background: var(--popover, #1f2024);
  color: var(--popover-foreground, #e5e7eb);
  border: 1px solid color-mix(in srgb, var(--foreground, #fff) 11%, transparent);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.52);
  font-family: inherit;
  font-size: 13px;
  line-height: 1.35;
  user-select: none;
}
#${IDS.menu} .agy-sg-m-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 10px;
  border-radius: 8px;
  cursor: pointer;
  color: var(--foreground, #e5e7eb);
}
#${IDS.menu} .agy-sg-m-item:hover {
  background: color-mix(in srgb, var(--foreground, #fff) 8%, transparent);
}
#${IDS.menu} .agy-sg-m-left {
  display: inline-flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
}
#${IDS.menu} .agy-sg-m-ico {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  opacity: 0.85;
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
  width: 308px;
  padding: 15px 16px;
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
#${IDS.modal} .agy-sg-dialog-desc {
  font-size: 12.5px;
  color: var(--muted-foreground, #9ca3af);
  line-height: 1.5;
  margin-bottom: 12px;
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
#${IDS.modal} .agy-sg-btn.is-danger {
  background: #D73027;
  border-color: #D73027;
  color: #ffffff;
}
`;
      (document.head || document.documentElement).appendChild(style);
      ensureSharedSvgDefs();
    }

    function ensureSharedSvgDefs() {
      if (document.getElementById(IDS.svgDefs)) return;
      const svgNS = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(svgNS, 'svg');
      svg.id = IDS.svgDefs;
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('width', '0');
      svg.setAttribute('height', '0');
      svg.style.cssText = 'position:fixed;width:0;height:0;opacity:0;pointer-events:none;overflow:hidden;';
      svg.innerHTML = `<defs><linearGradient id="agy-sg-gemini-grad" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#3B82F6"/><stop offset="52%" stop-color="#8B5CF6"/><stop offset="100%" stop-color="#06B6D4"/></linearGradient></defs>`;
      state.isMutatingOwnDom = true;
      try {
        (document.body || document.documentElement).appendChild(svg);
      } finally {
        state.isMutatingOwnDom = false;
      }
    }

    async function persistStore() {
      try {
        const saved = await origInvoke('agy-sidebar-groups:save', state.store);
        if (saved) state.store = saved;
      } catch {}
      renderAll(true);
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
          <input class="agy-sg-input" type="text" maxlength="32" placeholder="输入名称..." value="${escapeHtml(initialValue || '')}" />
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

    function openConfirmDialog(title, desc, onConfirm) {
      const old = document.getElementById(IDS.modal);
      if (old) old.remove();
      const overlay = document.createElement('div');
      overlay.id = IDS.modal;
      overlay.innerHTML = `
        <div class="agy-sg-dialog">
          <div class="agy-sg-dialog-title">${escapeHtml(title)}</div>
          <div class="agy-sg-dialog-desc">${escapeHtml(desc)}</div>
          <div class="agy-sg-actions">
            <button type="button" class="agy-sg-btn" data-act="cancel">取消</button>
            <button type="button" class="agy-sg-btn is-danger" data-act="ok">确定</button>
          </div>
        </div>
      `;
      const finish = (ok) => {
        overlay.remove();
        if (ok) onConfirm();
      };
      overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(false); });
      overlay.querySelector('[data-act="cancel"]').addEventListener('click', () => finish(false));
      overlay.querySelector('[data-act="ok"]').addEventListener('click', () => finish(true));
      document.body.appendChild(overlay);
    }

    function createGroupFlow(assignConvId, explicitTitle) {
      openNameDialog('新建分区', '', (name) => {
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
      openNameDialog('重命名分区', group.name, (name) => {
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

    async function archiveSingleConversation(convId) {
      const cid = String(convId || '').trim().toLowerCase();
      if (!UUID_RE.test(cid)) return;
      if (!state.meta.conversations) state.meta.conversations = {};
      const prev = state.meta.conversations[cid] ? { ...state.meta.conversations[cid] } : null;
      state.meta.conversations[cid] = { ...(prev || { id: cid }), archived: true };
      renderAll(true);
      try {
        const res = await origInvoke('agy-sidebar-groups:update-conv', cid, { archived: true });
        if (!res || !res.ok) {
          if (prev) state.meta.conversations[cid] = prev;
          else delete state.meta.conversations[cid];
          renderAll(true);
          return;
        }
        await refreshMeta(true);
      } catch {
        if (prev) state.meta.conversations[cid] = prev;
        else delete state.meta.conversations[cid];
        renderAll(true);
      }
    }

    async function archiveGroupConversations(group) {
      const cids = Object.entries(state.store.assignments)
        .filter(([, gid]) => gid === group.id)
        .map(([cid]) => cid);
      if (cids.length === 0) return;
      openConfirmDialog('归档聊天', `确定要将分区「${group.name}」内的 ${cids.length} 条对话全部归档吗？`, async () => {
        if (!state.meta.conversations) state.meta.conversations = {};
        for (const cid of cids) {
          state.meta.conversations[cid] = { ...(state.meta.conversations[cid] || { id: cid }), archived: true };
        }
        renderAll(true);
        await Promise.all(cids.map((cid) => origInvoke('agy-sidebar-groups:update-conv', cid, { archived: true }).catch(() => null)));
        await refreshMeta(true);
      });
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
      return items.sort((a, b) => {
        const aActive = Boolean(a.isRunning || a.isWaiting);
        const bActive = Boolean(b.isRunning || b.isWaiting);
        if (aActive !== bActive) {
          return aActive ? -1 : 1;
        }
        if (Boolean(a.isPinned) !== Boolean(b.isPinned)) {
          return a.isPinned ? -1 : 1;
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

    function clickNativeRowByConvId(cid) {
      const sidebar = findSidebarScrollContainer();
      const scope = sidebar || document;
      const candidates = Array.from(scope.querySelectorAll(
        `[data-agy-sg-native-id="${cid}"], [data-cascade-id="${cid}" i], [data-conversation-id="${cid}" i], a[href*="/c/${cid}" i]`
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

      // Optimistically mark as read immediately so the unread blue dot disappears with 0ms delay
      state.localReadAt.set(cid, Date.now());
      if (state.meta && state.meta.conversations && state.meta.conversations[cid]) {
        state.meta.conversations[cid].isUnread = false;
      }
      if (state.domMeta[cid]) {
        state.domMeta[cid].isUnreadDom = false;
      }

      const box = document.getElementById(IDS.container);
      if (box) {
        box.querySelectorAll('.agy-sg-item.is-current').forEach((n) => n.classList.remove('is-current'));
        const clicked = box.querySelector(`.agy-sg-item[data-conv-id="${cid}"]`);
        if (clicked) {
          clicked.classList.add('is-current');
          clicked.classList.remove('is-unread');
          const dot = clicked.querySelector('.agy-sg-unread-dot');
          if (dot) dot.remove();
        }
      }

      if (clickNativeRowByConvId(cid)) {
        setTimeout(() => renderAll(false), 120);
        return;
      }

      if (tryExpandShowMoreInSidebar()) {
        setTimeout(() => {
          const sidebar = findSidebarScrollContainer();
          if (sidebar) syncNativeRows(sidebar);
          if (!clickNativeRowByConvId(cid)) {
            fallbackUrlNavigate(cid);
          }
          setTimeout(() => renderAll(false), 120);
        }, 160);
        return;
      }

      fallbackUrlNavigate(cid);
    }

    function extractUuidFromEl(el) {
      if (!el) return '';
      const attr = (el.getAttribute('data-agy-sg-native-id') || el.getAttribute('data-cascade-id') || el.getAttribute('data-conversation-id') || '').trim();
      if (attr && UUID_RE.test(attr)) return attr.toLowerCase();
      const href = el.getAttribute('href') || '';
      const m = href.match(URL_UUID_RE);
      if (m) return m[1].toLowerCase();
      return '';
    }

    function findConvRowFromEventTarget(rawTarget) {
      const target = toElement(rawTarget);
      if (!target || typeof target.closest !== 'function') return null;
      const folderItem = target.closest('.agy-sg-item[data-conv-id]');
      if (folderItem) {
        const cid = (folderItem.getAttribute('data-conv-id') || '').trim().toLowerCase();
        if (UUID_RE.test(cid)) {
          const title = (folderItem.querySelector('.agy-sg-item-title')?.textContent || '').trim();
          return { convId: cid, title, fromFolder: true, row: folderItem };
        }
      }
      const el = target.closest('[data-agy-sg-native-id], [data-cascade-id], [data-conversation-id], a[href*="/c/"]');
      if (!el || el.closest(`#${IDS.container}`) || el.getAttribute('data-testid') === 'conversation-view') return null;
      const r = el.getBoundingClientRect();
      if (r.left > 440 || r.width > 440 || r.height > 120) return null;
      const convId = extractUuidFromEl(el);
      if (!convId) return null;
      const title = resolveConvTitle(convId) || extractTitleAndTimeFromRow(el).title || '';
      return { convId, title, fromFolder: false, row: el };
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
      if (state.cachedSidebar && state.cachedSidebar.isConnected) {
        const r = state.cachedSidebar.getBoundingClientRect();
        if (r.width >= 140 && r.height >= 160 && r.left <= 80) {
          return state.cachedSidebar;
        }
      }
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
              state.cachedSidebar = cur;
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
      state.cachedSidebar = candidates[0] || null;
      return state.cachedSidebar;
    }

    function getNativeSidebarRows(sidebar) {
      if (!sidebar) return [];
      const raw = Array.from(sidebar.querySelectorAll(ROW_SELECTOR)).filter((el) => !el.closest(`#${IDS.container}`));
      const byConvId = new Map();

      for (const el of raw) {
        const convId = extractUuidFromEl(el);
        if (!convId) continue;
        if (!el.hasAttribute('data-agy-sg-native-id')) {
          const r = el.getBoundingClientRect();
          if (r.width > 440 || r.height > 110) continue;
        }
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

    // Dynamic CSS attribute rules lock assigned conversations off-screen regardless of React className rewrites (0.0ms flicker!)
    function syncDynamicHideRules(sidebarScroll) {
      if (sidebarScroll && sidebarScroll.getAttribute('data-agy-sg-sidebar') !== '1') {
        state.isMutatingOwnDom = true;
        try { sidebarScroll.setAttribute('data-agy-sg-sidebar', '1'); } finally { state.isMutatingOwnDom = false; }
      }
      let styleEl = document.getElementById(IDS.hideStyle);
      if (!styleEl) {
        styleEl = document.createElement('style');
        styleEl.id = IDS.hideStyle;
        (document.head || document.documentElement).appendChild(styleEl);
      }
      const validGroupIds = new Set(state.store.groups.map((g) => g.id));
      const hiddenIds = Object.entries(state.store.assignments || {})
        .filter(([cid, gid]) => UUID_RE.test(cid) && validGroupIds.has(gid))
        .map(([cid]) => cid.toLowerCase())
        .sort();

      const hideProps = `{
  position: fixed !important;
  left: -9999px !important;
  top: -9999px !important;
  width: 240px !important;
  height: 32px !important;
  opacity: 0 !important;
  overflow: hidden !important;
  pointer-events: none !important;
  margin: 0 !important;
}`;
      const css = hiddenIds.length === 0 ? '' : hiddenIds.map((cid) =>
        `[data-agy-sg-sidebar="1"] [data-agy-sg-slot-id="${cid}" i],
[data-agy-sg-sidebar="1"] [data-cascade-id="${cid}" i],
[data-agy-sg-sidebar="1"] [data-conversation-id="${cid}" i],
[data-agy-sg-sidebar="1"] a[href*="/c/${cid}" i],
[data-agy-sg-sidebar="1"] div.w-full.h-full:has(> [data-cascade-id="${cid}" i]),
[data-agy-sg-sidebar="1"] div.w-full.h-full:has(> div > [data-cascade-id="${cid}" i]),
[data-agy-sg-sidebar="1"] li:has(> [data-cascade-id="${cid}" i]),
[data-agy-sg-sidebar="1"] li:has(> div [data-cascade-id="${cid}" i]),
[data-agy-sg-sidebar="1"] li:has(> [data-conversation-id="${cid}" i]),
[data-agy-sg-sidebar="1"] li:has(> a[href*="/c/${cid}" i]) ${hideProps}`
      ).join('\n');

      if (state.lastHideCss === css) return;
      state.lastHideCss = css;
      state.isMutatingOwnDom = true;
      try {
        styleEl.textContent = css;
      } finally {
        state.isMutatingOwnDom = false;
      }
    }

    // ---- Pure Coordinate-Based Pointer Drag Engine (100% immune to HTML5 DnD quirks) ----
    function pointInRect(x, y, rect, pad = 2) {
      return x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad;
    }

    function hitTestPointerDrop(x, y, kind, convId, groupId, assignments) {
      const box = document.getElementById(IDS.container);
      let boxRect = null;
      if (box && isVisibleEl(box)) {
        boxRect = box.getBoundingClientRect();
        const secs = Array.from(box.querySelectorAll('.agy-sg-section[data-group-id]'));
        for (const sec of secs) {
          const r = sec.getBoundingClientRect();
          if (pointInRect(x, y, r, 3)) {
            const gid = sec.getAttribute('data-group-id');
            if (kind === 'group') {
              return gid !== groupId ? { targetKind: 'reorder', targetGroupId: gid, targetEl: sec } : { targetKind: '', targetGroupId: '', targetEl: null };
            }
            return { targetKind: 'group', targetGroupId: gid, targetEl: sec };
          }
        }
      }
      if (kind === 'conv' && convId && assignments && assignments[convId]) {
        const sb = (state.cachedSidebar && state.cachedSidebar.isConnected) ? state.cachedSidebar : findSidebarScrollContainer();
        if (sb) {
          const r = sb.getBoundingClientRect();
          const minUngroupY = boxRect ? (boxRect.bottom + 2) : (r.top - 4);
          if (x >= Math.max(0, r.left - 8) && x <= r.right + 16 && y >= minUngroupY && y <= Math.max(r.bottom + 40, window.innerHeight)) {
            const ungroupTargetEl = (box && box.parentElement === sb && box.nextElementSibling) ? box.nextElementSibling : sb;
            return { targetKind: 'ungroup', targetGroupId: '', targetEl: ungroupTargetEl };
          }
        }
      }
      return { targetKind: '', targetGroupId: '', targetEl: null };
    }

    function computeGhostPosition(clientX, clientY, grabOffsetX, grabOffsetY, width, height, viewportW, viewportH) {
      const w = Math.max(80, Number(width) || 224);
      const h = Math.max(24, Number(height) || 32);
      const rawX = clientX - grabOffsetX;
      const rawY = clientY - grabOffsetY;
      const gx = Math.round(Math.max(-w + 24, Math.min(rawX, Math.max(0, viewportW - 24))));
      const gy = Math.round(Math.max(0, Math.min(rawY, Math.max(0, viewportH - h))));
      return { gx, gy };
    }

    function ensureGhostElement() {
      let ghost = state.drag.ghostEl && state.drag.ghostEl.isConnected ? state.drag.ghostEl : document.getElementById(IDS.ghost);
      if (!ghost) {
        ghost = document.createElement('div');
        ghost.id = IDS.ghost;
        document.body.appendChild(ghost);
      }
      state.drag.ghostEl = ghost;
      ghost.classList.toggle('is-group-ghost', state.drag.kind === 'group');
      ghost.style.width = Math.round(state.drag.width) + 'px';
      ghost.style.height = Math.round(state.drag.height) + 'px';
      return ghost;
    }

    function updateGhost(x, y, text, badgeText) {
      const ghost = ensureGhostElement();
      const { gx, gy } = computeGhostPosition(
        x,
        y,
        state.drag.grabOffsetX,
        state.drag.grabOffsetY,
        state.drag.width,
        state.drag.height,
        window.innerWidth,
        window.innerHeight
      );
      ghost.style.transform = `translate3d(${gx}px, ${gy}px, 0)`;
      const nextSig = `${text}\u0000${badgeText}`;
      if (ghost.dataset.sig !== nextSig) {
        ghost.dataset.sig = nextSig;
        ghost.innerHTML = `<span class="agy-sg-ghost-title">${escapeHtml(text)}</span>${badgeText ? `<span class="agy-sg-ghost-tag">${escapeHtml(badgeText)}</span>` : ''}`;
      }
    }

    function stopAutoScrollLoop() {
      if (state.drag.autoScrollRaf) {
        try { cancelAnimationFrame(state.drag.autoScrollRaf); } catch {}
        state.drag.autoScrollRaf = 0;
      }
    }

    function applyDropTargetAt(x, y) {
      const hit = hitTestPointerDrop(x, y, state.drag.kind, state.drag.convId, state.drag.groupId, state.store.assignments);
      if (state.drag.targetEl !== hit.targetEl || state.drag.targetKind !== hit.targetKind) {
        if (state.drag.targetEl) {
          state.drag.targetEl.classList.remove('is-drop-hover');
          state.drag.targetEl.classList.remove('is-group-drop-before');
          state.drag.targetEl.classList.remove('agy-sg-ungroup-hover');
        }
        state.drag.targetEl = hit.targetEl;
        state.drag.targetKind = hit.targetKind;
        state.drag.targetGroupId = hit.targetGroupId;
        if (hit.targetEl) {
          if (hit.targetKind === 'group') hit.targetEl.classList.add('is-drop-hover');
          else if (hit.targetKind === 'reorder') hit.targetEl.classList.add('is-group-drop-before');
          else if (hit.targetKind === 'ungroup') hit.targetEl.classList.add('agy-sg-ungroup-hover');
        }
      }
      let badge = '';
      if (hit.targetKind === 'group') {
        const grp = state.store.groups.find((g) => g.id === hit.targetGroupId);
        badge = grp ? `→ ${grp.name}` : '';
      } else if (hit.targetKind === 'ungroup') {
        badge = '移出分区';
      } else if (hit.targetKind === 'reorder') {
        badge = '调整顺序';
      }
      updateGhost(x, y, state.drag.title, badge);
    }

    function startAutoScrollLoop() {
      if (state.drag.autoScrollRaf) return;
      const step = () => {
        if (!state.drag.active) {
          state.drag.autoScrollRaf = 0;
          return;
        }
        const sb = (state.cachedSidebar && state.cachedSidebar.isConnected) ? state.cachedSidebar : findSidebarScrollContainer();
        if (sb) {
          const sbr = sb.getBoundingClientRect();
          const x = state.drag.lastX;
          const y = state.drag.lastY;
          if (x >= sbr.left - 8 && x <= sbr.right + 16) {
            const edge = 38;
            let delta = 0;
            if (y < sbr.top + edge) {
              const ratio = Math.min(1, Math.max(0.15, (sbr.top + edge - y) / edge));
              delta = -Math.round(3 + ratio * 11);
            } else if (y > sbr.bottom - edge) {
              const ratio = Math.min(1, Math.max(0.15, (y - (sbr.bottom - edge)) / edge));
              delta = Math.round(3 + ratio * 11);
            }
            if (delta !== 0) {
              const before = sb.scrollTop;
              sb.scrollTop = Math.max(0, before + delta);
              if (sb.scrollTop !== before) {
                applyDropTargetAt(x, y);
              }
            }
          }
        }
        state.drag.autoScrollRaf = requestAnimationFrame(step);
      };
      state.drag.autoScrollRaf = requestAnimationFrame(step);
    }

    function clearPointerDragVisuals() {
      stopAutoScrollLoop();
      const ghost = state.drag.ghostEl || document.getElementById(IDS.ghost);
      if (ghost) ghost.remove();
      state.drag.ghostEl = null;
      if (state.drag.sourceEl) {
        state.drag.sourceEl.classList.remove('agy-sg-dragging-source');
      }
      document.body.classList.remove('agy-sg-dragging-body');
      if (state.drag.targetEl) {
        state.drag.targetEl.classList.remove('is-drop-hover');
        state.drag.targetEl.classList.remove('is-group-drop-before');
        state.drag.targetEl.classList.remove('agy-sg-ungroup-hover');
      }
      document.querySelectorAll('.is-drop-hover, .is-group-drop-before, .agy-sg-ungroup-hover, .agy-sg-dragging-source').forEach((n) => {
        n.classList.remove('is-drop-hover');
        n.classList.remove('is-group-drop-before');
        n.classList.remove('agy-sg-ungroup-hover');
        n.classList.remove('agy-sg-dragging-source');
      });
    }

    function resetDragState() {
      clearPointerDragVisuals();
      state.drag.active = false;
      state.drag.pending = false;
      state.drag.kind = '';
      state.drag.convId = '';
      state.drag.title = '';
      state.drag.groupId = '';
      state.drag.sourceEl = null;
      state.drag.ghostEl = null;
      state.drag.pointerId = null;
      state.drag.targetKind = '';
      state.drag.targetGroupId = '';
      state.drag.targetEl = null;
    }

    function bindFoldersContainerDelegation(box) {
      if (!box || box.dataset.agySgDelegated) return;
      box.dataset.agySgDelegated = '1';

      box.addEventListener('click', (e) => {
        if (Date.now() < state.suppressClickUntil) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        const el = toElement(e.target);
        if (!el) return;
        const moreBtn = el.closest('[data-group-more]');
        if (moreBtn) {
          e.stopPropagation();
          const gid = moreBtn.getAttribute('data-group-more');
          const grp = state.store.groups.find((g) => g.id === gid);
          if (grp) {
            const r = moreBtn.getBoundingClientRect();
            openGroupManageMenu(r.right + 4, r.bottom + 4, grp);
          }
          return;
        }
        const toggleMore = el.closest('[data-toggle-more]');
        if (toggleMore) {
          e.stopPropagation();
          const gid = toggleMore.getAttribute('data-toggle-more');
          if (state.expandedOverflowGroups.has(gid)) state.expandedOverflowGroups.delete(gid);
          else state.expandedOverflowGroups.add(gid);
          renderAll(true);
          return;
        }
        const hdr = el.closest('[data-group-header]');
        if (hdr) {
          e.stopPropagation();
          const gid = hdr.getAttribute('data-group-header');
          const grp = state.store.groups.find((g) => g.id === gid);
          if (grp) {
            grp.collapsed = !grp.collapsed;
            persistStore();
          }
          return;
        }
        const convArchiveBtn = el.closest('[data-conv-archive]');
        if (convArchiveBtn) {
          e.preventDefault();
          e.stopPropagation();
          archiveSingleConversation(convArchiveBtn.getAttribute('data-conv-archive'));
          return;
        }
        const convMoreBtn = el.closest('[data-conv-more]');
        if (convMoreBtn) {
          e.preventDefault();
          e.stopPropagation();
          const cid = convMoreBtn.getAttribute('data-conv-more');
          const itemEl = convMoreBtn.closest('.agy-sg-item[data-conv-id]');
          const title = (itemEl && itemEl.querySelector('.agy-sg-item-title')?.textContent || '').trim();
          showNativeGroupItemContextMenu(cid, title);
          return;
        }
        const item = el.closest('.agy-sg-item[data-conv-id]');
        if (item) {
          e.stopPropagation();
          navigateToConversation(item.getAttribute('data-conv-id'));
        }
      });

      box.addEventListener('contextmenu', (e) => {
        const el = toElement(e.target);
        if (!el) return;
        const hdr = el.closest('[data-group-header]');
        if (hdr) {
          e.preventDefault();
          e.stopPropagation();
          const gid = hdr.getAttribute('data-group-header');
          const grp = state.store.groups.find((g) => g.id === gid);
          if (grp) openGroupManageMenu(e.clientX, e.clientY, grp);
          return;
        }
        const item = el.closest('.agy-sg-item[data-conv-id]');
        if (item) {
          e.preventDefault();
          e.stopPropagation();
          const cid = item.getAttribute('data-conv-id');
          const title = (item.querySelector('.agy-sg-item-title')?.textContent || '').trim();
          showNativeGroupItemContextMenu(cid, title);
        }
      });
    }

    function ensureFoldersContainer(sidebarScroll) {
      if (!sidebarScroll) return null;
      let box = document.getElementById(IDS.container);
      if (!box) {
        box = document.createElement('div');
        box.id = IDS.container;
      }
      bindFoldersContainerDelegation(box);

      // Mount directly inside sidebarScroll at the very top so groups and native conversations share one seamless scroll area
      if (sidebarScroll.firstElementChild !== box) {
        state.isMutatingOwnDom = true;
        try {
          sidebarScroll.insertBefore(box, sidebarScroll.firstChild);
        } finally {
          state.isMutatingOwnDom = false;
        }
      }

      // Match horizontal alignment with native sidebar content (avoid double horizontal padding)
      try {
        const sbCs = window.getComputedStyle(sidebarScroll);
        const sbPadL = parseFloat(sbCs.paddingLeft) || 0;
        const desiredPadX = sbPadL >= 6 ? '0px' : '8px';
        if (box.style.paddingLeft !== desiredPadX) {
          box.style.paddingLeft = desiredPadX;
          box.style.paddingRight = desiredPadX;
        }
      } catch {}

      return box;
    }

    const SPINNER_SVG = `<svg class="agy-sg-spinner" viewBox="0 0 24 24" fill="none" shape-rendering="geometricPrecision" aria-label="执行中"><circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-opacity="0.14" stroke-width="2.1"></circle><circle cx="12" cy="12" r="8.5" stroke="url(#agy-sg-gemini-grad)" stroke-width="2.5" stroke-linecap="round" class="agy-sg-spinner-arc"></circle></svg>`;
    const PIN_SVG = `<svg class="agy-sg-pin-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-label="已置顶"><path d="M9.8 2.4l3.8 3.8-1.4 1.4-1.2-.3-2.5 2.5.4 1.7-1.1 1.1-2.2-2.2-3.2 3.2-.6-.6 3.2-3.2-2.2-2.2 1.1-1.1 1.7.4 2.5-2.5-.3-1.2 1.4-1.4z"></path></svg>`;
    const ARCHIVE_SVG = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="3" rx="1"></rect><path d="M3 5.5v7A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5v-7"></path><path d="M8 7.5v4"></path><path d="M6.2 9.8L8 11.6l1.8-1.8"></path></svg>`;
    const MORE_VERT_SVG = `<svg viewBox="0 0 16 16" fill="currentColor"><circle cx="8" cy="3.8" r="1.15"></circle><circle cx="8" cy="8" r="1.15"></circle><circle cx="8" cy="12.2" r="1.15"></circle></svg>`;

    function buildFoldersHtml() {
      if (state.store.groups.length === 0) return '';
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
        const isWaiting = Boolean(lsInfo.isWaiting || domInfo.isWaitingDom);
        const isRunning = !isWaiting && Boolean(lsInfo.isRunning || domInfo.isRunningDom);
        const isPinned = Boolean(lsInfo.pinned || domInfo.isPinnedDom);
        const localReadAt = state.localReadAt.get(cid) || 0;
        const updatedMs = lsInfo.updatedMs || 0;
        const suppressedByLocalRead = localReadAt > 0 && (updatedMs === 0 || localReadAt >= updatedMs - 500) && !domInfo.isUnreadDom;
        const isUnread = cid !== activeConvId && !isRunning && !isWaiting && !suppressedByLocalRead && Boolean(domInfo.isUnreadDom || lsInfo.isUnread);
        byGroup.get(gid).push({
          id: cid,
          title,
          timeStr,
          updatedMs,
          isRunning,
          isWaiting,
          isPinned,
          isUnread
        });
      }
      for (const list of byGroup.values()) {
        sortGroupItems(list);
      }

      return state.store.groups.map((g) => {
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
            const statusParts = [];
            if (c.isPinned) {
              statusParts.push(`<span title="已置顶">${PIN_SVG}</span>`);
            }
            if (c.isWaiting) {
              statusParts.push(`<span class="agy-sg-waiting-dot" title="等待确认" aria-label="等待确认"></span>`);
            } else if (c.isRunning) {
              statusParts.push(`<span title="执行中">${SPINNER_SVG}</span>`);
            } else {
              if (c.timeStr) statusParts.push(`<span class="agy-sg-item-time">${escapeHtml(c.timeStr)}</span>`);
              if (c.isUnread) statusParts.push(`<span class="agy-sg-unread-dot" title="未读" aria-label="未读"></span>`);
            }
            const statusHtml = statusParts.length > 0 ? `<span class="agy-sg-item-status">${statusParts.join('')}</span>` : '';
            const actionsHtml = `<span class="agy-sg-item-actions"><button type="button" class="agy-sg-item-action" data-conv-archive="${escapeHtml(c.id)}" title="归档" aria-label="归档">${ARCHIVE_SVG}</button><button type="button" class="agy-sg-item-action" data-conv-more="${escapeHtml(c.id)}" title="更多选项" aria-label="更多选项">${MORE_VERT_SVG}</button></span>`;
            const cls = ['agy-sg-item'];
            if (isCur) cls.push('is-current');
            if (c.isUnread) cls.push('is-unread');
            if (c.isWaiting) cls.push('is-waiting');
            return `<div class="${cls.join(' ')}" data-conv-id="${escapeHtml(c.id)}" title="${escapeHtml(c.title)}"><span class="agy-sg-item-title">${escapeHtml(c.title)}</span><span class="agy-sg-item-right">${statusHtml}${actionsHtml}</span></div>`;
          }).join('');

          if (hiddenCount > 0) {
            listInnerHtml += isOverflowExpanded
              ? `<div class="agy-sg-more-toggle" data-toggle-more="${escapeHtml(g.id)}">收起</div>`
              : `<div class="agy-sg-more-toggle" data-toggle-more="${escapeHtml(g.id)}">显示其余 ${hiddenCount} 项</div>`;
          }
        }

        return `<div class="agy-sg-section ${g.collapsed ? 'is-collapsed' : ''}" data-group-id="${escapeHtml(g.id)}"><div class="agy-sg-header" data-group-header="${escapeHtml(g.id)}" title="点击折叠/展开 · 拖动调整分区顺序 · 右键管理"><div class="agy-sg-header-left"><span class="agy-sg-header-name">${escapeHtml(g.name)}</span><svg class="agy-sg-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"></path></svg></div><button type="button" class="agy-sg-header-more" data-group-more="${escapeHtml(g.id)}" title="管理分区">⋯</button></div><div class="agy-sg-list">${listInnerHtml}</div></div>`;
      }).join('');
    }

    function renderFolders(sidebarScroll, force) {
      if (state.drag.active) return;

      const box = ensureFoldersContainer(sidebarScroll);
      if (!box) return;

      const nextHtml = buildFoldersHtml();
      const isEmpty = nextHtml === '';
      if (isEmpty) {
        if (!box.classList.contains('is-empty')) box.classList.add('is-empty');
      } else {
        if (box.classList.contains('is-empty')) box.classList.remove('is-empty');
      }

      if (!force && state.lastRenderedHtml === nextHtml) return;
      state.lastRenderedHtml = nextHtml;
      state.isMutatingOwnDom = true;
      try {
        box.innerHTML = nextHtml;
      } finally {
        state.isMutatingOwnDom = false;
      }
    }

    function findNativeSpinElement(row) {
      if (!row) return null;
      const direct = row.querySelector('svg.animate-spin, [class*="animate-spin"], [data-testid*="spinner" i], [data-testid*="loading" i], [role="progressbar"]');
      if (direct && !direct.closest('.agy-sg-native-gemini-wrap')) return direct;
      const existing = row.querySelector('.agy-sg-native-spin-hidden');
      if (existing) {
        if (existing.getAttribute('data-agy-sg-spin-mode') === 'class') return null;
        return existing;
      }
      const svgs = row.querySelectorAll('svg');
      for (const svg of svgs) {
        if (svg.closest('.agy-sg-native-gemini-wrap')) continue;
        try {
          const cs = window.getComputedStyle(svg);
          if (cs.animationName && cs.animationName !== 'none') return svg;
          const child = svg.querySelector('circle, path, g');
          if (child) {
            const ccs = window.getComputedStyle(child);
            if (ccs.animationName && ccs.animationName !== 'none') return svg;
          }
        } catch {}
      }
      return null;
    }

    function syncNativeSpinners(sidebarScroll) {
      if (!sidebarScroll) return;
      ensureSharedSvgDefs();
      const rows = getNativeSidebarRows(sidebarScroll);
      state.isMutatingOwnDom = true;
      try {
        for (const { row } of rows) {
          const nativeSpin = findNativeSpinElement(row);
          if (nativeSpin && nativeSpin.parentElement) {
            if (!nativeSpin.classList.contains('agy-sg-native-spin-hidden')) {
              const hasSpinClass = /\banimate-spin\b/i.test(String(nativeSpin.getAttribute('class') || ''));
              nativeSpin.setAttribute('data-agy-sg-spin-mode', hasSpinClass ? 'class' : 'anim');
              nativeSpin.classList.add('agy-sg-native-spin-hidden');
            }
            const nextSib = nativeSpin.nextElementSibling;
            if (!nextSib || !nextSib.classList.contains('agy-sg-native-gemini-wrap')) {
              const wrap = document.createElement('span');
              wrap.className = 'agy-sg-native-gemini-wrap';
              wrap.setAttribute('data-agy-sg-spin-proxy', '1');
              wrap.innerHTML = SPINNER_SVG;
              nativeSpin.insertAdjacentElement('afterend', wrap);
            }
          } else {
            row.querySelectorAll('.agy-sg-native-spin-hidden').forEach((n) => {
              n.classList.remove('agy-sg-native-spin-hidden');
              n.removeAttribute('data-agy-sg-spin-mode');
            });
          }
          // Clean up any orphaned proxy whose React native spinner was unmounted
          row.querySelectorAll('.agy-sg-native-gemini-wrap[data-agy-sg-spin-proxy="1"]').forEach((wrap) => {
            const prev = wrap.previousElementSibling;
            if (!prev || !prev.classList.contains('agy-sg-native-spin-hidden')) {
              wrap.remove();
            }
          });
        }
      } finally {
        state.isMutatingOwnDom = false;
      }
    }

    function harvestNativeRowState(row) {
      let isUnreadDom = false;
      let isWaitingDom = false;
      let isPinnedDom = false;
      let isRunningDom = false;

      try {
        if (findNativeSpinElement(row)) isRunningDom = true;

        const nodes = row.querySelectorAll('span, div');
        for (const n of nodes) {
          if (n.closest('.agy-sg-native-gemini-wrap') || n.closest('button')) continue;
          if ((n.textContent || '').trim().length > 0) continue;
          const cs = window.getComputedStyle(n);
          if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;
          const w = parseFloat(cs.width) || 0;
          const h = parseFloat(cs.height) || 0;
          if (w < 4 || w > 12 || h < 4 || h > 12 || Math.abs(w - h) > 2) continue;
          const br = cs.borderRadius || '';
          const isRound = br.includes('%') ? parseFloat(br) >= 45 : (parseFloat(br) >= w * 0.4);
          if (!isRound) continue;
          const bg = cs.backgroundColor || '';
          const m = bg.match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)/i);
          if (!m) continue;
          const r = Number(m[1]), g = Number(m[2]), b = Number(m[3]), a = m[4] === undefined ? 1 : Number(m[4]);
          if (a < 0.25) continue;
          if (b >= 150 && b > r + 35 && b >= g) {
            isUnreadDom = true;
          } else if (r >= 180 && g >= 100 && b < 120) {
            isWaitingDom = true;
          }
        }

        const rowMetaText = `${row.getAttribute('aria-label') || ''} ${row.getAttribute('data-unread') || ''}`;
        if (/unread|未读/i.test(rowMetaText) || row.getAttribute('data-unread') === 'true') {
          isUnreadDom = true;
        }
        if (row.querySelector('[data-testid*="unread" i], [aria-label*="未读"], [aria-label*="unread" i]')) {
          isUnreadDom = true;
        }
        if (row.querySelector('[data-testid*="pin" i], [aria-label*="置顶"], [aria-label*="Pinned" i]')) {
          isPinnedDom = true;
        }
      } catch {}

      return { isUnreadDom, isWaitingDom, isPinnedDom, isRunningDom };
    }

    function findNativeRowSlot(row, convId, sidebarScroll) {
      let cur = row;
      let steps = 0;
      while (cur && cur.parentElement && cur.parentElement !== sidebarScroll && steps < 6) {
        const parent = cur.parentElement;
        if (!sidebarScroll.contains(parent)) break;
        if (parent.id === IDS.container) break;
        // Stop if parent holds multiple distinct conversations or extra sibling rows/headers
        const idNodes = parent.querySelectorAll('[data-cascade-id], [data-conversation-id], a[href*="/c/"]');
        let hasOtherConv = false;
        for (const n of idNodes) {
          const nid = extractUuidFromEl(n);
          if (nid && nid !== convId) {
            hasOtherConv = true;
            break;
          }
        }
        if (hasOtherConv) break;
        // Stop if parent has visible non-row siblings (like section title or Show More button)
        const kids = Array.from(parent.children).filter((k) => k !== cur);
        const hasExtraUiSibling = kids.some((k) => {
          if (k.id === IDS.container) return true;
          if (k.tagName === 'BUTTON' || k.querySelector('button, [role="heading"], h1, h2, h3, h4')) return true;
          const t = (k.textContent || '').trim();
          return t.length > 0;
        });
        if (hasExtraUiSibling) break;
        cur = parent;
        steps++;
      }
      return cur;
    }

    function syncNativeRows(sidebarScroll) {
      const rows = getNativeSidebarRows(sidebarScroll);
      let titlesDirty = false;
      let statusChanged = false;
      if (!state.store.titles || typeof state.store.titles !== 'object') state.store.titles = {};

      state.isMutatingOwnDom = true;
      try {
        for (const { row, convId } of rows) {
          if (row.getAttribute('data-agy-sg-native-id') !== convId) {
            row.setAttribute('data-agy-sg-native-id', convId);
          }
          const slot = findNativeRowSlot(row, convId, sidebarScroll);
          if (slot && slot.getAttribute('data-agy-sg-slot-id') !== convId) {
            slot.setAttribute('data-agy-sg-slot-id', convId);
          }
          if (!row.classList.contains('agy-sg-draggable-row')) {
            row.classList.add('agy-sg-draggable-row');
          }
          const prev = state.domMeta[convId];
          const textInfo = prev && prev.title ? prev : extractTitleAndTimeFromRow(row);
          const st = harvestNativeRowState(row);
          const nextMeta = {
            title: textInfo.title || (prev && prev.title) || '',
            time: textInfo.time || (prev && prev.time) || '',
            isUnreadDom: st.isUnreadDom,
            isWaitingDom: st.isWaitingDom,
            isPinnedDom: st.isPinnedDom,
            isRunningDom: st.isRunningDom
          };
          if (
            !prev ||
            prev.isUnreadDom !== nextMeta.isUnreadDom ||
            prev.isWaitingDom !== nextMeta.isWaitingDom ||
            prev.isPinnedDom !== nextMeta.isPinnedDom ||
            prev.isRunningDom !== nextMeta.isRunningDom
          ) {
            statusChanged = true;
          }
          state.domMeta[convId] = nextMeta;
          if (nextMeta.title && state.store.assignments[convId] && state.store.titles[convId] !== nextMeta.title) {
            state.store.titles[convId] = nextMeta.title;
            titlesDirty = true;
          }
        }
      } finally {
        state.isMutatingOwnDom = false;
      }

      syncNativeSpinners(sidebarScroll);

      if (titlesDirty) {
        origInvoke('agy-sidebar-groups:save', state.store).catch(() => {});
      }
      return statusChanged;
    }

    function openGroupManageMenu(x, y, group) {
      closeFloatingMenu();
      const menu = document.createElement('div');
      menu.id = IDS.menu;
      menu.style.left = Math.min(x, Math.max(8, window.innerWidth - 210)) + 'px';
      menu.style.top = Math.min(y, Math.max(8, window.innerHeight - 210)) + 'px';
      menu.innerHTML = `
        <div class="agy-sg-m-item" data-act="rename">
          <span class="agy-sg-m-left">
            <svg class="agy-sg-m-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M11.5 2.5l2 2-8.2 8.2H3.3v-2l8.2-8.2z"></path></svg>
            <span>重命名</span>
          </span>
        </div>
        <div class="agy-sg-native-sep"></div>
        <div class="agy-sg-m-item" data-act="archive-all">
          <span class="agy-sg-m-left">
            <svg class="agy-sg-m-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="12" height="3" rx="1"></rect><path d="M3 6v6.5A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V6"></path><path d="M6.5 9h3"></path></svg>
            <span>归档聊天</span>
          </span>
        </div>
        <div class="agy-sg-native-sep"></div>
        <div class="agy-sg-m-item" data-act="new">
          <span class="agy-sg-m-left">
            <svg class="agy-sg-m-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M8 3.2v9.6M3.2 8h9.6"></path></svg>
            <span>新建分区</span>
          </span>
        </div>
        <div class="agy-sg-m-item" data-act="delete">
          <span class="agy-sg-m-left">
            <svg class="agy-sg-m-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"></path></svg>
            <span>移除分区</span>
          </span>
        </div>
      `;
      menu.querySelector('[data-act="rename"]').addEventListener('click', () => { closeFloatingMenu(); renameGroupFlow(group); });
      menu.querySelector('[data-act="archive-all"]').addEventListener('click', () => { closeFloatingMenu(); archiveGroupConversations(group); });
      menu.querySelector('[data-act="new"]').addEventListener('click', () => { closeFloatingMenu(); createGroupFlow('', ''); });
      menu.querySelector('[data-act="delete"]').addEventListener('click', () => { closeFloatingMenu(); deleteGroup(group.id); });
      document.body.appendChild(menu);
    }

    function openAssignSubmenu(x, y, convId, convTitle) {
      closeFloatingMenu();
      const curGid = state.store.assignments[convId] || '';
      const curGrp = state.store.groups.find((g) => g.id === curGid) || null;
      const menu = document.createElement('div');
      menu.id = IDS.menu;
      menu.style.left = Math.min(x, Math.max(8, window.innerWidth - 220)) + 'px';
      menu.style.top = Math.min(y, Math.max(8, window.innerHeight - 280)) + 'px';

      let html = '';
      for (const g of state.store.groups) {
        const checked = curGid === g.id;
        html += `<div class="agy-sg-m-item" data-gid="${escapeHtml(g.id)}"><span>${escapeHtml(g.name)}</span>${checked ? '<span class="agy-sg-m-check">✓</span>' : ''}</div>`;
      }
      if (curGrp) {
        html += `<div class="agy-sg-m-item" data-act="remove"><span>从“${escapeHtml(curGrp.name)}”中移除</span></div>`;
      }
      if (html) html += `<div class="agy-sg-native-sep"></div>`;
      html += `<div class="agy-sg-m-item" data-act="new"><span>新建分区...</span></div>`;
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

    function findMenuRowAndStyle(pop, anchorRegex) {
      const els = Array.from(pop.querySelectorAll('button, [role="menuitem"], div')).filter(isVisibleEl);
      for (const el of els) {
        const txt = (el.textContent || '').trim();
        if (txt.length <= 24 && anchorRegex.test(txt)) {
          let cur = el;
          while (cur && cur.parentElement && cur.parentElement !== pop) {
            const p = cur.parentElement;
            const r = cur.getBoundingClientRect();
            const pr = p.getBoundingClientRect();
            if (r.height >= 24 && r.height <= 46 && pr.height > 80) {
              return { parent: p, rowEl: cur };
            }
            cur = p;
          }
          if (cur && cur.parentElement) return { parent: cur.parentElement, rowEl: cur };
        }
      }
      return null;
    }

    function tryInjectIntoCustomizeMenu() {
      const popups = Array.from(document.querySelectorAll('[role="menu"], [role="dialog"], [data-radix-menu-content], [data-radix-popper-content-wrapper] > div')).filter(isVisibleEl);
      for (const pop of popups) {
        if (pop.id === IDS.menu || pop.closest(`#${IDS.menu}`) || pop.closest(`#${IDS.modal}`)) continue;
        if (pop.querySelector('[data-agy-sg-new-item]')) continue;
        const text = (pop.textContent || '').trim();

        const isCustomizeMain = /分组方式|Group By/i.test(text) && /排序方式|Sort By|仅已归档|Archived Only|高级|Advanced/i.test(text);
        if (!isCustomizeMain) continue;

        const item = document.createElement('div');
        item.className = 'agy-sg-customize-item';
        item.setAttribute('role', 'menuitem');
        item.setAttribute('data-agy-sg-new-item', '1');
        item.textContent = '新建分区';
        item.addEventListener('click', (e) => {
          e.stopPropagation();
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          setTimeout(() => createGroupFlow('', ''), 40);
        });

        const advAnchor = findMenuRowAndStyle(pop, /^(高级|Advanced)$/);
        const refAnchor = advAnchor || findMenuRowAndStyle(pop, /^(仅已归档|Archived Only)$/);
        if (refAnchor && refAnchor.rowEl) {
          const cs = window.getComputedStyle(refAnchor.rowEl);
          item.style.paddingLeft = cs.paddingLeft || '12px';
          item.style.paddingRight = cs.paddingRight || '12px';
          item.style.height = cs.height && parseFloat(cs.height) >= 26 ? cs.height : '32px';
          item.style.fontSize = cs.fontSize || '13px';
          item.style.fontWeight = cs.fontWeight || '400';
        } else {
          item.style.padding = '6px 12px';
          item.style.fontSize = '13px';
        }

        state.isMutatingOwnDom = true;
        try {
          if (advAnchor && advAnchor.parent && advAnchor.rowEl) {
            advAnchor.parent.insertBefore(item, advAnchor.rowEl);
          } else {
            pop.appendChild(item);
          }
        } finally {
          state.isMutatingOwnDom = false;
        }
      }
    }

    function renderAll(force = false) {
      injectStyles();
      const sidebarScroll = findSidebarScrollContainer();
      syncDynamicHideRules(sidebarScroll);
      if (!sidebarScroll) return;
      syncNativeRows(sidebarScroll);
      renderFolders(sidebarScroll, force);
    }

    async function refreshMeta(force = false) {
      try {
        const meta = await origInvoke('agy-sidebar-groups:meta', force);
        if (meta && meta.conversations) {
          state.meta = meta;
          const sig = Object.values(meta.conversations)
            .map((c) => `${c.id}:${c.title}:${c.isRunning ? 1 : 0}:${c.isWaiting ? 1 : 0}:${c.isUnread ? 1 : 0}:${c.pinned ? 1 : 0}:${c.archived ? 1 : 0}:${Math.floor((c.updatedMs || 0) / 60000)}`)
            .sort()
            .join('|');
          if (!force && sig === state.lastMetaSig) {
            renderFolders(findSidebarScrollContainer(), false);
            return;
          }
          state.lastMetaSig = sig;
        }
      } catch {}
      renderAll(false);
    }

    function installGlobalPointerDragAndContextCapture() {
      // Cancel browser's native link/text drag on sidebar items so our pointer drag has 100% control
      document.addEventListener('dragstart', (e) => {
        const el = toElement(e.target);
        if (!el) return;
        if (el.closest(`#${IDS.container}`) || findConvRowFromEventTarget(el)) {
          e.preventDefault();
        }
      }, true);

      // Prevent accidental click right after finishing a drag
      document.addEventListener('click', (e) => {
        if (Date.now() < state.suppressClickUntil) {
          e.preventDefault();
          e.stopPropagation();
        }
      }, true);

      document.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        const el = toElement(e.target);
        if (!el || el.closest(`#${IDS.menu}`) || el.closest(`#${IDS.modal}`)) return;
        if (el.closest('[data-group-more], [data-toggle-more], [data-conv-archive], [data-conv-more], .agy-sg-item-action')) return;

        // 1. Check group header drag (reorder groups)
        const hdr = el.closest('[data-group-header]');
        if (hdr) {
          const gid = hdr.getAttribute('data-group-header') || '';
          const grp = state.store.groups.find((g) => g.id === gid);
          if (grp) {
            const hr = hdr.getBoundingClientRect();
            state.drag.pending = true;
            state.drag.active = false;
            state.drag.kind = 'group';
            state.drag.groupId = gid;
            state.drag.title = grp.name;
            state.drag.sourceEl = hdr;
            state.drag.startX = e.clientX;
            state.drag.startY = e.clientY;
            state.drag.lastX = e.clientX;
            state.drag.lastY = e.clientY;
            state.drag.grabOffsetX = Math.max(0, Math.min(hr.width, e.clientX - hr.left));
            state.drag.grabOffsetY = Math.max(0, Math.min(hr.height, e.clientY - hr.top));
            state.drag.width = Math.max(120, hr.width || 224);
            state.drag.height = Math.max(26, Math.min(44, hr.height || 28));
            state.drag.pointerId = e.pointerId;
          }
          return;
        }

        // 2. Check conversation row drag (either from folder OR from native Idle list)
        const hit = findConvRowFromEventTarget(el);
        if (hit && hit.convId) {
          // Skip tiny action buttons inside native rows
          const btn = el.closest('button');
          if (btn && btn !== hit.row) {
            const br = btn.getBoundingClientRect();
            if (br.width > 0 && br.width <= 36 && br.height <= 36) return;
          }
          const rr = hit.row.getBoundingClientRect();
          state.drag.pending = true;
          state.drag.active = false;
          state.drag.kind = 'conv';
          state.drag.convId = hit.convId;
          state.drag.title = hit.title || resolveConvTitle(hit.convId) || hit.convId.slice(0, 8);
          state.drag.groupId = '';
          state.drag.sourceEl = hit.row;
          state.drag.startX = e.clientX;
          state.drag.startY = e.clientY;
          state.drag.lastX = e.clientX;
          state.drag.lastY = e.clientY;
          state.drag.grabOffsetX = Math.max(0, Math.min(rr.width || 224, e.clientX - rr.left));
          state.drag.grabOffsetY = Math.max(0, Math.min(rr.height || 32, e.clientY - rr.top));
          state.drag.width = Math.max(140, Math.min(340, rr.width || 224));
          state.drag.height = Math.max(28, Math.min(44, rr.height || 32));
          state.drag.pointerId = e.pointerId;
        }
      }, true);

      document.addEventListener('pointermove', (e) => {
        if (!state.drag.pending && !state.drag.active) return;
        if (state.drag.pointerId !== null && e.pointerId !== state.drag.pointerId) return;

        state.drag.lastX = e.clientX;
        state.drag.lastY = e.clientY;

        if (!state.drag.active) {
          const dx = e.clientX - state.drag.startX;
          const dy = e.clientY - state.drag.startY;
          if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
          state.drag.active = true;
          state.drag.pending = false;
          document.body.classList.add('agy-sg-dragging-body');
          if (state.drag.sourceEl) {
            state.drag.sourceEl.classList.add('agy-sg-dragging-source');
          }
          try { window.getSelection && window.getSelection().removeAllRanges(); } catch {}
          startAutoScrollLoop();
        }

        e.preventDefault();
        applyDropTargetAt(e.clientX, e.clientY);
      }, true);

      const finishPointerDrag = () => {
        if (!state.drag.pending && !state.drag.active) return;
        const wasActive = state.drag.active;
        const kind = state.drag.kind;
        const convId = state.drag.convId;
        const title = state.drag.title;
        const groupId = state.drag.groupId;
        const targetKind = state.drag.targetKind;
        const targetGroupId = state.drag.targetGroupId;

        resetDragState();

        if (!wasActive) return;
        state.suppressClickUntil = Date.now() + 260;

        if (kind === 'conv' && convId) {
          if (targetKind === 'group' && targetGroupId) {
            assignConversation(convId, targetGroupId, title);
          } else if (targetKind === 'ungroup') {
            assignConversation(convId, '');
          }
        } else if (kind === 'group' && groupId && targetKind === 'reorder' && targetGroupId) {
          reorderGroup(groupId, targetGroupId);
        }
      };

      window.addEventListener('pointerup', finishPointerDrag, true);
      window.addEventListener('pointercancel', resetDragState, true);
      window.addEventListener('blur', resetDragState);

      document.addEventListener('contextmenu', (e) => {
        const hit = findConvRowFromEventTarget(e.target);
        if (hit && !hit.fromFolder && hit.convId) {
          state.lastRightClicked = { convId: hit.convId, title: hit.title, x: e.clientX, y: e.clientY };
          state.rightClickAt = Date.now();
          try {
            ipcRenderer.send('agy-sidebar-groups:right-clicked', { convId: hit.convId, title: hit.title });
          } catch {}
        }
      }, true);

      try {
        ipcRenderer.on('agy-sidebar-groups:store-updated', (_event, updatedStore) => {
          if (updatedStore) {
            state.store = updatedStore;
            renderAll(true);
          }
        });
        ipcRenderer.on('agy-sidebar-groups:open-new-modal', (_event, payload) => {
          const cid = payload && payload.convId ? payload.convId : '';
          const title = payload && payload.title ? payload.title : '';
          createGroupFlow(cid, title);
        });
      } catch {}
    }

    function isOwnDomNode(node) {
      const el = toElement(node);
      if (!el) return false;
      return Boolean(el.closest(`#${IDS.container}, #${IDS.menu}, #${IDS.modal}, #${IDS.ghost}, #${IDS.svgDefs}, .agy-sg-native-gemini-wrap`));
    }

    async function init() {
      installGlobalPointerDragAndContextCapture();
      injectStyles();
      try {
        const loaded = await origInvoke('agy-sidebar-groups:load');
        if (loaded) state.store = loaded;
      } catch {}
      await refreshMeta(true);

      document.addEventListener('click', (e) => {
        const m = document.getElementById(IDS.menu);
        if (m && !m.contains(toElement(e.target))) closeFloatingMenu();
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          closeFloatingMenu();
          if (state.drag.active) resetDragState();
        }
      });

      let timer = null;
      let menuTimer = null;
      let spinTimer = null;
      const mo = new MutationObserver((mutations) => {
        if (state.isMutatingOwnDom) return;
        let hasExternalChange = false;
        let hasNewPopup = false;
        let hasSidebarChange = false;
        const sb = state.cachedSidebar && state.cachedSidebar.isConnected ? state.cachedSidebar : null;
        for (const m of mutations) {
          if (isOwnDomNode(m.target)) continue;
          if (sb && sb.contains(m.target)) hasSidebarChange = true;
          if (m.addedNodes && m.addedNodes.length > 0) {
            for (const n of m.addedNodes) {
              const el = toElement(n);
              if (!el || isOwnDomNode(el)) continue;
              hasExternalChange = true;
              if (el.getAttribute && (el.getAttribute('role') === 'menu' || el.getAttribute('role') === 'dialog' || el.hasAttribute('data-radix-popper-content-wrapper') || (el.querySelector && el.querySelector('[role="menu"], [data-radix-menu-content]')))) {
                hasNewPopup = true;
              }
            }
          } else if (m.removedNodes && m.removedNodes.length > 0) {
            hasExternalChange = true;
          }
        }
        if (hasSidebarChange && !spinTimer) {
          spinTimer = setTimeout(() => {
            spinTimer = null;
            const curSb = findSidebarScrollContainer();
            if (curSb) {
              const changed = syncNativeRows(curSb);
              if (changed) renderFolders(curSb, false);
            }
          }, 60);
        }
        if (hasNewPopup && !menuTimer) {
          menuTimer = setTimeout(() => {
            menuTimer = null;
            tryInjectIntoCustomizeMenu();
          }, 30);
        }
        if (!hasExternalChange || timer) return;
        timer = setTimeout(() => {
          timer = null;
          renderAll(false);
        }, 450);
      });
      if (document.body) {
        mo.observe(document.body, { childList: true, subtree: true });
      }

      setInterval(() => {
        if (document.hidden) return;
        refreshMeta(false);
      }, 5000);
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
