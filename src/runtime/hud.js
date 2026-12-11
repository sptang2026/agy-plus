/**
 * AntiGravity 2.0 桌面版底栏液态玻璃极简岛（样稿 C）与智能压缩上下文提醒模块
 * 纯原生 DOM + Shadow DOM 零外部依赖，复用 Apple 液态水滴透镜折射光学体系
 * 支持 Google 订阅额度监控与 Google AI Studio API Key (BYOK) 实时花费/预算监控
 * 由 tools/build.mjs 内联至浏览器主 Overlay 中运行
 */

export function createDesktopHudController({ detectDarkTheme, getLang, isEnabled, onAnchorChange, onThemeChange, onMaintenanceTick }) {
  const HOST_ATTR = 'data-ag-hud-host';
  const OVERLAY_ATTR = 'data-ag-hud-overlay';
  const NON_MAIN_COMPOSER_SELECTOR =
    '[data-side-panel-composer], [data-testid="side-question-tab-content"], [data-testid="subagent-tab-composer"], [data-testid="voice-dock-composer"]';
  const RING_RADIUS = 6.5;
  const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
  const SPEND_CAP_URL = 'https://aistudio.google.com/spend';
  const MAX_BUDGET_USD = 1_000_000;
  const docToken = `hud-${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;

  let enabled = isEnabled !== false;
  let lang = typeof getLang === 'function' ? getLang() : 'zh';
  let snapshot = null;
  let lastObservedConvId = null;
  let hostEl = null;
  let pillShadow = null;
  let overlayHost = null;
  let overlayShadow = null;
  let currentFooter = null;
  let snapPreview = false;
  let lastAnchorEl = null;
  let mounted = false;
  let pinned = false;
  let editingBudget = false;
  let budgetDraftScope = 'month';
  let budgetDraftLimit = '';
  let budgetDraftBase = '';
  let budgetSeq = 0;
  let pendingBudgetUpdate = null;
  let localBudgetOverride = null;
  let budgetErrorText = '';
  let mountCheckTimer = null;
  let themePollTimer = null;
  let lastDark = null;
  let lastRenderKey = '';
  let lastPopoverHtml = '';

  // 每个会话独立的压缩提醒忽略级别：Map<convKey, 'warn' | 'critical'>
  const dismissedLevels = new Map();
  let fillFeedbackTimer = null;
  let fillFeedbackText = '';

  function isDesktopTopWindow() {
    try {
      if (window.top !== window.self) return false;
      const proto = String(location.protocol || '').toLowerCase();
      if (proto !== 'http:' && proto !== 'https:') return false;
      const host = String(location.hostname || '').toLowerCase();
      return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    } catch {
      return false;
    }
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    try {
      if (typeof el.checkVisibility === 'function') {
        if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 40 && rect.height > 12;
    } catch {
      return true;
    }
  }

  function findMainComposerFooter() {
    if (typeof document === 'undefined' || !document.querySelectorAll) return null;
    const candidates = document.querySelectorAll('.agy-composer-footer');
    let fallback = null;
    for (const footer of candidates) {
      if (footer.closest && footer.closest(NON_MAIN_COMPOSER_SELECTOR)) continue;
      if (isElementVisible(footer)) return footer;
      if (!fallback) fallback = footer;
    }
    return fallback;
  }

  function extractConversationId(footer) {
    try {
      const view =
        footer?.closest?.('[data-testid="conversation-view"][data-cascade-id]') ||
        document.querySelector?.('[data-testid="conversation-view"][data-cascade-id]');
      const cascadeId = view?.getAttribute?.('data-cascade-id')?.trim();
      if (cascadeId && /^[A-Za-z0-9_-]{1,128}$/.test(cascadeId)) return cascadeId;
    } catch {}
    try {
      const m = String(location.pathname || '').match(/\/c\/([A-Za-z0-9_-]{1,128})(?:\/|$)/);
      if (m) return m[1];
    } catch {}
    return null;
  }

  function extractActiveModelName(footer) {
    if (!footer || !footer.querySelectorAll) return '';
    try {
      const buttons = footer.querySelectorAll('button');
      for (const btn of buttons) {
        const aria = String(btn.getAttribute?.('aria-label') || '');
        if (/select model|选择模型/i.test(aria)) {
          const cleaned = aria
            .replace(/^select model,\s*current:\s*/i, '')
            .replace(/^选择模型[，,]\s*当前[：:]\s*/i, '')
            .trim();
          if (cleaned) return cleaned;
        }
      }
      for (const btn of buttons) {
        const text = String(btn.textContent || '').replace(/\s+/g, ' ').trim();
        if (/(?:gemini|claude|gpt|opus|sonnet|neon|carbon|argon|hydrogen|orchestrator)/i.test(text)) {
          return text;
        }
      }
    } catch {}
    return '';
  }

  function readPageContext() {
    const footer = findMainComposerFooter();
    return {
      conversationId: extractConversationId(footer),
      activeModelName: extractActiveModelName(footer),
      hasComposer: Boolean(footer),
      hudEnabled: enabled,
      docToken,
      ...(pendingBudgetUpdate ? { budgetUpdate: pendingBudgetUpdate } : {}),
    };
  }

  function currentPageConversationId() {
    return extractConversationId(currentFooter?.isConnected ? currentFooter : findMainComposerFooter());
  }

  function activeContextOfSnapshot() {
    const emptyCtx = {
      status: 'empty',
      usedTokens: null,
      maxTokens: null,
      usagePct: null,
      modelName: '',
      tokens: null,
      cacheHitRatePct: null,
      lastActivityMs: null,
      justCompacted: false,
      compactAdvice: { level: 'none', shouldNotify: false },
    };
    if (!snapshot || !snapshot.context) return emptyCtx;
    const pageConvId = currentPageConversationId();
    if (pageConvId !== (snapshot.conversationId ?? null)) {
      return emptyCtx;
    }
    return snapshot.context;
  }

  function emptyApiBucket(unavailable = false) {
    return {
      requests: 0,
      conversations: 0,
      uncachedIn: 0,
      cachedIn: 0,
      output: 0,
      thinking: 0,
      totalOut: 0,
      totalTokens: 0,
      costUsd: unavailable ? null : 0,
      unpricedRequests: 0,
      cacheHitRatePct: null,
    };
  }

  function effectiveApiUsage() {
    const raw = snapshot?.apiUsage;
    if (!raw || typeof raw !== 'object') return null;
    const isUnavailable = raw.status === 'unavailable';
    const pageConvId = currentPageConversationId();
    const convMatched = pageConvId === (snapshot?.conversationId ?? null);
    const scopedCurrent = convMatched ? raw.current : emptyApiBucket(isUnavailable);
    if (!localBudgetOverride) {
      return convMatched ? raw : { ...raw, current: scopedCurrent };
    }
    const scope = localBudgetOverride.scope === 'today' ? 'today' : 'month';
    const limitUsd = localBudgetOverride.limitUsd;
    const baselineSpentUsd = Number(localBudgetOverride.baselineSpentUsd || 0);
    if (isUnavailable) {
      return {
        ...raw,
        current: scopedCurrent,
        budget: {
          ...(raw.budget || {}),
          limitUsd,
          baselineSpentUsd,
          scope,
          spentUsd: null,
          remainingUsd: null,
          remainingPct: null,
        },
      };
    }
    const tracked = scope === 'today' ? Number(raw.today?.costUsd || 0) : Number(raw.month?.costUsd || 0);
    const spentUsd = Math.round((tracked + baselineSpentUsd) * 10000) / 10000;
    const remainingUsd = limitUsd !== null ? Math.round((limitUsd - spentUsd) * 10000) / 10000 : null;
    const remainingPct =
      limitUsd !== null && limitUsd > 0
        ? Math.max(0, Math.min(100, Math.round(((limitUsd - spentUsd) / limitUsd) * 100)))
        : null;
    return {
      ...raw,
      current: scopedCurrent,
      budget: {
        ...(raw.budget || {}),
        limitUsd,
        baselineSpentUsd,
        scope,
        spentUsd,
        remainingUsd,
        remainingPct,
      },
    };
  }

  function formatCompactTokens(num) {
    if (!Number.isFinite(num) || num < 0) return '--';
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(num >= 10_000_000 ? 1 : 2)}M`;
    if (num >= 1_000) return `${(num / 1_000).toFixed(num >= 100_000 ? 0 : 1)}K`;
    return String(Math.round(num));
  }

  function formatUsd(num) {
    if (!Number.isFinite(num)) return '--';
    const neg = num < 0;
    const abs = Math.abs(num);
    if (abs === 0) return '$0.00';
    if (abs < 0.01) return neg ? '-<$0.01' : '<$0.01';
    if (abs >= 1000) return `${neg ? '-' : ''}$${Math.round(abs).toLocaleString('en-US')}`;
    return `${neg ? '-' : ''}$${abs.toFixed(2)}`;
  }

  function formatUsdCompact(num) {
    if (!Number.isFinite(num)) return '--';
    const abs = Math.max(0, num);
    if (abs === 0) return '$0.00';
    if (abs < 0.01) return '<$0.01';
    if (abs >= 100) return `$${Math.round(abs)}`;
    return `$${abs.toFixed(2)}`;
  }

  function formatClockTime(tsMs) {
    if (!Number.isFinite(tsMs) || tsMs <= 0) return '';
    try {
      const d = new Date(tsMs);
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      return `${hh}:${mm}`;
    } catch {
      return '';
    }
  }

  function formatIdleAge(lastActivityMs, isZh) {
    if (!Number.isFinite(lastActivityMs) || lastActivityMs <= 0) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - lastActivityMs) / 1000));
    if (diffSec < 60) return isZh ? '刚刚活跃 · 缓存保温中' : 'Active · Cache warm';
    const mins = Math.floor(diffSec / 60);
    if (mins < 5) {
      return isZh ? `距上轮 ${mins}m · 缓存保温中` : `${mins}m idle · Cache warm`;
    }
    if (mins < 60) {
      return isZh ? `距上轮 ${mins}m · 缓存可能过期` : `${mins}m idle · Cache may expire`;
    }
    const hours = Math.floor(mins / 60);
    if (hours < 24) {
      return isZh ? `距上轮 ${hours}h · 缓存可能过期` : `${hours}h idle · Cache may expire`;
    }
    const days = Math.floor(hours / 24);
    return isZh ? `距上轮 ${days} 天 · 缓存已过期` : `${days}d idle · Cache expired`;
  }

  function ctxToneOf(pct) {
    if (pct == null || !Number.isFinite(pct)) return 'idle';
    if (pct >= 90) return 'crit';
    if (pct >= 75) return 'warn';
    return 'ok';
  }

  function quotaToneOf(pct) {
    if (pct == null || !Number.isFinite(pct)) return 'idle';
    if (pct < 20) return 'crit';
    if (pct < 50) return 'warn';
    return 'good';
  }

  function budgetToneOf(budget) {
    if (!budget || budget.limitUsd === null) return 'ok';
    if (budget.remainingUsd !== null && budget.remainingUsd <= 0) return 'crit';
    if (budget.remainingPct !== null && budget.remainingPct < 15) return 'crit';
    if (budget.remainingPct !== null && budget.remainingPct < 35) return 'warn';
    return 'good';
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function buildStyles() {
    return `
      :host {
        all: initial;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
        display: inline-flex;
        align-items: center;
      }
      * { box-sizing: border-box; }
      .root {
        --fg: #181c22;
        --muted: rgba(54, 62, 74, 0.62);
        --chip-bg: rgba(15, 23, 42, 0.05);
        --input-bg: rgba(255, 255, 255, 0.85);
        --track: rgba(15, 23, 42, 0.10);
        --divider: rgba(120, 128, 140, 0.18);
        --glass-bg: linear-gradient(160deg, rgba(255, 255, 255, 0.34) 0%, rgba(255, 255, 255, 0.08) 52%, rgba(240, 244, 250, 0.22) 100%);
        --glass-border: rgba(128, 136, 148, 0.34);
        --glass-hover-border: rgba(104, 114, 128, 0.50);
        --glass-shadow:
          0 6px 18px -6px rgba(30, 41, 59, 0.12),
          0 1px 4px rgba(30, 41, 59, 0.05),
          inset 0 1.2px 1.6px rgba(255, 255, 255, 0.96),
          inset 1px 0 1.2px rgba(255, 255, 255, 0.72),
          inset -1px -1px 2px rgba(132, 140, 154, 0.24);
        --glass-hover-shadow:
          0 10px 24px -6px rgba(30, 41, 59, 0.16),
          0 2px 6px rgba(30, 41, 59, 0.07),
          inset 0 1.2px 2px rgba(255, 255, 255, 1),
          inset -1px -1px 2.4px rgba(120, 130, 146, 0.32);
        --pop-bg: linear-gradient(160deg, rgba(255, 255, 255, 0.90) 0%, rgba(246, 249, 253, 0.82) 100%);
        --pop-border: rgba(134, 142, 154, 0.34);
        --pop-shadow:
          0 20px 46px -10px rgba(30, 41, 59, 0.18),
          0 4px 12px rgba(30, 41, 59, 0.06),
          inset 0 1px 1.5px rgba(255, 255, 255, 0.96),
          inset 0 -1px 2px rgba(132, 140, 154, 0.18);
        --tone-ok: #0A7AFF;
        --tone-good: #16A34A;
        --tone-warn: #D97706;
        --tone-crit: #DC2626;
        --tone-idle: #8A94A6;
        color: var(--fg);
        font-size: 12px;
        line-height: 1.35;
      }
      .root.is-dark {
        --fg: rgba(255, 255, 255, 0.93);
        --muted: rgba(220, 228, 240, 0.58);
        --chip-bg: rgba(255, 255, 255, 0.065);
        --input-bg: rgba(15, 19, 27, 0.72);
        --track: rgba(255, 255, 255, 0.13);
        --divider: rgba(200, 208, 220, 0.16);
        --glass-bg: linear-gradient(160deg, rgba(255, 255, 255, 0.09) 0%, rgba(255, 255, 255, 0.02) 55%, rgba(255, 255, 255, 0.06) 100%);
        --glass-border: rgba(186, 194, 206, 0.34);
        --glass-hover-border: rgba(216, 224, 236, 0.52);
        --glass-shadow:
          0 8px 22px -8px rgba(0, 0, 0, 0.48),
          0 1px 3px rgba(0, 0, 0, 0.24),
          inset 0 1px 1.2px rgba(255, 255, 255, 0.32),
          inset 1px 0 1.2px rgba(255, 255, 255, 0.15),
          inset -1px -1px 2px rgba(140, 150, 166, 0.22);
        --glass-hover-shadow:
          0 12px 28px -8px rgba(0, 0, 0, 0.56),
          inset 0 1px 1.5px rgba(255, 255, 255, 0.46),
          inset -1px -1px 2px rgba(160, 170, 188, 0.30);
        --pop-bg: linear-gradient(160deg, rgba(32, 37, 46, 0.90) 0%, rgba(22, 26, 34, 0.84) 100%);
        --pop-border: rgba(186, 194, 206, 0.30);
        --pop-shadow:
          0 22px 48px -10px rgba(0, 0, 0, 0.62),
          inset 0 1px 1.2px rgba(255, 255, 255, 0.24),
          inset 0 -1px 2px rgba(0, 0, 0, 0.28);
        --tone-ok: #64D2FF;
        --tone-good: #4ADE80;
        --tone-warn: #FBBF24;
        --tone-crit: #FB7185;
        --tone-idle: #94A3B8;
      }

      /* 样稿 C：呼吸微光极简岛 */
      .pill {
        display: inline-flex;
        align-items: center;
        gap: 9px;
        height: 27px;
        padding: 0 9.5px;
        border-radius: 9999px;
        background: var(--glass-bg);
        border: 1px solid var(--glass-border);
        box-shadow: var(--glass-shadow);
        backdrop-filter: url(#ag-hud-liquid-refract) blur(2.6px) saturate(175%) contrast(1.03);
        -webkit-backdrop-filter: blur(8px) saturate(180%);
        color: var(--fg);
        font: 600 11.5px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
        font-variant-numeric: tabular-nums;
        cursor: pointer;
        user-select: none;
        outline: none;
        margin-right: 4px;
        transition:
          box-shadow 0.18s ease,
          border-color 0.18s ease,
          opacity 0.18s ease;
      }
      .pill:hover,
      .pill.is-pinned {
        border-color: var(--glass-hover-border);
        box-shadow: var(--glass-hover-shadow);
      }
      .pill.is-snap-target {
        border-color: var(--tone-ok);
        box-shadow:
          0 0 0 2.5px rgba(10, 122, 255, 0.20),
          var(--glass-hover-shadow);
        transform: translateX(4px) scale(1.015);
      }
      .root.is-dark .pill.is-snap-target {
        box-shadow:
          0 0 0 2.5px rgba(100, 210, 255, 0.24),
          var(--glass-hover-shadow);
      }
      .pill.is-budget-crit {
        border-color: rgba(220, 38, 38, 0.62);
        box-shadow:
          0 0 0 2px rgba(220, 38, 38, 0.16),
          var(--glass-shadow);
      }
      .root.is-dark .pill.is-budget-crit {
        border-color: rgba(251, 113, 133, 0.68);
        box-shadow:
          0 0 0 2px rgba(251, 113, 133, 0.20),
          var(--glass-shadow);
      }
      .metric {
        display: inline-flex;
        align-items: center;
        gap: 4px;
      }
      .ring-svg {
        width: 15px;
        height: 15px;
        transform: rotate(-90deg);
        flex-shrink: 0;
      }
      @keyframes softPulse {
        0%, 100% { filter: drop-shadow(0 0 0px currentColor); opacity: 0.94; }
        50% { filter: drop-shadow(0 0 4px currentColor); opacity: 1; }
      }
      .ring-pulse {
        animation: softPulse 2.2s ease-in-out infinite;
      }

      /* 固定定位浮层：无位移缩放，一帧到位零晃动 */
      .overlay-box {
        position: fixed;
        border-radius: 16px;
        background: var(--pop-bg);
        border: 1px solid var(--pop-border);
        box-shadow: var(--pop-shadow);
        backdrop-filter: blur(22px) saturate(185%);
        -webkit-backdrop-filter: blur(22px) saturate(185%);
        color: var(--fg);
        z-index: 2147483642;
        visibility: hidden;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.12s ease;
      }
      .overlay-box.is-open {
        visibility: visible;
        opacity: 1;
        pointer-events: auto;
      }
      .popover {
        width: 492px;
        max-width: calc(100vw - 20px);
        padding: 14px 16px;
      }
      .pop-grid {
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(0, 1.18fr);
        gap: 14px;
        align-items: start;
      }
      .pop-grid > * {
        min-width: 0;
      }
      .pop-grid.single-col {
        grid-template-columns: 1fr;
      }
      .pop-col-right {
        min-width: 0;
        padding-left: 14px;
        border-left: 1px solid var(--divider);
      }
      .sec-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 6px;
      }
      .sec-title-wrap {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        min-width: 0;
      }
      .sec-title {
        font-weight: 600;
        font-size: 12px;
        white-space: nowrap;
        flex-shrink: 0;
      }
      .sec-val {
        font-weight: 600;
        font-size: 11.5px;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .sec-sub {
        font-size: 11px;
        color: var(--muted);
        margin-top: 4px;
      }
      .bar-track {
        height: 5px;
        width: 100%;
        border-radius: 9999px;
        background: var(--track);
        overflow: hidden;
      }
      .bar-fill {
        height: 100%;
        border-radius: 9999px;
        transition: width 0.24s ease;
      }
      .token-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 6px;
        margin-top: 8px;
      }
      .token-chip {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        padding: 5px 8px;
        border-radius: 8px;
        background: var(--chip-bg);
        font-size: 11px;
        white-space: nowrap;
      }
      .token-chip .lbl { color: var(--muted); white-space: nowrap; }
      .token-chip .val { font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
      .cache-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-top: 8px;
        font-size: 11px;
        white-space: nowrap;
      }
      .pool-list {
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .pool-card {
        border-radius: 10px;
        padding: 7px 8px;
        background: var(--chip-bg);
        border: 1px solid transparent;
        display: flex;
        flex-direction: column;
        gap: 5px;
      }
      .pool-card.is-active {
        border-color: var(--tone-ok);
      }
      .pool-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        font-size: 11.5px;
        font-weight: 600;
      }
      .pool-tag {
        font-size: 10px;
        padding: 1px 6px;
        border-radius: 9999px;
        background: rgba(10, 122, 255, 0.14);
        color: var(--tone-ok);
        font-weight: 600;
        white-space: nowrap;
        flex-shrink: 0;
      }
      .pool-tag.is-muted {
        background: var(--chip-bg);
        color: var(--muted);
      }
      .bucket-row {
        display: flex;
        flex-direction: column;
        gap: 3px;
      }
      .bucket-meta {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 10.5px;
        white-space: nowrap;
      }
      .bucket-meta .lbl { color: var(--muted); }
      .bucket-meta .val { font-weight: 600; font-variant-numeric: tabular-nums; }

      /* Google AI Studio API 面板 */
      .api-card {
        min-width: 0;
        border-radius: 11px;
        padding: 9px 10px;
        background: var(--chip-bg);
        border: 1px solid rgba(10, 122, 255, 0.30);
        display: flex;
        flex-direction: column;
        gap: 7px;
      }
      .root.is-dark .api-card {
        border-color: rgba(100, 210, 255, 0.30);
      }
      .api-card.is-warn {
        border-color: rgba(217, 119, 6, 0.50);
      }
      .root.is-dark .api-card.is-warn {
        border-color: rgba(251, 191, 36, 0.45);
      }
      .api-card.is-crit {
        border-color: rgba(220, 38, 38, 0.60);
      }
      .root.is-dark .api-card.is-crit {
        border-color: rgba(251, 113, 133, 0.58);
      }
      .api-alert-banner {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        padding: 5px 8px;
        border-radius: 7px;
        background: rgba(220, 38, 38, 0.10);
        border: 1px solid rgba(220, 38, 38, 0.26);
        color: var(--tone-crit);
        font-size: 10.5px;
        font-weight: 600;
      }
      .root.is-dark .api-alert-banner {
        background: rgba(251, 113, 133, 0.14);
        border-color: rgba(251, 113, 133, 0.30);
      }
      .api-cap-guide {
        display: flex;
        flex-direction: column;
        gap: 3px;
        padding: 6px 8px;
        border-radius: 7px;
        background: rgba(10, 122, 255, 0.08);
        border: 1px solid rgba(10, 122, 255, 0.20);
        font-size: 10px;
        color: var(--muted);
        line-height: 1.4;
        min-width: 0;
        overflow-wrap: anywhere;
      }
      .api-cap-guide .api-link {
        white-space: normal;
      }
      .root.is-dark .api-cap-guide {
        background: rgba(100, 210, 255, 0.10);
        border-color: rgba(100, 210, 255, 0.22);
      }
      .api-link {
        font-size: 10.5px;
        color: var(--tone-ok);
        text-decoration: none;
        font-weight: 500;
        white-space: nowrap;
      }
      .api-link:hover { text-decoration: underline; }
      .api-hero {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 8px;
      }
      .api-hero-amount {
        font-size: 18px;
        font-weight: 700;
        letter-spacing: -0.02em;
        font-variant-numeric: tabular-nums;
        line-height: 1.1;
      }
      .api-hero-sub {
        font-size: 10.5px;
        color: var(--muted);
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .api-budget-box {
        display: flex;
        flex-direction: column;
        gap: 4px;
        padding-top: 4px;
        border-top: 1px solid var(--divider);
      }
      .api-budget-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        font-size: 10.5px;
      }
      .api-budget-btn {
        background: transparent;
        border: 1px dashed var(--divider);
        border-radius: 7px;
        color: var(--muted);
        font-size: 10.5px;
        padding: 4px 8px;
        cursor: pointer;
        text-align: center;
        transition: color 0.15s ease, border-color 0.15s ease;
      }
      .api-budget-btn:hover {
        color: var(--fg);
        border-color: var(--tone-ok);
      }
      .api-inline-btn {
        background: transparent;
        border: none;
        color: var(--tone-ok);
        font-size: 10.5px;
        font-weight: 500;
        cursor: pointer;
        padding: 0 2px;
      }
      .api-inline-btn:hover { text-decoration: underline; }
      .api-form {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding-top: 5px;
        border-top: 1px solid var(--divider);
      }
      .api-form-row {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 6px;
      }
      .api-field {
        display: flex;
        flex-direction: column;
        gap: 2px;
        font-size: 10px;
        color: var(--muted);
      }
      .api-input {
        width: 100%;
        height: 24px;
        padding: 0 6px;
        border-radius: 6px;
        border: 1px solid var(--divider);
        background: var(--input-bg);
        color: var(--fg);
        font: 500 11px/1 -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif;
        font-variant-numeric: tabular-nums;
        outline: none;
      }
      .api-input:focus {
        border-color: var(--tone-ok);
      }
      .api-scope-row {
        display: flex;
        align-items: center;
        gap: 4px;
      }
      .api-scope-btn {
        flex: 1;
        height: 22px;
        border-radius: 6px;
        border: 1px solid var(--divider);
        background: transparent;
        color: var(--muted);
        font-size: 10.5px;
        cursor: pointer;
      }
      .api-scope-btn.is-active {
        border-color: var(--tone-ok);
        color: var(--tone-ok);
        background: rgba(10, 122, 255, 0.10);
        font-weight: 600;
      }
      .api-form-actions {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 6px;
      }
      .api-save-btn {
        border: none;
        border-radius: 6px;
        padding: 4px 10px;
        background: var(--tone-ok);
        color: #fff;
        font-size: 10.5px;
        font-weight: 600;
        cursor: pointer;
      }
      .root.is-dark .api-save-btn {
        color: #0b1220;
      }
      .api-ghost-btn {
        border: none;
        background: transparent;
        color: var(--muted);
        font-size: 10.5px;
        padding: 4px 6px;
        cursor: pointer;
      }
      .api-ghost-btn:hover { color: var(--fg); }
      .api-mini-grid {
        display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
        gap: 6px;
      }
      .api-mini-chip {
        min-width: 0;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 4px;
        padding: 4px 7px;
        border-radius: 7px;
        background: rgba(120, 128, 140, 0.08);
        font-size: 10.5px;
        white-space: nowrap;
      }
      .api-mini-chip .lbl { color: var(--muted); }
      .api-mini-chip .val { font-weight: 600; font-variant-numeric: tabular-nums; }
      .api-foot-note {
        font-size: 10px;
        color: var(--muted);
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
      }
      .sub-quota-section {
        margin-top: 8px;
        padding-top: 7px;
        border-top: 1px solid var(--divider);
      }
      .sub-quota-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        font-size: 10.5px;
        color: var(--muted);
        margin-bottom: 5px;
      }
      .sub-pool-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        font-size: 10.5px;
        padding: 3px 0;
        font-variant-numeric: tabular-nums;
      }
      .sub-pool-name {
        font-weight: 600;
        color: var(--fg);
      }

      /* 智能压缩上下文提醒轻气泡 */
      .toast {
        width: 286px;
        max-width: calc(100vw - 20px);
        padding: 11px 12px;
        border-radius: 14px;
      }
      .toast.tone-warn { border-color: rgba(217, 119, 6, 0.45); }
      .root.is-dark .toast.tone-warn { border-color: rgba(251, 191, 36, 0.40); }
      .toast.tone-crit { border-color: rgba(220, 38, 38, 0.50); }
      .root.is-dark .toast.tone-crit { border-color: rgba(251, 113, 133, 0.48); }
      .toast-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .toast-title {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        font-weight: 600;
        font-size: 12px;
      }
      .toast-dot {
        width: 6px;
        height: 6px;
        border-radius: 9999px;
        flex-shrink: 0;
      }
      .toast-close {
        background: transparent;
        border: none;
        color: var(--muted);
        cursor: pointer;
        padding: 2px 4px;
        font-size: 12px;
        line-height: 1;
      }
      .toast-close:hover { color: var(--fg); }
      .toast-desc {
        margin: 6px 0 9px;
        font-size: 11px;
        color: var(--muted);
        line-height: 1.45;
      }
      .toast-actions {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
      }
      .toast-primary {
        border: none;
        border-radius: 8px;
        padding: 5px 10px;
        font-size: 11px;
        font-weight: 600;
        color: #fff;
        cursor: pointer;
        transition: opacity 0.16s ease;
      }
      .toast-primary:hover { opacity: 0.92; }
      .toast-dismiss {
        background: transparent;
        border: none;
        color: var(--muted);
        font-size: 11px;
        cursor: pointer;
        padding: 4px 2px;
      }
      .toast-dismiss:hover { color: var(--fg); }
    `;
  }

  function createLensFilterSvgMarkup() {
    const mapSvg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 140 60">` +
      `<defs>` +
      `<linearGradient id="rx" x1="0" y1="0" x2="1" y2="0">` +
      `<stop offset="0%" stop-color="rgb(255,128,128)"/>` +
      `<stop offset="22%" stop-color="rgb(128,128,128)"/>` +
      `<stop offset="78%" stop-color="rgb(128,128,128)"/>` +
      `<stop offset="100%" stop-color="rgb(0,128,128)"/>` +
      `</linearGradient>` +
      `<linearGradient id="gy" x1="0" y1="0" x2="0" y2="1">` +
      `<stop offset="0%" stop-color="rgb(128,255,128)"/>` +
      `<stop offset="26%" stop-color="rgb(128,128,128)"/>` +
      `<stop offset="74%" stop-color="rgb(128,128,128)"/>` +
      `<stop offset="100%" stop-color="rgb(128,0,128)"/>` +
      `</linearGradient>` +
      `</defs>` +
      `<rect width="140" height="60" rx="30" fill="rgb(128,128,128)"/>` +
      `<rect width="140" height="60" rx="30" fill="url(#rx)"/>` +
      `<rect width="140" height="60" rx="30" fill="url(#gy)" opacity="0.55"/>` +
      `</svg>`;
    const uri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(mapSvg)}`;
    return (
      `<svg aria-hidden="true" width="0" height="0" style="position:absolute;width:0;height:0;opacity:0;pointer-events:none;">` +
      `<defs><filter id="ag-hud-liquid-refract" x="-10%" y="-10%" width="120%" height="120%" color-interpolation-filters="sRGB">` +
      `<feImage href="${uri}" result="lensMap" preserveAspectRatio="none"/>` +
      `<feDisplacementMap in="SourceGraphic" in2="lensMap" scale="6" xChannelSelector="R" yChannelSelector="G"/>` +
      `</filter></defs></svg>`
    );
  }

  function findComposerEditableInput() {
    const footer = currentFooter?.isConnected ? currentFooter : findMainComposerFooter();
    let scope = footer?.parentElement || null;
    for (let depth = 0; depth < 4 && scope; depth++) {
      const candidate =
        scope.querySelector?.('textarea:not([disabled])') ||
        scope.querySelector?.('[contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]');
      if (candidate && isElementVisible(candidate)) return candidate;
      scope = scope.parentElement;
    }
    return null;
  }

  function readComposerDraftText(input) {
    if (!input) return '';
    if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
      return String(input.value || '').trim();
    }
    return String(input.textContent || '').trim();
  }

  function insertCompactCommand() {
    const cmd = '/compact';
    if (snapshot && currentPageConversationId() !== (snapshot.conversationId ?? null)) {
      return 'stale';
    }
    const input = findComposerEditableInput();
    if (input) {
      const existingDraft = readComposerDraftText(input);
      if (existingDraft && existingDraft !== cmd) {
        try {
          navigator.clipboard?.writeText?.(cmd);
          return 'draft-copied';
        } catch {
          return 'draft-kept';
        }
      }
      try {
        input.focus();
        if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
          const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(input, cmd);
          else input.value = cmd;
          input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: cmd }));
          input.setSelectionRange?.(cmd.length, cmd.length);
          return 'filled';
        }
        if (input.isContentEditable || input.getAttribute?.('contenteditable')) {
          const sel = window.getSelection?.();
          if (sel && document.createRange) {
            const range = document.createRange();
            range.selectNodeContents(input);
            sel.removeAllRanges();
            sel.addRange(range);
          }
          const ok = typeof document.execCommand === 'function' && document.execCommand('insertText', false, cmd);
          if (!ok) {
            input.textContent = cmd;
            input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: cmd }));
          }
          return 'filled';
        }
      } catch {}
    }
    try {
      navigator.clipboard?.writeText?.(cmd);
      return 'copied';
    } catch {
      return 'failed';
    }
  }

  function positionOverlayAbovePill(boxEl) {
    if (!boxEl || !hostEl || !hostEl.isConnected) return;
    const pillRect = hostEl.getBoundingClientRect();
    const boxRect = boxEl.getBoundingClientRect();
    // 优先用未受缩放变换影响的真实布局宽高，杜绝二次测量向左侧跳动
    const width = boxEl.offsetWidth || boxRect.width || (boxEl.classList.contains('popover') ? 492 : 286);
    const height = boxEl.offsetHeight || boxRect.height || 180;
    let left = pillRect.right - width;
    if (left < 10) left = 10;
    if (left + width > window.innerWidth - 10) left = Math.max(10, window.innerWidth - width - 10);
    let top = pillRect.top - height - 10;
    if (top < 10) top = Math.min(window.innerHeight - height - 10, pillRect.bottom + 10);
    boxEl.style.left = `${Math.round(left)}px`;
    boxEl.style.top = `${Math.round(top)}px`;
  }

  function shouldShowCompactToast() {
    if (!enabled || !snapshot || !hostEl?.isConnected) return null;
    if (pinned) return null;
    const ctx = activeContextOfSnapshot();
    const advice = ctx?.compactAdvice;
    if (!advice || !advice.shouldNotify || advice.level === 'none') return null;
    const convKey = currentPageConversationId() || '__default__';
    const dismissed = dismissedLevels.get(convKey);
    if (advice.level === 'warn' && (dismissed === 'warn' || dismissed === 'critical')) return null;
    if (advice.level === 'critical' && dismissed === 'critical') return null;
    return advice.level;
  }

  function updateDismissReset() {
    if (!snapshot) return;
    const pageConvId = currentPageConversationId();
    if (pageConvId !== (snapshot.conversationId ?? null)) return;
    const convKey = pageConvId || '__default__';
    const pct = snapshot.context?.usagePct;
    const justCompacted = Boolean(snapshot.context?.justCompacted);
    if (justCompacted || (Number.isFinite(pct) && pct < 65)) {
      dismissedLevels.delete(convKey);
    }
  }

  function syncThemeClass() {
    const isDark = typeof detectDarkTheme === 'function' ? Boolean(detectDarkTheme()) : false;
    if (isDark === lastDark) return;
    lastDark = isDark;
    const r1 = pillShadow?.querySelector('.root');
    const r2 = overlayShadow?.querySelector('.root');
    if (r1) r1.classList.toggle('is-dark', isDark);
    if (r2) r2.classList.toggle('is-dark', isDark);
    try {
      onThemeChange?.(isDark);
    } catch {}
  }

  function submitBudgetChange({ limitUsd, baselineSpentUsd, scope }) {
    budgetSeq += 1;
    const normalized = {
      requestId: `${docToken}-${budgetSeq}`,
      limitUsd: Number.isFinite(limitUsd) && limitUsd > 0 ? Math.round(limitUsd * 10000) / 10000 : null,
      baselineSpentUsd: Number.isFinite(baselineSpentUsd) && baselineSpentUsd >= 0 ? Math.round(baselineSpentUsd * 10000) / 10000 : 0,
      scope: scope === 'today' ? 'today' : 'month',
    };
    pendingBudgetUpdate = normalized;
    localBudgetOverride = normalized;
    budgetErrorText = '';
    editingBudget = false;
    lastRenderKey = '';
    lastPopoverHtml = '';
    renderPill();
  }

  function renderApiSection(apiUsage, isZh) {
    const isUnavailable = apiUsage.status === 'unavailable';
    const today = apiUsage.today || {};
    const month = apiUsage.month || {};
    const current = apiUsage.current || {};
    const budget = apiUsage.budget || {};
    const hasBudget = budget.limitUsd !== null && Number.isFinite(budget.limitUsd) && budget.limitUsd > 0;
    const bTone = isUnavailable ? 'idle' : budgetToneOf(budget);
    const overBudget = !isUnavailable && hasBudget && Number.isFinite(budget.remainingUsd) && budget.remainingUsd < 0;

    if (isUnavailable) {
      return `
        <div class="sec-head">
          <span class="sec-title-wrap">
            <span class="sec-title">Google AI Studio</span>
            <span class="pool-tag ${apiUsage.active ? '' : 'is-muted'}">${apiUsage.active ? 'API Key' : (isZh ? '不可用' : 'Unavailable')}</span>
          </span>
          <a class="api-link" href="${SPEND_CAP_URL}" target="_blank" rel="noopener noreferrer">${isZh ? '支出上限/账单 ↗' : 'Spend Cap ↗'}</a>
        </div>
        <div class="api-card">
          <div class="api-hero">
            <div>
              <div style="font-size:10px;color:var(--muted);margin-bottom:2px;">${isZh ? '今日预估花费' : "Today's est. spend"}</div>
              <div class="api-hero-amount" style="color:var(--tone-idle);">--</div>
            </div>
            <div class="api-hero-sub">${isZh ? '统计暂不可用' : 'Stats unavailable'}</div>
          </div>
          <div class="sec-sub" style="margin-top:0;">
            ${isZh ? '暂无法读取本机对话数据库（需 Node.js 22.13+ 内置 SQLite），未计入零花费。' : 'Local conversation DB unavailable (Node.js 22.13+ SQLite required).'}
          </div>
        </div>
      `;
    }

    const topModel = Array.isArray(today.byModel) && today.byModel.length ? today.byModel[0] : null;
    const cacheText = Number.isFinite(today.cacheHitRatePct)
      ? `${isZh ? '缓存命中' : 'Cache'} ${Math.round(today.cacheHitRatePct)}%`
      : '';
    const modelText = topModel ? `${topModel.model}${today.byModel.length > 1 ? ` +${today.byModel.length - 1}` : ''}` : '';
    const errHtml = budgetErrorText
      ? `<div style="font-size:10px;color:var(--tone-crit);">${escapeHtml(budgetErrorText)}</div>`
      : '';

    let budgetHtml = '';
    if (editingBudget) {
      const limitVal = budgetDraftLimit;
      const baseVal = budgetDraftBase;
      const activeScope = budgetDraftScope === 'today' ? 'today' : 'month';
      budgetHtml = `
        <div class="api-form" data-role="budget-form">
          <div class="api-cap-guide">
            <a class="api-link" href="${SPEND_CAP_URL}" target="_blank" rel="noopener noreferrer">${isZh ? '① 去 AI Studio 设支出上限 ↗' : '1. Set Spend Cap in AI Studio ↗'}</a>
            <span>${isZh ? '② 下方填同一金额，接近上限时本机自动标红' : '2. Enter the same cap below for local red alerts'}</span>
          </div>
          <div class="api-form-row">
            <label class="api-field">
              <span>${isZh ? '预警上限 (USD)' : 'Alert cap (USD)'}</span>
              <input type="number" step="any" min="0" class="api-input" data-field="limit" value="${escapeHtml(limitVal)}" placeholder="50" />
            </label>
            <label class="api-field">
              <span>${isZh ? '已用校准 (USD)' : 'Prior spend'}</span>
              <input type="number" step="any" min="0" class="api-input" data-field="baseline" value="${escapeHtml(baseVal)}" placeholder="0" />
            </label>
          </div>
          <div class="api-scope-row">
            <button type="button" class="api-scope-btn ${activeScope === 'month' ? 'is-active' : ''}" data-action="scope-month">${isZh ? '按本月统计' : 'This month'}</button>
            <button type="button" class="api-scope-btn ${activeScope === 'today' ? 'is-active' : ''}" data-action="scope-today">${isZh ? '仅按今日' : 'Today only'}</button>
          </div>
          <div class="api-form-actions">
            ${hasBudget ? `<button type="button" class="api-ghost-btn" data-action="budget-clear">${isZh ? '清除' : 'Clear'}</button>` : ''}
            <button type="button" class="api-ghost-btn" data-action="budget-cancel">${isZh ? '取消' : 'Cancel'}</button>
            <button type="button" class="api-save-btn" data-action="budget-save">${isZh ? '保存' : 'Save'}</button>
          </div>
        </div>
      `;
    } else if (hasBudget) {
      const remPct = Number.isFinite(budget.remainingPct) ? budget.remainingPct : 0;
      const scopeLabel = budget.scope === 'today' ? (isZh ? '按今日' : 'Today') : (isZh ? '按本月' : 'Month');
      const remLabel = overBudget ? (isZh ? '已超预算' : 'Over cap') : (isZh ? '剩余预算' : 'Remaining');
      const alertBannerHtml =
        bTone === 'crit'
          ? `<div class="api-alert-banner"><span>${
              overBudget
                ? (isZh ? `已超出上限 ${escapeHtml(formatUsd(Math.abs(budget.remainingUsd)))}` : `Over cap by ${escapeHtml(formatUsd(Math.abs(budget.remainingUsd)))}`)
                : (isZh ? `接近预算上限 · 仅剩 ${escapeHtml(formatUsd(budget.remainingUsd))} (${remPct}%)` : `Near cap · ${escapeHtml(formatUsd(budget.remainingUsd))} left (${remPct}%)`)
            }</span><a class="api-link" style="color:var(--tone-crit);" href="${SPEND_CAP_URL}" target="_blank" rel="noopener noreferrer">${isZh ? '去调整 ↗' : 'Adjust ↗'}</a></div>`
          : '';
      budgetHtml = `
        <div class="api-budget-box">
          ${alertBannerHtml}
          <div class="api-budget-row">
            <span style="color:var(--muted);">${escapeHtml(remLabel)} · ${escapeHtml(scopeLabel)}</span>
            <span style="font-weight:600;color:var(--tone-${bTone});font-variant-numeric:tabular-nums;">
              ${escapeHtml(formatUsd(budget.remainingUsd))} / ${escapeHtml(formatUsd(budget.limitUsd))}
            </span>
          </div>
          <div class="bar-track"><div class="bar-fill" style="width:${remPct}%;background:var(--tone-${bTone});"></div></div>
          <div class="api-budget-row">
            <span style="font-size:10px;color:var(--muted);">${isZh ? '已估算消耗' : 'Est. spent'} ${escapeHtml(formatUsd(budget.spentUsd))}</span>
            <button type="button" class="api-inline-btn" data-action="budget-edit">${isZh ? '调整上限' : 'Edit'}</button>
          </div>
        </div>
      `;
    } else {
      budgetHtml = `
        <div style="display:flex;align-items:center;gap:6px;">
          <a class="api-budget-btn" style="flex:1;text-decoration:none;color:var(--tone-ok);border-style:solid;border-color:rgba(10,122,255,0.28);" href="${SPEND_CAP_URL}" target="_blank" rel="noopener noreferrer">
            ${isZh ? '去谷歌设支出上限 ↗' : 'Set Cap in Google ↗'}
          </a>
          <button type="button" class="api-budget-btn" style="flex:1;" data-action="budget-edit">
            ${isZh ? '+ 同步本地预警' : '+ Local alert cap'}
          </button>
        </div>
      `;
    }

    const reqText = isZh ? `${today.requests || 0} 次` : `${today.requests || 0} req`;
    const convSuffix = today.conversations
      ? (isZh ? ` · ${today.conversations} 对话` : ` · ${today.conversations} chat`)
      : '';
    const isIncomplete = Boolean(apiUsage.incomplete);
    const partialTagHtml = isIncomplete
      ? `<span class="pool-tag is-muted">${isZh ? '部分统计' : 'Partial'}</span>`
      : '';
    const hasUnpriced =
      (today.unpricedRequests || 0) > 0 || (month.unpricedRequests || 0) > 0 || (current.unpricedRequests || 0) > 0;
    const partialNoteText = isIncomplete
      ? apiUsage.readFailures > 0
        ? (isZh ? `${apiUsage.readFailures} 个对话库暂未读出，为部分估算` : `${apiUsage.readFailures} DB unreadable · partial est.`)
        : hasUnpriced
          ? (isZh ? '含未定价模型，为部分估算' : 'Includes unpriced models · partial est.')
          : (isZh ? '部分记录缺时间戳，为部分估算' : 'Some records lack timestamps · partial est.')
      : '';

    const cardToneClass = hasBudget && (bTone === 'crit' || bTone === 'warn') ? ` is-${bTone}` : '';

    return `
      <div class="sec-head">
        <span class="sec-title-wrap">
          <span class="sec-title">Google AI Studio</span>
          <span class="pool-tag ${apiUsage.active ? '' : 'is-muted'}">${apiUsage.active ? 'API Key' : (isZh ? '今日已用' : 'Used')}</span>
          ${partialTagHtml}
        </span>
        <a class="api-link" href="${SPEND_CAP_URL}" target="_blank" rel="noopener noreferrer">${isZh ? '账单 ↗' : 'Spend ↗'}</a>
      </div>
      <div class="api-card${cardToneClass}">
        <div class="api-hero">
          <div>
            <div style="font-size:10px;color:var(--muted);margin-bottom:2px;">${isZh ? '今日预估花费' : "Today's est. spend"}${escapeHtml(convSuffix)}</div>
            <div class="api-hero-amount" style="color:${hasBudget ? `var(--tone-${bTone})` : 'var(--fg)'};">${escapeHtml(formatUsd(today.costUsd ?? 0))}</div>
          </div>
          <div class="api-hero-sub">${isZh ? '本月' : 'Month'} ${escapeHtml(formatUsd(month.costUsd ?? 0))}</div>
        </div>
        ${budgetHtml}
        ${errHtml}
        <div class="api-mini-grid">
          <div class="api-mini-chip"><span class="lbl">${isZh ? '本对话' : 'Chat'}</span><span class="val">${escapeHtml(formatUsd(current.costUsd ?? 0))}</span></div>
          <div class="api-mini-chip"><span class="lbl">${isZh ? '今日调用' : 'Calls'}</span><span class="val">${escapeHtml(reqText)}</span></div>
          <div class="api-mini-chip"><span class="lbl">${isZh ? '新输入' : 'Input'}</span><span class="val">${formatCompactTokens(today.uncachedIn ?? 0)}</span></div>
          <div class="api-mini-chip"><span class="lbl">${isZh ? '输出' : 'Output'}</span><span class="val">${formatCompactTokens(today.totalOut ?? 0)}</span></div>
        </div>
        ${
          partialNoteText
            ? `<div class="api-foot-note"><span>${escapeHtml(partialNoteText)}</span><span>${escapeHtml(cacheText)}</span></div>`
            : modelText || cacheText
              ? `<div class="api-foot-note"><span>${escapeHtml(modelText || (isZh ? '按公开费率估算' : 'Est. by public rates'))}</span><span>${escapeHtml(cacheText)}</span></div>`
              : `<div class="api-foot-note"><span>${isZh ? '发送消息后自动按公开费率统计' : 'Estimates by public API rates'}</span><span></span></div>`
        }
      </div>
    `;
  }

  function renderCompactSubscriptionPools(quota, isZh) {
    const pools = Array.isArray(quota.pools) ? quota.pools : [];
    if (!pools.length || quota.status === 'paygo') return '';
    const rowsHtml = pools
      .map((p) => {
        const parts = [];
        if (p.fiveHour) {
          const t5 = quotaToneOf(p.fiveHour.pct);
          parts.push(`<span style="color:var(--tone-${t5});font-weight:600;">5h ${p.fiveHour.pct}%</span>`);
        }
        if (p.weekly) {
          const t7 = quotaToneOf(p.weekly.pct);
          const resetHint = p.weekly.pct === 0 && p.weekly.resetText && p.weekly.resetText !== '--' ? ` (${escapeHtml(p.weekly.resetText)})` : '';
          parts.push(`<span style="color:var(--tone-${t7});font-weight:600;">${isZh ? '周' : 'Wk'} ${p.weekly.pct}%${resetHint}</span>`);
        }
        return `
          <div class="sub-pool-row">
            <span class="sub-pool-name">${escapeHtml(p.title)}</span>
            <span>${parts.join(' <span style="color:var(--muted);">·</span> ')}</span>
          </div>
        `;
      })
      .join('');
    return `
      <div class="sub-quota-section">
        <div class="sub-quota-head">
          <span>${isZh ? '谷歌订阅额度' : 'Google Plan Quota'}</span>
          <span>${quota.status === 'ready' ? (isZh ? '本机同步' : 'Synced') : '--'}</span>
        </div>
        ${rowsHtml}
      </div>
    `;
  }

  function renderPopoverContent(isZh) {
    const ctx = activeContextOfSnapshot();
    const quota = snapshot?.quota || { status: 'unavailable', pools: [] };
    const apiUsage = effectiveApiUsage();
    const showApiCard = Boolean(apiUsage?.active);

    const ctxPctRaw = Number.isFinite(ctx.usagePct) ? ctx.usagePct : null;
    const ctxPct = ctxPctRaw == null ? null : Math.round(ctxPctRaw);
    const ctxTone = ctxToneOf(ctxPctRaw);
    const barW = ctxPctRaw == null ? 0 : Math.max(0, Math.min(100, ctxPctRaw));
    const usedText = formatCompactTokens(ctx.usedTokens);
    const maxText = formatCompactTokens(ctx.maxTokens);
    const pctText = ctxPct == null ? '--' : `${ctxPct}%`;
    const cachePct = Number.isFinite(ctx.cacheHitRatePct) ? Math.round(ctx.cacheHitRatePct) : null;

    let ctxStatusLine = '';
    if (ctx.justCompacted) {
      ctxStatusLine = isZh ? '刚刚完成上下文压缩，等待下一轮统计' : 'Compacted · awaiting next turn';
    } else if (ctx.status === 'empty') {
      ctxStatusLine = isZh ? '新对话 · 发送首条消息后统计' : 'New chat · stats after first turn';
    } else if (ctx.status === 'unavailable') {
      ctxStatusLine = isZh ? '暂未读取到本机对话记录' : 'Conversation database unavailable';
    } else if (ctxPct != null && ctxPct >= 90) {
      ctxStatusLine = isZh ? '接近上限 · 建议立即输入 /compact 压缩' : 'Near limit · run /compact soon';
    } else if (ctxPct != null && ctxPct >= 75) {
      ctxStatusLine = isZh ? '占用偏高 · 建议适时压缩上下文' : 'Elevated · consider /compact';
    } else {
      ctxStatusLine = isZh ? '状态充裕' : 'Healthy';
    }

    const tok = ctx.tokens;
    const tokensHtml = tok
      ? `
        <div class="token-grid">
          <div class="token-chip"><span class="lbl">${isZh ? '新输入' : 'Uncached'}</span><span class="val">${formatCompactTokens(tok.uncachedIn)}</span></div>
          <div class="token-chip"><span class="lbl">${isZh ? '缓存读取' : 'Cache read'}</span><span class="val">${formatCompactTokens(tok.cachedIn)}</span></div>
          <div class="token-chip"><span class="lbl">${isZh ? '回复输出' : 'Output'}</span><span class="val">${formatCompactTokens(tok.output)}</span></div>
          <div class="token-chip"><span class="lbl">${isZh ? '深度思考' : 'Thinking'}</span><span class="val">${formatCompactTokens(tok.thinking)}</span></div>
        </div>
        <div class="cache-row">
          <span style="color:var(--muted);">${escapeHtml(formatIdleAge(ctx.lastActivityMs, isZh))}</span>
          <span style="font-weight:600;color:var(--tone-${cachePct != null && cachePct >= 70 ? 'good' : 'warn'});">
            ${isZh ? '命中' : 'Cache'} ${cachePct == null ? '--' : `${cachePct}%`}
          </span>
        </div>
      `
      : `<div class="sec-sub">${isZh ? '暂无本轮 Token 明细' : 'No turn token breakdown yet'}</div>`;

    const leftCol = `
      <div>
        <div class="sec-head">
          <span class="sec-title">${isZh ? '当前上下文' : 'Context'}</span>
          <span class="sec-val" style="color:var(--tone-${ctxTone});">${usedText} / ${maxText} (${pctText})</span>
        </div>
        <div class="bar-track"><div class="bar-fill" style="width:${barW}%;background:var(--tone-${ctxTone});"></div></div>
        <div class="sec-sub">${escapeHtml(ctxStatusLine)}</div>
        ${tokensHtml}
      </div>
    `;

    const showRightCol = showApiCard || quota.status !== 'paygo';
    let rightCol = '';
    if (showApiCard) {
      rightCol = `
        <div class="pop-col-right">
          ${renderApiSection(apiUsage, isZh)}
          ${renderCompactSubscriptionPools(quota, isZh)}
        </div>
      `;
    } else if (showRightCol) {
      const syncLabel = quota.stale && quota.updatedAtMs
        ? (isZh ? `缓存于 ${formatClockTime(quota.updatedAtMs)}` : `Cached ${formatClockTime(quota.updatedAtMs)}`)
        : quota.status === 'ready'
          ? (isZh ? '本机实时同步' : 'Live local sync')
          : (isZh ? '暂未获取额度' : 'Unavailable');

      const pools = Array.isArray(quota.pools) ? quota.pools : [];
      const poolsHtml = pools.length
        ? pools
            .map((p) => {
              const rows = [];
              if (p.fiveHour) {
                const t5 = quotaToneOf(p.fiveHour.pct);
                rows.push(`
                  <div class="bucket-row">
                    <div class="bucket-meta">
                      <span class="lbl">${isZh ? '5h 额度' : '5h'} · ${escapeHtml(p.fiveHour.resetText || '--')}</span>
                      <span class="val" style="color:var(--tone-${t5});">${p.fiveHour.pct}%</span>
                    </div>
                    <div class="bar-track"><div class="bar-fill" style="width:${p.fiveHour.pct}%;background:var(--tone-${t5});"></div></div>
                  </div>
                `);
              }
              if (p.weekly) {
                const t7 = quotaToneOf(p.weekly.pct);
                rows.push(`
                  <div class="bucket-row">
                    <div class="bucket-meta">
                      <span class="lbl">${isZh ? '每周额度' : 'Weekly'} · ${escapeHtml(p.weekly.resetText || '--')}</span>
                      <span class="val" style="color:var(--tone-${t7});">${p.weekly.pct}%</span>
                    </div>
                    <div class="bar-track"><div class="bar-fill" style="width:${p.weekly.pct}%;background:var(--tone-${t7});"></div></div>
                  </div>
                `);
              }
              return `
                <div class="pool-card ${p.active ? 'is-active' : ''}">
                  <div class="pool-head">
                    <span>${escapeHtml(p.title)}</span>
                    ${p.active ? `<span class="pool-tag">${isZh ? '当前' : 'Active'}</span>` : ''}
                  </div>
                  ${rows.join('')}
                </div>
              `;
            })
            .join('')
        : `<div class="sec-sub">${isZh ? '暂未读取到谷歌额度信息，稍后自动重试。' : 'Quota temporarily unavailable, retrying automatically.'}</div>`;

      rightCol = `
        <div class="pop-col-right">
          <div class="sec-head">
            <span class="sec-title">${isZh ? '谷歌剩余额度' : 'Google Quota'}</span>
            <span style="font-size:10.5px;color:var(--muted);">${escapeHtml(syncLabel)}</span>
          </div>
          <div class="pool-list">${poolsHtml}</div>
        </div>
      `;
    }

    return `<div class="pop-grid ${showRightCol ? '' : 'single-col'}">${leftCol}${rightCol}</div>`;
  }

  function bindPopoverActions(popEl) {
    const editBtn = popEl.querySelector?.('[data-action="budget-edit"]');
    if (editBtn) {
      editBtn.onclick = (e) => {
        e?.stopPropagation?.();
        const curBudget = effectiveApiUsage()?.budget || {};
        budgetDraftScope = curBudget.scope === 'today' ? 'today' : 'month';
        budgetDraftLimit = curBudget.limitUsd !== null && Number.isFinite(curBudget.limitUsd) && curBudget.limitUsd > 0
          ? String(curBudget.limitUsd)
          : '';
        budgetDraftBase = curBudget.baselineSpentUsd ? String(curBudget.baselineSpentUsd) : '';
        budgetErrorText = '';
        editingBudget = true;
        lastPopoverHtml = '';
        updateOverlaysVisibility(true);
      };
    }
    const scopeMonthBtn = popEl.querySelector?.('[data-action="scope-month"]');
    if (scopeMonthBtn) {
      scopeMonthBtn.onclick = (e) => {
        e?.stopPropagation?.();
        budgetDraftScope = 'month';
        scopeMonthBtn.classList?.add('is-active');
        popEl.querySelector?.('[data-action="scope-today"]')?.classList?.remove('is-active');
      };
    }
    const scopeTodayBtn = popEl.querySelector?.('[data-action="scope-today"]');
    if (scopeTodayBtn) {
      scopeTodayBtn.onclick = (e) => {
        e?.stopPropagation?.();
        budgetDraftScope = 'today';
        scopeTodayBtn.classList?.add('is-active');
        popEl.querySelector?.('[data-action="scope-month"]')?.classList?.remove('is-active');
      };
    }
    const saveBtn = popEl.querySelector?.('[data-action="budget-save"]');
    if (saveBtn) {
      saveBtn.onclick = (e) => {
        e?.stopPropagation?.();
        const isZh = lang === 'zh';
        const limitInput = popEl.querySelector?.('[data-field="limit"]');
        const baseInput = popEl.querySelector?.('[data-field="baseline"]');
        const limitVal = String(limitInput?.value ?? '').trim();
        const baseVal = String(baseInput?.value ?? '').trim();
        const limitBadInput = Boolean(limitInput?.validity?.badInput);
        const baseBadInput = Boolean(baseInput?.validity?.badInput);
        const parsedLimit = limitVal === '' ? null : Number(limitVal);
        const parsedBase = baseVal === '' ? 0 : Number(baseVal);
        if (limitBadInput || (limitVal !== '' && (!Number.isFinite(parsedLimit) || parsedLimit <= 0 || parsedLimit > MAX_BUDGET_USD))) {
          budgetDraftLimit = limitVal;
          budgetDraftBase = baseVal;
          budgetErrorText = isZh
            ? '请输入有效的预算上限（大于 0 且不超过 1,000,000）'
            : 'Enter a valid budget (> 0 and <= 1,000,000)';
          lastPopoverHtml = '';
          updateOverlaysVisibility(true);
          return;
        }
        if (baseBadInput || (baseVal !== '' && (!Number.isFinite(parsedBase) || parsedBase < 0 || parsedBase > MAX_BUDGET_USD))) {
          budgetDraftLimit = limitVal;
          budgetDraftBase = baseVal;
          budgetErrorText = isZh
            ? '请输入有效的已用校准金额（0 ~ 1,000,000）'
            : 'Enter valid prior spend (0–1,000,000)';
          lastPopoverHtml = '';
          updateOverlaysVisibility(true);
          return;
        }
        submitBudgetChange({
          limitUsd: parsedLimit,
          baselineSpentUsd: parsedBase,
          scope: budgetDraftScope,
        });
      };
    }
    const clearBtn = popEl.querySelector?.('[data-action="budget-clear"]');
    if (clearBtn) {
      clearBtn.onclick = (e) => {
        e?.stopPropagation?.();
        submitBudgetChange({ limitUsd: null, baselineSpentUsd: 0, scope: 'month' });
      };
    }
    const cancelBtn = popEl.querySelector?.('[data-action="budget-cancel"]');
    if (cancelBtn) {
      cancelBtn.onclick = (e) => {
        e?.stopPropagation?.();
        editingBudget = false;
        budgetErrorText = '';
        lastPopoverHtml = '';
        updateOverlaysVisibility(true);
      };
    }
  }

  function renderToastContent(level, isZh) {
    const ctx = activeContextOfSnapshot();
    const pct = Number.isFinite(ctx.usagePct) ? Math.round(ctx.usagePct) : 0;
    const usedText = formatCompactTokens(ctx.usedTokens);
    const maxText = formatCompactTokens(ctx.maxTokens);
    const isCrit = level === 'critical';
    const tone = isCrit ? 'crit' : 'warn';
    const title = isCrit
      ? isZh ? '上下文即将触顶 · 建议立即压缩' : 'Context near limit · Compact now'
      : isZh ? '上下文已偏高 · 建议压缩上下文' : 'High context · Consider compacting';
    const desc = isCrit
      ? isZh
        ? `当前已占用 ${pct}%（${usedText} / ${maxText}），继续对话容易触发自动截断并拉慢响应。`
        : `Using ${pct}% (${usedText} / ${maxText}). Compacting now helps avoid truncation.`
      : isZh
        ? `当前已占用 ${pct}%（${usedText} / ${maxText}），此时压缩能保持推理质量并节省后续额度。`
        : `Using ${pct}% (${usedText} / ${maxText}). Compacting keeps responses fast and saves quota.`;
    const primaryLabel = fillFeedbackText || (isZh ? '一键填入 /compact' : 'Insert /compact');
    const dismissLabel = isZh ? '本轮不再提醒' : 'Dismiss';

    return `
      <div class="toast-head">
        <div class="toast-title" style="color:var(--tone-${tone});">
          <span class="toast-dot" style="background:var(--tone-${tone});"></span>
          <span>${escapeHtml(title)}</span>
        </div>
        <button type="button" class="toast-close" data-action="dismiss" aria-label="Close">✕</button>
      </div>
      <div class="toast-desc">${escapeHtml(desc)}</div>
      <div class="toast-actions">
        <button type="button" class="toast-primary" data-action="fill" style="background:var(--tone-${tone});">
          ${escapeHtml(primaryLabel)}
        </button>
        <button type="button" class="toast-dismiss" data-action="dismiss">${escapeHtml(dismissLabel)}</button>
      </div>
    `;
  }

  function updateOverlaysVisibility(forcePopoverRender = false) {
    if (!overlayShadow) return;
    const popEl = overlayShadow.querySelector('.popover');
    const toastEl = overlayShadow.querySelector('.toast');
    const isZh = lang === 'zh';

    const showPop = enabled && hostEl?.isConnected && pinned;
    if (popEl) {
      if (showPop) {
        if (!editingBudget || forcePopoverRender) {
          const nextHtml = renderPopoverContent(isZh);
          if (forcePopoverRender || nextHtml !== lastPopoverHtml) {
            popEl.innerHTML = nextHtml;
            lastPopoverHtml = nextHtml;
            bindPopoverActions(popEl);
          }
        }
        // 先定位再显示，一帧直达目标位置，杜绝先出再左晃
        positionOverlayAbovePill(popEl);
        popEl.classList.add('is-open');
      } else {
        popEl.classList.remove('is-open');
        editingBudget = false;
        lastPopoverHtml = '';
      }
    }

    const toastLevel = shouldShowCompactToast();
    if (toastEl) {
      if (toastLevel) {
        toastEl.classList.remove('tone-warn', 'tone-crit');
        toastEl.classList.add(toastLevel === 'critical' ? 'tone-crit' : 'tone-warn');
        toastEl.innerHTML = renderToastContent(toastLevel, isZh);
        positionOverlayAbovePill(toastEl);
        toastEl.classList.add('is-open');

        toastEl.querySelectorAll('[data-action="dismiss"]').forEach((btn) => {
          btn.onclick = (e) => {
            e.stopPropagation();
            const convKey = snapshot?.conversationId || '__default__';
            dismissedLevels.set(convKey, toastLevel);
            updateOverlaysVisibility();
          };
        });
        const fillBtn = toastEl.querySelector('[data-action="fill"]');
        if (fillBtn) {
          fillBtn.onclick = (e) => {
            e.stopPropagation();
            const clickedConvKey = currentPageConversationId() || '__default__';
            const res = insertCompactCommand();
            if (res === 'stale') {
              updateOverlaysVisibility();
              return;
            }
            fillFeedbackText =
              res === 'filled'
                ? isZh ? '已填入 /compact ✓' : 'Inserted /compact ✓'
                : res === 'draft-copied'
                  ? isZh ? '保留草稿 · 已复制 /compact' : 'Draft kept · copied /compact'
                  : res === 'draft-kept'
                    ? isZh ? '已有草稿，请手动输入' : 'Draft kept · type /compact'
                    : res === 'copied'
                      ? isZh ? '已复制 /compact ✓' : 'Copied /compact ✓'
                      : isZh ? '请手动输入 /compact' : 'Type /compact';
            updateOverlaysVisibility();
            if (fillFeedbackTimer) clearTimeout(fillFeedbackTimer);
            fillFeedbackTimer = setTimeout(() => {
              fillFeedbackText = '';
              dismissedLevels.set(clickedConvKey, toastLevel);
              updateOverlaysVisibility();
            }, res === 'draft-copied' || res === 'draft-kept' ? 1600 : 900);
          };
        }
      } else {
        toastEl.classList.remove('is-open');
      }
    }
  }

  function getHostElement() {
    if (!enabled || !hostEl || !hostEl.isConnected) return null;
    if (currentFooter && !isElementVisible(currentFooter)) return null;
    return hostEl;
  }

  function notifyAnchorState() {
    const currentAnchor = getHostElement();
    if (currentAnchor !== lastAnchorEl) {
      lastAnchorEl = currentAnchor;
      try {
        onAnchorChange?.(currentAnchor);
      } catch {}
    }
  }

  function setSnapPreview(active) {
    const next = Boolean(active);
    if (next === snapPreview) return;
    snapPreview = next;
    const pillBtn = pillShadow?.querySelector('.pill');
    if (pillBtn) pillBtn.classList.toggle('is-snap-target', snapPreview);
  }

  function renderPill() {
    if (!pillShadow) return;
    const pillBtn = pillShadow.querySelector('.pill');
    if (!pillBtn) return;

    if (!enabled) {
      if (hostEl) hostEl.style.display = 'none';
      setSnapPreview(false);
      notifyAnchorState();
      updateOverlaysVisibility();
      return;
    }
    if (hostEl) hostEl.style.display = 'inline-flex';
    notifyAnchorState();

    const ctx = activeContextOfSnapshot();
    const quota = snapshot?.quota || {};
    const apiUsage = effectiveApiUsage();
    const isApiMode = Boolean(apiUsage?.active);

    const ctxPctRaw = Number.isFinite(ctx.usagePct) ? ctx.usagePct : null;
    const ctxPct = ctxPctRaw == null ? null : Math.round(ctxPctRaw);
    const ctxTone = ctxToneOf(ctxPctRaw);
    const ctxOffset = ctxPctRaw == null ? RING_CIRCUMFERENCE : RING_CIRCUMFERENCE * (1 - Math.min(100, ctxPctRaw) / 100);
    const isZh = lang === 'zh';

    let rightMetricKey = '';
    let rightMarkup = '';
    let isBudgetCrit = false;
    if (isApiMode) {
      const apiUnavailable = apiUsage.status === 'unavailable';
      const todayUsd = !apiUnavailable && Number.isFinite(apiUsage.today?.costUsd) ? apiUsage.today.costUsd : null;
      const spendLabel = apiUnavailable ? 'API --' : formatUsdCompact(todayUsd ?? 0);
      const budget = apiUsage.budget || {};
      const hasBudget = !apiUnavailable && budget.limitUsd !== null && Number.isFinite(budget.limitUsd) && budget.limitUsd > 0;
      const apiTone = apiUnavailable ? 'idle' : budgetToneOf(budget);
      isBudgetCrit = hasBudget && apiTone === 'crit';
      const apiRingPct = apiUnavailable ? 0 : (hasBudget && Number.isFinite(budget.remainingPct) ? budget.remainingPct : 100);
      const apiOffset = RING_CIRCUMFERENCE * (1 - Math.max(0, Math.min(100, apiRingPct)) / 100);
      const apiPulse = isBudgetCrit ? 'ring-pulse' : '';
      const textColor = apiUnavailable
        ? 'var(--muted)'
        : hasBudget && (apiTone === 'warn' || apiTone === 'crit')
          ? `var(--tone-${apiTone})`
          : 'var(--fg)';
      rightMetricKey = `api:${spendLabel}:${apiTone}:${apiRingPct}:${isBudgetCrit ? 1 : 0}`;
      rightMarkup = `
        <span class="metric">
          <svg class="ring-svg ${apiPulse}" viewBox="0 0 18 18" style="color:var(--tone-${apiTone});">
            <circle cx="9" cy="9" r="${RING_RADIUS}" fill="none" stroke="var(--track)" stroke-width="2.2"/>
            <circle cx="9" cy="9" r="${RING_RADIUS}" fill="none" stroke="var(--tone-${apiTone})" stroke-width="2.2"
              stroke-linecap="round" stroke-dasharray="${RING_CIRCUMFERENCE.toFixed(2)}" stroke-dashoffset="${apiOffset.toFixed(2)}"/>
          </svg>
          <span style="color:${textColor};">${escapeHtml(spendLabel)}</span>
        </span>
      `;
    } else {
      const qPct = Number.isFinite(quota.headlinePct) ? Math.round(quota.headlinePct) : null;
      const hideQuota = quota.status === 'paygo';
      const qTone = quotaToneOf(qPct);
      const qOffset = qPct == null ? RING_CIRCUMFERENCE : RING_CIRCUMFERENCE * (1 - Math.min(100, qPct) / 100);
      const qPulse = qPct != null && qPct < 20 ? 'ring-pulse' : '';
      rightMetricKey = `sub:${qPct}:${hideQuota}:${qTone}`;
      rightMarkup = hideQuota
        ? ''
        : `
          <span class="metric">
            <svg class="ring-svg ${qPulse}" viewBox="0 0 18 18" style="color:var(--tone-${qTone});">
              <circle cx="9" cy="9" r="${RING_RADIUS}" fill="none" stroke="var(--track)" stroke-width="2.2"/>
              <circle cx="9" cy="9" r="${RING_RADIUS}" fill="none" stroke="var(--tone-${qTone})" stroke-width="2.2"
                stroke-linecap="round" stroke-dasharray="${RING_CIRCUMFERENCE.toFixed(2)}" stroke-dashoffset="${qOffset.toFixed(2)}"/>
            </svg>
            <span style="color:${qPct != null && qPct < 50 ? `var(--tone-${qTone})` : 'var(--fg)'};">${qPct == null ? '--' : `${qPct}%`}</span>
          </span>
        `;
    }

    const renderKey = `${lang}|${ctxPct}|${ctxTone}|${rightMetricKey}|${pinned}`;
    if (renderKey !== lastRenderKey) {
      lastRenderKey = renderKey;
      pillBtn.classList.toggle('is-pinned', pinned);
      pillBtn.classList.toggle('is-budget-crit', isBudgetCrit);
      pillBtn.title = isApiMode
        ? (isZh
            ? '左环：当前上下文占比｜右环：今日 Google AI Studio API 预估花费（点击查看详情）'
            : "Left: Context usage | Right: Today's Google AI Studio API est. spend (click for details)")
        : (isZh
            ? '左环：当前上下文占比｜右环：谷歌剩余额度（点击查看详情）'
            : 'Left: Context usage | Right: Google quota (click for details)');

      const ctxPulse = ctxPct != null && ctxPct >= 75 ? 'ring-pulse' : '';
      pillBtn.innerHTML = `
        <span class="metric">
          <svg class="ring-svg ${ctxPulse}" viewBox="0 0 18 18" style="color:var(--tone-${ctxTone});">
            <circle cx="9" cy="9" r="${RING_RADIUS}" fill="none" stroke="var(--track)" stroke-width="2.2"/>
            <circle cx="9" cy="9" r="${RING_RADIUS}" fill="none" stroke="var(--tone-${ctxTone})" stroke-width="2.2"
              stroke-linecap="round" stroke-dasharray="${RING_CIRCUMFERENCE.toFixed(2)}" stroke-dashoffset="${ctxOffset.toFixed(2)}"/>
          </svg>
          <span style="color:${ctxPct != null && ctxPct >= 75 ? `var(--tone-${ctxTone})` : 'var(--fg)'};">${ctxPct == null ? '--' : `${ctxPct}%`}</span>
        </span>
        ${rightMarkup}
      `;
    }

    syncThemeClass();
    updateOverlaysVisibility();
  }

  function ensureOverlayHost() {
    if (overlayHost?.isConnected) return;
    document.querySelectorAll(`[${OVERLAY_ATTR}="1"]`).forEach((n) => n.remove());
    overlayHost = document.createElement('div');
    overlayHost.setAttribute('data-ag-zh-ui', '1');
    overlayHost.setAttribute(OVERLAY_ATTR, '1');
    overlayHost.setAttribute('translate', 'no');
    overlayShadow = overlayHost.attachShadow({ mode: 'open' });
    overlayShadow.innerHTML = `
      <style>${buildStyles()}</style>
      <div class="root">
        <div class="overlay-box popover" role="dialog" aria-label="Usage overview"></div>
        <div class="overlay-box toast" role="status" aria-live="polite"></div>
      </div>
    `;
    document.body.appendChild(overlayHost);
    lastDark = null;
    lastPopoverHtml = '';
    syncThemeClass();
  }

  function ensureMountedInComposer() {
    if (!isDesktopTopWindow() || !document.body) {
      notifyAnchorState();
      return false;
    }
    const footer = findMainComposerFooter();
    if (!footer) {
      if (hostEl && !hostEl.isConnected) {
        hostEl = null;
        currentFooter = null;
      }
      notifyAnchorState();
      return false;
    }
    if (hostEl?.isConnected && currentFooter === footer) {
      notifyAnchorState();
      return true;
    }

    currentFooter = footer;
    document.querySelectorAll(`[${HOST_ATTR}="1"]`).forEach((n) => n.remove());
    ensureOverlayHost();

    hostEl = document.createElement('div');
    hostEl.setAttribute('data-ag-zh-ui', '1');
    hostEl.setAttribute(HOST_ATTR, '1');
    hostEl.setAttribute('translate', 'no');
    hostEl.style.display = enabled ? 'inline-flex' : 'none';
    hostEl.style.alignItems = 'center';
    hostEl.style.flexShrink = '0';

    pillShadow = hostEl.attachShadow({ mode: 'open' });
    pillShadow.innerHTML = `
      <style>${buildStyles()}</style>
      ${createLensFilterSvgMarkup()}
      <div class="root">
        <button type="button" class="pill" aria-expanded="false"></button>
      </div>
    `;

    const pillBtn = pillShadow.querySelector('.pill');
    pillBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      pinned = !pinned;
      if (!pinned) editingBudget = false;
      pillBtn.setAttribute('aria-expanded', pinned ? 'true' : 'false');
      lastRenderKey = '';
      renderPill();
    });

    // 优先挂在底栏右侧按钮组最左侧（紧挨语音/发送按钮）；若结构单列则挂在底栏末尾
    const rightGroup = footer.children.length >= 2 ? footer.lastElementChild : null;
    if (rightGroup && rightGroup.nodeType === 1) {
      rightGroup.insertBefore(hostEl, rightGroup.firstChild);
    } else {
      footer.appendChild(hostEl);
    }

    lastDark = null;
    lastRenderKey = '';
    renderPill();
    return true;
  }

  function onDocPointerDown(e) {
    if (!pinned) return;
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    if (path.includes(hostEl) || path.includes(overlayHost)) return;
    pinned = false;
    editingBudget = false;
    const pillBtn = pillShadow?.querySelector('.pill');
    pillBtn?.setAttribute('aria-expanded', 'false');
    lastRenderKey = '';
    renderPill();
  }

  function onDocKeyDown(e) {
    if (e?.key !== 'Escape' || !pinned) return;
    if (editingBudget) {
      editingBudget = false;
      lastPopoverHtml = '';
      updateOverlaysVisibility(true);
      return;
    }
    pinned = false;
    const pillBtn = pillShadow?.querySelector('.pill');
    pillBtn?.setAttribute('aria-expanded', 'false');
    lastRenderKey = '';
    renderPill();
  }

  function onViewportChange() {
    if (!overlayShadow) return;
    const popEl = overlayShadow.querySelector('.popover.is-open');
    const toastEl = overlayShadow.querySelector('.toast.is-open');
    if (popEl) positionOverlayAbovePill(popEl);
    if (toastEl) positionOverlayAbovePill(toastEl);
  }

  function start() {
    if (mounted || !isDesktopTopWindow()) return;
    mounted = true;
    ensureMountedInComposer();
    document.addEventListener('pointerdown', onDocPointerDown, true);
    document.addEventListener('keydown', onDocKeyDown, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    if (typeof setInterval === 'function') {
      mountCheckTimer = setInterval(() => {
        ensureMountedInComposer();
        try {
          onMaintenanceTick?.();
        } catch {}
        syncThemeClass();
        const nextConvId = currentPageConversationId();
        if (nextConvId !== lastObservedConvId) {
          lastObservedConvId = nextConvId;
          lastRenderKey = '';
          renderPill();
        }
      }, 1200);
      themePollTimer = setInterval(() => {
        syncThemeClass();
      }, 2500);
    }
  }

  function update(nextSnapshot, expectedDocToken) {
    if (!nextSnapshot || typeof nextSnapshot !== 'object') return false;
    if (expectedDocToken !== undefined && expectedDocToken !== docToken) return false;
    const isZh = lang === 'zh';
    if (pendingBudgetUpdate) {
      const ackId = nextSnapshot.apiUsage?.budget?.appliedRequestId;
      const failId = nextSnapshot.apiUsage?.budget?.failedRequestId;
      if (ackId && ackId === pendingBudgetUpdate.requestId) {
        pendingBudgetUpdate = null;
        localBudgetOverride = null;
        budgetErrorText = '';
      } else if (failId && failId === pendingBudgetUpdate.requestId) {
        pendingBudgetUpdate = null;
        localBudgetOverride = null;
        budgetErrorText =
          nextSnapshot.apiUsage?.budget?.saveError === 'invalid_value'
            ? (isZh ? '保存失败：请输入有效金额（0 ~ 1,000,000）' : 'Save failed: enter a valid amount (0–1,000,000)')
            : (isZh ? '保存失败：本机配置文件不可写' : 'Save failed: config file not writable');
      }
    }
    const pageConvId = currentPageConversationId();
    lastObservedConvId = pageConvId;
    if ((nextSnapshot.conversationId ?? null) !== pageConvId) {
      // 会话已切换：丢弃旧会话上下文与本对话 API 花费，仅保留账号级额度与今日/本月汇总
      const nextApi = nextSnapshot.apiUsage
        ? { ...nextSnapshot.apiUsage, current: emptyApiBucket(nextSnapshot.apiUsage.status === 'unavailable') }
        : nextSnapshot.apiUsage;
      snapshot = {
        ...nextSnapshot,
        conversationId: pageConvId,
        apiUsage: nextApi,
        context: {
          status: 'empty',
          usedTokens: null,
          maxTokens: null,
          usagePct: null,
          modelName: '',
          tokens: null,
          cacheHitRatePct: null,
          lastActivityMs: null,
          justCompacted: false,
          compactAdvice: { level: 'none', shouldNotify: false },
        },
      };
    } else {
      snapshot = nextSnapshot;
    }
    updateDismissReset();
    ensureMountedInComposer();
    renderPill();
    return true;
  }

  function setEnabled(next) {
    enabled = Boolean(next);
    if (!enabled) {
      pinned = false;
      editingBudget = false;
    }
    ensureMountedInComposer();
    renderPill();
  }

  function setLang(nextLang) {
    if (nextLang !== 'zh' && nextLang !== 'en') return;
    if (nextLang === lang) return;
    lang = nextLang;
    lastRenderKey = '';
    lastPopoverHtml = '';
    renderPill();
  }

  function cleanup() {
    mounted = false;
    pinned = false;
    editingBudget = false;
    lastPopoverHtml = '';
    if (mountCheckTimer && typeof clearInterval === 'function') clearInterval(mountCheckTimer);
    if (themePollTimer && typeof clearInterval === 'function') clearInterval(themePollTimer);
    if (fillFeedbackTimer && typeof clearTimeout === 'function') clearTimeout(fillFeedbackTimer);
    document.removeEventListener('pointerdown', onDocPointerDown, true);
    document.removeEventListener('keydown', onDocKeyDown, true);
    window.removeEventListener('resize', onViewportChange);
    window.removeEventListener('scroll', onViewportChange, true);
    try {
      hostEl?.remove();
      overlayHost?.remove();
    } catch {}
    hostEl = null;
    pillShadow = null;
    overlayHost = null;
    overlayShadow = null;
    currentFooter = null;
    snapPreview = false;
    notifyAnchorState();
  }

  return {
    start,
    update,
    setEnabled,
    setLang,
    readPageContext,
    getHostElement,
    setSnapPreview,
    cleanup,
  };
}
