// ===== AGY_QUOTA_BAR_BEGIN =====
(function () {
  try {
    if (typeof window === 'undefined' || window.__AGY_QUOTA_BAR_PRELOAD__) return;
    window.__AGY_QUOTA_BAR_PRELOAD__ = true;

    const electron = require('electron');
    const ipcRenderer = electron && electron.ipcRenderer;
    if (!ipcRenderer) return;

    const IDS = {
      style: 'agy-quota-bar-style',
      bar: 'agy-quota-bar'
    };

    const state = {
      activeConvId: '__init__',
      data: null,
      inFlight: false,
      nativeRingEl: null,
      nativeRingObserver: null,
      nativeRingPct: null,
      nativeRingFreshUntil: 0,
      ringRefreshTimer: null
    };

    function fmtTok(n) {
      const v = Number(n) || 0;
      if (v >= 1000000) return `${(v / 1000000).toFixed(2)}M`;
      if (v >= 1000) return `${(v / 1000).toFixed(1)}K`;
      return String(Math.round(v));
    }

    function fmtReset(ms) {
      if (!ms || ms <= Date.now()) return '';
      const diffMin = Math.max(1, Math.round((ms - Date.now()) / 60000));
      const d = Math.floor(diffMin / 1440);
      const h = Math.floor((diffMin % 1440) / 60);
      const m = diffMin % 60;
      if (d > 0) return `${d}d${h}h`;
      if (h > 0) return `${h}h${m}m`;
      return `${m}m`;
    }

    function quotaColor(pct) {
      if (pct <= 15) return '#D73027';
      if (pct <= 40) return '#FC8D59';
      return '#07C160';
    }

    function ctxColor(pct) {
      if (pct >= 85) return '#D73027';
      if (pct >= 70) return '#FC8D59';
      return '#4575B4';
    }

    function isVisibleEl(el) {
      if (!el || !el.isConnected) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }

    function queryVisibleAll(selector, root) {
      const list = Array.from((root || document).querySelectorAll(selector));
      return list.filter(isVisibleEl);
    }

    function findVisibleEl(selector) {
      const list = queryVisibleAll(selector, document);
      return list.length > 0 ? list[list.length - 1] : null;
    }

    function detectActiveConvId() {
      const locPath = (window.location && window.location.pathname) ? String(window.location.pathname) : '';
      const locHash = (window.location && window.location.hash) ? String(window.location.hash) : '';
      const urlMatch = (`${locPath} ${locHash}`).match(/\/c\/([0-9a-f-]{8,})/i);
      const urlConvId = urlMatch ? urlMatch[1].toLowerCase() : '';
      const docTitle = typeof document.title === 'string' ? document.title.trim() : '';

      const visibleViews = queryVisibleAll('[data-testid="conversation-view"]');
      let activeView = null;
      if (visibleViews.length > 0) {
        activeView = (urlConvId && visibleViews.find((v) => (v.getAttribute('data-cascade-id') || '').trim().toLowerCase() === urlConvId))
          || visibleViews[visibleViews.length - 1];
      }
      if (activeView) {
        const attr = (activeView.getAttribute('data-cascade-id') || '').trim();
        if (!attr || attr === 'conversation') return '';
        if (/^[0-9a-f-]{8,}$/i.test(attr)) {
          const domId = attr.toLowerCase();
          if (!urlConvId && locPath) {
            const hasViewMsg = queryVisibleAll('[data-testid="user-input-step"], [data-testid="planner-response-text"]', activeView).length > 0;
            if (!hasViewMsg && (!docTitle || docTitle === 'Antigravity')) return '';
          }
          return domId;
        }
      }
      const inputBox = findVisibleEl('[data-testid="agent-input-box"]') || document.querySelector('[data-testid="agent-input-box"]');
      const ancestor = inputBox && typeof inputBox.closest === 'function' ? inputBox.closest('[data-cascade-id]') : null;
      if (ancestor && isVisibleEl(ancestor)) {
        const a = (ancestor.getAttribute('data-cascade-id') || '').trim();
        if (a && a !== 'conversation' && /^[0-9a-f-]{8,}$/i.test(a)) return a.toLowerCase();
      }
      return urlConvId;
    }

    function injectStyles() {
      if (document.getElementById(IDS.style)) return;
      const style = document.createElement('style');
      style.id = IDS.style;
      style.textContent = `
#${IDS.bar} {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
  color: var(--muted-foreground, #8e929b);
  user-select: none;
  cursor: pointer;
  padding: 3px 8px;
  margin-right: 4px;
  border-radius: 999px;
  flex-shrink: 0;
  transition: background 0.15s ease, color 0.15s ease;
  -webkit-app-region: no-drag;
}
#${IDS.bar}.is-fallback {
  display: flex;
  width: fit-content;
  margin: 2px 4px -2px auto;
}
#${IDS.bar}:hover {
  color: var(--foreground, #e5e7eb);
  background: color-mix(in srgb, var(--foreground, #888) 8%, transparent);
}
#${IDS.bar} .aqb-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  line-height: 1;
}
#${IDS.bar} .aqb-lbl {
  color: var(--muted-foreground, #8e929b);
  font-weight: 400;
  line-height: 1;
}
#${IDS.bar} .aqb-val {
  color: var(--foreground, #d4d4d8);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1;
}
#${IDS.bar} .aqb-sep {
  opacity: 0.35;
  line-height: 1;
}
#${IDS.bar} .aqb-ring {
  display: block;
  width: 16px;
  height: 16px;
  flex-shrink: 0;
}
`;
      (document.head || document.documentElement).appendChild(style);
    }

    function findPermissionMountTarget(inputBox) {
      if (!inputBox || !inputBox.parentElement) return null;
      const boxRect = inputBox.getBoundingClientRect();
      const btns = Array.from(inputBox.querySelectorAll('button, [role="button"]')).filter((b) => {
        if (!isVisibleEl(b)) return false;
        const r = b.getBoundingClientRect();
        // Bottom toolbar inside inputBox
        return r.bottom >= boxRect.bottom - 56 && r.top >= boxRect.top + boxRect.height * 0.35;
      });

      const permRe = /自动|询问|手动|审核|审查|权限|Auto|Ask|Review|Manual|Always|Safe|Turbo|Permission/i;
      let permBtn = btns.find((b) => {
        const txt = (b.textContent || '').trim();
        const aria = (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.getAttribute('data-testid') || '');
        return permRe.test(txt) || permRe.test(aria);
      });

      if (permBtn) {
        // Walk up at most 2 levels to find the direct child of the horizontal flex toolbar row
        let anchor = permBtn;
        for (let i = 0; i < 2; i++) {
          const p = anchor.parentElement;
          if (!p || p === inputBox) break;
          const cs = window.getComputedStyle(p);
          const visibleKids = Array.from(p.children).filter((el) => el.id !== IDS.bar && isVisibleEl(el));
          if (cs && cs.display && cs.display.includes('flex') && cs.flexDirection !== 'column' && visibleKids.length >= 2) {
            return { mode: 'before-perm', target: anchor };
          }
          anchor = p;
        }
        return { mode: 'before-perm', target: permBtn };
      }

      return { mode: 'after-input', target: inputBox };
    }

    function findNativeContextRingButton(inputBox) {
      if (!inputBox) return null;
      const boxRect = inputBox.getBoundingClientRect();
      const btns = Array.from(inputBox.querySelectorAll('button, [role="button"]')).filter((b) => {
        if (!isVisibleEl(b)) return false;
        const r = b.getBoundingClientRect();
        return r.bottom >= boxRect.bottom - 56 && r.top >= boxRect.top + boxRect.height * 0.35;
      });
      const permRe = /自动|询问|手动|审核|审查|权限|Auto|Ask|Review|Manual|Always|Safe|Turbo|Permission/i;
      const permBtn = btns.find((b) => {
        const txt = (b.textContent || '').trim();
        const aria = (b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.getAttribute('data-testid') || '');
        return permRe.test(txt) || permRe.test(aria);
      });
      const permRight = permBtn ? permBtn.getBoundingClientRect().right : boxRect.left + boxRect.width * 0.5;
      const candidates = btns
        .filter((b) => {
          if (b === permBtn) return false;
          const r = b.getBoundingClientRect();
          if (r.left < permRight - 4) return false;
          const hasCircle = Boolean(b.querySelector('svg circle'));
          const noText = (b.textContent || '').trim().length === 0;
          return hasCircle && noText;
        })
        .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
      return candidates[0] || null;
    }

    function readNativeContextRingPct(btn) {
      if (!btn || !btn.isConnected) return null;
      const ariaNow = btn.getAttribute('aria-valuenow');
      if (ariaNow !== null && ariaNow !== '') {
        const v = Number(ariaNow);
        if (Number.isFinite(v) && v >= 0 && v <= 100) return Math.round(v * 10) / 10;
      }
      const label = `${btn.getAttribute('aria-label') || ''} ${btn.getAttribute('title') || ''}`;
      const lm = label.match(/(\d+(?:\.\d+)?)\s*%/);
      if (lm) {
        const v = Number(lm[1]);
        if (Number.isFinite(v) && v >= 0 && v <= 100) return Math.round(v * 10) / 10;
      }
      const circles = Array.from(btn.querySelectorAll('svg circle'));
      for (let i = circles.length - 1; i >= 0; i--) {
        const c = circles[i];
        const r = parseFloat(c.getAttribute('r') || '0');
        if (!(r > 0)) continue;
        const circum = 2 * Math.PI * r;
        const dashArrRaw = c.getAttribute('stroke-dasharray') || (c.style && c.style.strokeDasharray) || '';
        const dashOffRaw = c.getAttribute('stroke-dashoffset') || (c.style && c.style.strokeDashoffset) || '';
        if (!dashArrRaw && !dashOffRaw) continue;
        const nums = dashArrRaw.match(/[\d.]+/g);
        if (dashOffRaw !== '') {
          const base = (nums && nums.length > 0 && Number(nums[0]) > 0) ? Number(nums[0]) : circum;
          const off = parseFloat(dashOffRaw);
          if (Number.isFinite(off) && base > 0) {
            const pct = Math.max(0, Math.min(100, ((base - off) / base) * 100));
            return Math.round(pct * 10) / 10;
          }
        } else if (nums && nums.length >= 2) {
          const filled = Number(nums[0]);
          const total = Number(nums[1]) || circum;
          if (Number.isFinite(filled) && total > 0) {
            const pct = Math.max(0, Math.min(100, (filled / Math.max(circum * 0.9, total)) * 100));
            return Math.round(pct * 10) / 10;
          }
        }
      }
      return null;
    }

    function bindNativeRingObserver(inputBox) {
      const ringBtn = findNativeContextRingButton(inputBox);
      if (ringBtn === state.nativeRingEl) return;
      if (state.nativeRingObserver) {
        try { state.nativeRingObserver.disconnect(); } catch {}
        state.nativeRingObserver = null;
      }
      state.nativeRingEl = ringBtn;
      if (!ringBtn) return;

      const handleRingChange = () => {
        const pct = readNativeContextRingPct(ringBtn);
        if (pct !== null && pct !== state.nativeRingPct) {
          state.nativeRingPct = pct;
          state.nativeRingFreshUntil = Date.now() + 1800;
          render();
        }
        if (state.ringRefreshTimer) clearTimeout(state.ringRefreshTimer);
        state.ringRefreshTimer = setTimeout(() => {
          state.ringRefreshTimer = null;
          refresh({ forceContext: true, forceQuota: false });
        }, 120);
      };

      state.nativeRingPct = readNativeContextRingPct(ringBtn);
      state.nativeRingObserver = new MutationObserver(handleRingChange);
      state.nativeRingObserver.observe(ringBtn, {
        attributes: true,
        childList: true,
        subtree: true,
        attributeFilter: ['stroke-dasharray', 'stroke-dashoffset', 'style', 'aria-valuenow', 'aria-label', 'title', 'd']
      });
    }

    function ensureBar() {
      injectStyles();
      const inputBox = findVisibleEl('[data-testid="agent-input-box"]') || document.querySelector('[data-testid="agent-input-box"]');
      if (!inputBox || !inputBox.parentElement) return null;
      const mount = findPermissionMountTarget(inputBox);
      if (!mount || !mount.target) return null;

      let bar = document.getElementById(IDS.bar);
      if (!bar) {
        bar = document.createElement('div');
        bar.id = IDS.bar;
        bar.title = '点击查看上下文与用量详情';
        bar.addEventListener('click', (e) => {
          e.stopPropagation();
          const curInput = findVisibleEl('[data-testid="agent-input-box"]') || document.querySelector('[data-testid="agent-input-box"]');
          const nativeRingBtn = findNativeContextRingButton(curInput);
          if (nativeRingBtn) {
            nativeRingBtn.click();
          }
          refresh(true);
        });
      }

      if (mount.mode === 'before-perm') {
        bar.classList.remove('is-fallback');
        if (bar.nextElementSibling !== mount.target) {
          mount.target.insertAdjacentElement('beforebegin', bar);
        }
      } else {
        bar.classList.add('is-fallback');
        if (bar.previousElementSibling !== mount.target) {
          mount.target.insertAdjacentElement('afterend', bar);
        }
      }
      bindNativeRingObserver(inputBox);
      return bar;
    }

    function pickActiveQuota(data) {
      const conv = data && data.conv;
      const groups = (data && data.quota && Array.isArray(data.quota.groups)) ? data.quota.groups : [];
      const activeModel = (conv && conv.modelLabel) || '';
      const activeGrp = (activeModel && /claude|gpt/i.test(activeModel)
        ? groups.find((g) => /claude/i.test(g.label))
        : groups.find((g) => /gemini/i.test(g.label) && !/argon/i.test(g.label))) || groups[0] || null;
      const fiveH = activeGrp && Array.isArray(activeGrp.buckets)
        ? (activeGrp.buckets.find((b) => b.windowKind === '5h') || activeGrp.buckets[0] || null)
        : null;
      const weekly = activeGrp && Array.isArray(activeGrp.buckets)
        ? activeGrp.buckets.find((b) => b.windowKind === 'weekly')
        : null;
      return { conv, activeGrp, fiveH, weekly };
    }

    function ringSvg(pct, color) {
      const r = 6.5;
      const c = 2 * Math.PI * r;
      const hasVal = typeof pct === 'number' && Number.isFinite(pct) && pct > 0;
      const fill = hasVal ? Math.max(0.04, Math.min(1, pct / 100)) * c : 0;
      return `<svg class="aqb-ring" viewBox="0 0 18 18" aria-hidden="true">
        <circle cx="9" cy="9" r="${r}" fill="none" stroke="currentColor" stroke-opacity="0.24" stroke-width="2.8"/>
        ${hasVal ? `<circle cx="9" cy="9" r="${r}" fill="none" stroke="${color}" stroke-width="2.8" stroke-dasharray="${fill.toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 9 9)" stroke-linecap="round"/>` : ''}
      </svg>`;
    }

    function render() {
      const bar = ensureBar();
      if (!bar) return;
      const { conv, activeGrp, fiveH, weekly } = pickActiveQuota(state.data);

      const rem5 = fiveH && typeof fiveH.remainingPct === 'number' ? Math.round(fiveH.remainingPct) : null;
      const remW = weekly && typeof weekly.remainingPct === 'number' ? Math.round(weekly.remainingPct) : null;
      const col5 = rem5 !== null ? quotaColor(rem5) : '#94a3b8';
      const colW = remW !== null ? quotaColor(remW) : '#94a3b8';

      let rawCtxPct = conv && conv.contextPct !== null && conv.contextPct !== undefined ? conv.contextPct : null;
      if (state.nativeRingPct !== null) {
        if ((conv && conv.postCompactEstimate) || Date.now() < state.nativeRingFreshUntil) {
          rawCtxPct = state.nativeRingPct;
        }
      }
      const ctxPct = rawCtxPct !== null ? Math.round(rawCtxPct) : null;
      const colC = ctxPct !== null ? ctxColor(ctxPct) : '#94a3b8';

      const ctxText = ctxPct !== null
        ? `${ctxPct}%`
        : (conv && conv.contextTokens > 0 ? fmtTok(conv.contextTokens) : '0%');

      const html = `
        <span class="aqb-item"><span class="aqb-lbl">5h</span>${ringSvg(rem5, col5)}<span class="aqb-val">${rem5 !== null ? rem5 + '%' : '—'}</span></span>
        <span class="aqb-sep">·</span>
        <span class="aqb-item"><span class="aqb-lbl">总</span>${ringSvg(remW, colW)}<span class="aqb-val">${remW !== null ? remW + '%' : '—'}</span></span>
        <span class="aqb-sep">·</span>
        <span class="aqb-item">${ringSvg(ctxPct, colC)}<span class="aqb-val">${ctxText}</span></span>
      `;

      const r5 = fiveH ? fmtReset(fiveH.resetMs) : '';
      const rW = weekly ? fmtReset(weekly.resetMs) : '';
      const tipLines = [
        (conv && conv.modelLabel) ? `模型: ${conv.modelLabel}` : (activeGrp ? `模型组: ${activeGrp.label}` : ''),
        fiveH ? `5h 剩余额度: ${fiveH.remainingPct}%${r5 ? ` (${r5}后重置)` : ''}` : '5h 剩余额度: 同步中',
        weekly ? `总额度(周)剩余: ${weekly.remainingPct}%${rW ? ` (${rW}后重置)` : ''}` : '',
        conv
          ? `当前上下文: ${fmtTok(conv.contextTokens)}${conv.contextMaxTokens ? ' / ' + fmtTok(conv.contextMaxTokens) : ''}${conv.contextPct !== null && conv.contextPct !== undefined ? ' (' + conv.contextPct + '%)' : ''}`
          : '当前上下文: 新对话 (0%)',
        (conv && conv.cacheHitPct !== null && conv.cacheHitPct !== undefined) ? `缓存命中率: ${conv.cacheHitPct}% · 本对话累计: ${fmtTok(conv.totalTokens)} tok` : '',
        '点击查看上下文与用量详情'
      ].filter(Boolean);
      const nextTip = tipLines.join('\n');

      if (bar.title !== nextTip) bar.title = nextTip;
      if (bar.innerHTML !== html) bar.innerHTML = html;
    }

    async function refresh(opts = false) {
      const forceQuota = typeof opts === 'object' && opts !== null ? Boolean(opts.forceQuota) : Boolean(opts);
      const forceContext = typeof opts === 'object' && opts !== null ? Boolean(opts.forceContext) : Boolean(opts);
      if (state.inFlight && !forceContext && !forceQuota) return;
      state.inFlight = true;
      try {
        const convId = detectActiveConvId();
        if (convId !== state.activeConvId) {
          state.nativeRingPct = state.nativeRingEl ? readNativeContextRingPct(state.nativeRingEl) : null;
          state.nativeRingFreshUntil = 0;
        }
        state.activeConvId = convId;
        const res = await ipcRenderer.invoke('agy-quota-bar:get-state', convId, { forceQuota, forceContext });
        if (res && res.ok) {
          state.data = res;
          if (!res.conv || !res.conv.postCompactEstimate) {
            state.nativeRingFreshUntil = 0;
          }
        }
        render();
      } catch {
        render();
      } finally {
        state.inFlight = false;
      }
    }

    function start() {
      render();
      refresh({ forceQuota: true, forceContext: true });

      let domTimer = null;
      const mo = new MutationObserver(() => {
        if (domTimer) return;
        domTimer = setTimeout(() => {
          domTimer = null;
          ensureBar();
          const cur = detectActiveConvId();
          if (cur !== state.activeConvId) {
            refresh({ forceQuota: false, forceContext: true });
          }
        }, 250);
      });
      if (document.body) {
        mo.observe(document.body, { childList: true, subtree: true });
      }

      setInterval(() => {
        if (document.hidden) return;
        refresh({ forceQuota: false, forceContext: false });
      }, 2000);
    }

    if (document.readyState === 'loading') {
      window.addEventListener('DOMContentLoaded', () => setTimeout(start, 600), { once: true });
    } else {
      setTimeout(start, 600);
    }
  } catch (err) {
    try { console.error('[AGY-Quota-Bar] preload error:', err); } catch {}
  }
})();
// ===== AGY_QUOTA_BAR_END =====
