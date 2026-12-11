/**
 * AntiGravity 2.0 桌面版「AI 长文零遮挡批注」运行时 UI 控制器
 * 视觉与交互规范（Apple Liquid Glass 现代审美体系）：
 *   - 原文外扩呼吸蓝框：box-shadow 外扩 7px 留白 + Apple 蓝圆角边框，零布局抖动、绝不紧贴文字
 *   - 液态磨砂弹出编辑卡（Light DOM 原生 textarea）：精准浮在段落正下方不遮原文，绝不被全局键盘监听抢焦点，
 *     点击弹框内任意区域绝不误关，支持打字与语音听写实时自动保存
 *   - 批注框内置双图标：转圈清空复位 + 向左撤销恢复，外加删除与收起
 *   - 收起后段落下方展示精致圆角批注微条（带蓝底序号徽章），与原文视觉泾渭分明、零遮挡
 *   - 输入框上方可一键展开/收起的「本轮批注便签」抽屉 + 空输入框直发/合并发送
 *   - 原文 100% 完整保留不截断；纯原生零外部依赖，由 tools/build.mjs 内联至主 Overlay
 */

export function createDesktopAnnotatorController({
  detectDarkTheme,
  getLang,
  isEnabled,
  storeFactory,
} = {}) {
  const STYLE_ATTR = 'data-ag-annot-style';
  const OVERLAY_ATTR = 'data-ag-annot-overlay';
  const EDITOR_ATTR = 'data-ag-annot-editor';
  const SLOT_ATTR = 'data-ag-annot-slot';
  const BUBBLE_VIEW_ATTR = 'data-ag-annot-bubble-view';
  const INLINE_SEND_ATTR = 'data-ag-annot-inline-send';
  const NON_MAIN_COMPOSER_SELECTOR =
    '[data-side-panel-composer], [data-testid="side-question-tab-content"], [data-testid="subagent-tab-composer"], [data-testid="voice-dock-composer"]';
  const AI_RESPONSE_SELECTOR =
    '[data-testid="planner-response-text"], [data-testid="agent-response"] [data-markdown-root], [data-message-author-role="assistant"]';
  const USER_MESSAGE_SELECTOR = '[data-testid="user-message-content"]';
  const BLOCK_TAG_SELECTOR = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, tr';
  const INTERACTIVE_CLICK_SELECTOR =
    'a, button, input, textarea, select, option, summary, label, [role="button"], [role="link"], [contenteditable="true"], [data-ag-zh-ui="1"]';

  let enabled = isEnabled !== false;
  let lang = typeof getLang === 'function' ? getLang() : 'zh';
  const QUOTE_MODE_STORAGE_KEY = 'agZhAnnotQuoteModeV2';
  let mounted = false;
  let panelOpen = false;
  let quoteMenuOpen = false;
  let quoteMode = 'anchor'; // 'anchor'(默认精简定位) | 'none'(仅发批注) | 'full'(完整原文)
  let editingId = null;
  let pendingBlockClickDown = null;
  let lastWindowFocusAt = 0;
  let hoveredBlockEl = null;
  let lastHoverBtnRect = null;
  let hoverLeaveTimer = null;
  let hoveringHoverBtn = false;
  let pendingSelection = null;
  let lastDark = null;
  let lastConvId = null;
  let lastAiMutationAt = 0;
  let sendingLock = false;
  let sendingLockTimer = null;
  let bulkUndoHideTimer = null;
  let toastMessage = '';
  let toastTimer = null;
  let flashTimer = null;
  let submitRetryTimer = null;
  let submitConfirmTimer = null;
  let maintenanceTimer = null;
  let renderRaf = null;
  let lastDockRenderKey = '';
  let lastInjectedPayload = '';
  let lastInjectedExtraText = '';
  let lastInjectedConvId = null;
  let lastInjectedSnapshot = null;
  let injectedAttachmentsConvId = null;
  let injectedAttachmentsInputEl = null;
  const injectedAttachmentIds = new Set();
  let inputUndoDebounceTimers = new Map();

  let styleEl = null;
  let overlayHost = null;
  let overlayShadow = null;
  let editorHost = null; // Light DOM 磨砂浮窗（确保 textarea 为真实 document.activeElement，彻底防止打字跳底栏）
  let editorRenderedId = null;
  let editorAnchorBlockKey = null;
  let shiftedPaneEl = null;
  let lastPaneGeoKey = '';

  let blockKeyToEl = new Map();
  let elToBlockMeta = new WeakMap();
  const blockSlots = new Map(); // blockKey -> hostDiv
  const blockSlotRenderKeys = new Map(); // blockKey -> last rendered snapshot key（防止 1.2s 定时器重建微条冲掉打开中的下拉菜单）
  const enhancedBubbleViews = new Map(); // rawTextEl -> { hostEl, renderKey, expanded }
  let bubbleEnhanceTimer = null;
  let inlineSendBtn = null;
  let readySendBtnEl = null;
  let voiceSession = null;
  let postVoiceGuard = null;
  let voiceMaskTarget = null;
  let voiceMaskReleaseTimer = null;
  let internalComposerMutating = false;
  let lastCleanVoiceBaseline = null; // 记录最近一次批注语音前的干净底框基准，防止连续录第 2/3 条时误把未刷完的残字当成原草稿
  const noteAttachments = new Map(); // noteId -> Array<{ attId, file, name, isImage, previewUrl }>
  const noteAttachmentConv = new Map(); // noteId -> convId（按会话归属保留附件，切会话再切回不丢失）
  let stashedUndoAttachments = new Map(); // 暂存 6 秒撤销窗口内的附件引用，超时/切会话/卸载时统一释放 previewUrl
  let attSeq = 0;

  const store =
    typeof storeFactory === 'function'
      ? storeFactory()
      : typeof createAnnotationStore === 'function'
        ? createAnnotationStore()
        : null;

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
      return rect.width > 12 && rect.height > 8;
    } catch {
      return true;
    }
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function hashText(str) {
    const s = String(str || '').replace(/\s+/g, ' ').trim();
    let h = 2166136261;
    const len = Math.min(s.length, 400);
    for (let i = 0; i < len; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `${(h >>> 0).toString(36)}_${s.length}`;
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

  function findMainComposerContainer() {
    const footer = findMainComposerFooter();
    if (!footer) return null;
    let cur = footer.parentElement;
    for (let depth = 0; depth < 4 && cur; depth++) {
      const hasInput = Boolean(
        cur.querySelector?.(
          'textarea:not([disabled]), [contenteditable="true"], [contenteditable="plaintext-only"], [data-lexical-editor="true"], [role="textbox"]'
        )
      );
      if (hasInput) return cur;
      cur = cur.parentElement;
    }
    return footer.parentElement || footer;
  }

  function findComposerEditableInput() {
    const scope = findMainComposerContainer();
    if (!scope || !scope.querySelector) return null;
    const candidate =
      scope.querySelector('textarea:not([disabled])') ||
      scope.querySelector(
        '[data-lexical-editor="true"], [contenteditable="true"], [contenteditable="plaintext-only"], [role="textbox"]'
      );
    return candidate && isElementVisible(candidate) ? candidate : candidate;
  }

  function findComposerSendButton() {
    const footer = findMainComposerFooter();
    if (!footer || !footer.querySelectorAll) return null;
    const directSend = footer.querySelector?.('[data-testid="send-button"]');
    if (directSend && !directSend.closest?.('[data-ag-zh-ui="1"]')) {
      return directSend;
    }
    const isExcluded = (btn) => {
      if (!btn || btn.closest?.('[data-ag-zh-ui="1"]')) return true;
      const tid = String(btn.getAttribute?.('data-testid') || '');
      if (
        tid === 'input-cancel-button' ||
        tid === 'voice-start-button' ||
        tid === 'model-selector-trigger' ||
        tid === 'permissions-selector-trigger'
      ) {
        return true;
      }
      const label = `${btn.getAttribute?.('aria-label') || ''} ${btn.getAttribute?.('title') || ''}`;
      if (/(?:voice|mic|microphone|attach|upload|model|permission|mode|cancel|stop|语音|麦克风|附件|模型|权限|模式|取消|停止|中止)/i.test(label)) {
        return true;
      }
      return false;
    };

    const buttons = Array.from(footer.querySelectorAll('button')).filter((b) => !isExcluded(b));
    for (const btn of buttons) {
      const label = `${btn.getAttribute?.('aria-label') || ''} ${btn.getAttribute?.('title') || ''} ${btn.textContent || ''}`;
      if (btn.type === 'submit' || /(?:^|\b)(?:send|submit)(?:\b|$)|发送|提交/i.test(label)) {
        return btn;
      }
    }
    const rightGroup = footer.children.length >= 2 ? footer.lastElementChild : footer;
    const rightBtns = Array.from(rightGroup?.querySelectorAll?.('button') || []).filter((b) => !isExcluded(b));
    if (rightBtns.length > 0) {
      const lastBtn = rightBtns[rightBtns.length - 1];
      const label = `${lastBtn.getAttribute?.('aria-label') || ''} ${lastBtn.getAttribute?.('title') || ''}`;
      if (!/(?:stop|cancel|停止|中止)/i.test(label)) return lastBtn;
    }
    return null;
  }

  function findNativeVoiceButton() {
    const footer = findMainComposerFooter();
    if (!footer || !footer.querySelectorAll) return null;
    const direct = footer.querySelector?.('button[data-tooltip-id="input-send-button-record-tooltip"]');
    if (direct && !direct.closest?.('[data-ag-zh-ui="1"]')) return direct;
    const buttons = Array.from(footer.querySelectorAll('button'));
    for (const btn of buttons) {
      if (!btn || btn.closest?.('[data-ag-zh-ui="1"]')) continue;
      if (btn.getAttribute?.('data-testid') === 'voice-start-button') continue;
      const label = `${btn.getAttribute?.('aria-label') || ''} ${btn.getAttribute?.('title') || ''}`;
      if (/(?:录制语音备忘|停止录制|record voice memo|record audio|stop recording)/i.test(label)) {
        return btn;
      }
    }
    return null;
  }

  function resolveCurrentReactFiber(fiber) {
    if (!fiber) return null;
    try {
      let root = fiber;
      let hops = 0;
      while (root && root.return && hops < 2000) {
        root = root.return;
        hops += 1;
      }
      if (root && root.stateNode && root.stateNode.current && root.stateNode.current !== root && fiber.alternate) {
        return fiber.alternate;
      }
    } catch {}
    return fiber;
  }

  function readNativeVoiceActionsFromNode(node, out) {
    if (!node) return;
    try {
      const fiberKey = Object.keys(node).find((k) => k.startsWith('__reactFiber'));
      if (!fiberKey) return;
      let f = resolveCurrentReactFiber(node[fiberKey]);
      for (let i = 0; i < 14 && f; i += 1) {
        const props = f.memoizedProps;
        if (props) {
          if (out.audioPhase === null && typeof props.audioPhase === 'string') {
            out.audioPhase = props.audioPhase;
          }
          if (!out.cancelRecording && typeof props.cancelRecording === 'function') {
            out.cancelRecording = props.cancelRecording;
          }
          if (!out.stopRecording && typeof props.stopRecording === 'function') {
            out.stopRecording = props.stopRecording;
          }
          if (!out.startRecording && typeof props.startRecording === 'function') {
            out.startRecording = props.startRecording;
          }
          if (out.audioPhase !== null && out.cancelRecording && out.stopRecording) break;
        }
        f = f.return;
      }
    } catch {}
  }

  function getNativeVoiceActions(btn) {
    const out = { audioPhase: null, cancelRecording: null, stopRecording: null, startRecording: null };
    // Antigravity 开启 dictationRework 时，进入 finalizing / submitting 会把原生麦克风按钮整块卸载；
    // 必须同时回退查 .agy-composer-footer（常驻挂载在 VRd 下方第 1 层）和底栏子控件，并解析 React 18 current Fiber，绝不丢失 finalizing 阶段！
    const candidates = [];
    if (btn && btn.isConnected !== false) candidates.push(btn);
    const footer = findMainComposerFooter();
    if (footer && footer.isConnected !== false) {
      candidates.push(footer);
      try {
        const extraSelectors = [
          '[data-tooltip-id="input-send-button-finalizing-tooltip"]',
          '[data-testid="chat-composer-dictation-finalizing"]',
          '[data-testid="send-button"]',
          '[data-testid="send-button-pending"]',
          '[data-testid="voice-start-button"]',
        ];
        for (const sel of extraSelectors) {
          const el = footer.querySelector?.(sel);
          if (el && !el.closest?.('[data-ag-zh-ui="1"]')) candidates.push(el);
        }
      } catch {}
    }
    for (const node of candidates) {
      readNativeVoiceActionsFromNode(node, out);
      if (out.audioPhase !== null && out.cancelRecording && out.stopRecording) break;
    }
    return out;
  }

  function getNativeAudioPhase(btn) {
    return getNativeVoiceActions(btn).audioPhase;
  }

  function isNativeVoiceRecording(btn) {
    if (!btn) return false;
    const phase = getNativeAudioPhase(btn);
    if (phase) return phase === 'recording';
    const label = `${btn.getAttribute?.('aria-label') || ''} ${btn.getAttribute?.('title') || ''}`;
    if (/(?:停止录制|stop recording|recording\b)/i.test(label)) return true;
    const cls = String(btn.className || '');
    if (/\bbg-red-500\b/.test(cls)) return true;
    return btn.getAttribute?.('data-recording') === 'true' || btn.getAttribute?.('aria-pressed') === 'true';
  }

  function clearMainComposerVoiceMask() {
    if (voiceMaskReleaseTimer) {
      clearTimeout(voiceMaskReleaseTimer);
      voiceMaskReleaseTimer = null;
    }
    if (voiceMaskTarget) {
      const { inputEl, wrapEl } = voiceMaskTarget;
      try {
        inputEl?.removeAttribute?.('data-ag-annot-voice-mirror');
        inputEl?.removeAttribute?.('data-ag-annot-voice-empty');
        inputEl?.style?.removeProperty?.('--ag-annot-voice-lock-h');
      } catch {}
      try {
        wrapEl?.removeAttribute?.('data-ag-annot-voice-wrap');
        wrapEl?.removeAttribute?.('data-ag-annot-voice-has-draft');
        wrapEl?.removeAttribute?.('data-ag-annot-voice-placeholder');
      } catch {}
      voiceMaskTarget = null;
    }
    if (typeof document !== 'undefined' && document.querySelectorAll) {
      document.querySelectorAll('[data-ag-annot-voice-mirror="1"]').forEach((el) => {
        try {
          el.removeAttribute('data-ag-annot-voice-mirror');
          el.removeAttribute('data-ag-annot-voice-empty');
          el.style?.removeProperty?.('--ag-annot-voice-lock-h');
        } catch {}
      });
      document.querySelectorAll('[data-ag-annot-voice-wrap="1"]').forEach((el) => {
        try {
          el.removeAttribute('data-ag-annot-voice-wrap');
          el.removeAttribute('data-ag-annot-voice-has-draft');
          el.removeAttribute('data-ag-annot-voice-placeholder');
        } catch {}
      });
    }
  }

  function applyMainComposerVoiceMask(input, origDraft) {
    clearMainComposerVoiceMask();
    if (!input || !input.isConnected) return;
    const isEmpty = !String(origDraft || '').trim();
    const wrapEl = input.parentElement || null;
    try {
      input.setAttribute('data-ag-annot-voice-mirror', '1');
      if (isEmpty) {
        input.setAttribute('data-ag-annot-voice-empty', '1');
      } else {
        const rectH = input.getBoundingClientRect?.().height;
        if (rectH && rectH >= 28) {
          input.style?.setProperty?.('--ag-annot-voice-lock-h', `${Math.round(rectH)}px`);
        }
      }
      if (wrapEl) {
        let placeholderText = String(origDraft || '').trim();
        if (isEmpty) {
          const nativePlaceholder = Array.from(wrapEl.children || []).find(
            (child) => child !== input && child.tagName === 'P' && String(child.textContent || '').trim()
          );
          placeholderText =
            String(nativePlaceholder?.textContent || '').trim() ||
            (lang === 'zh' ? '输入任何问题，@ 引用上下文，/ 执行操作' : 'Ask anything, @ to mention, / for workflows');
        } else {
          wrapEl.setAttribute('data-ag-annot-voice-has-draft', '1');
        }
        wrapEl.setAttribute('data-ag-annot-voice-placeholder', placeholderText);
        wrapEl.setAttribute('data-ag-annot-voice-wrap', '1');
      }
      voiceMaskTarget = { inputEl: input, wrapEl };
    } catch {}
  }

  function scheduleReleaseVoiceMaskAfterRestore(input, targetDraft) {
    if (voiceMaskReleaseTimer) {
      clearTimeout(voiceMaskReleaseTimer);
      voiceMaskReleaseTimer = null;
    }
    const targetComparable = normalizeComposerComparableText(targetDraft);
    if (!input || !input.isConnected || normalizeComposerComparableText(readComposerDraftText(input)) === targetComparable) {
      clearMainComposerVoiceMask();
      return;
    }
    // Lexical setEditorState 在微任务/下一帧异步刷新 DOM：等 DOM 同步干净后再撤遮罩，避免 1 帧闪字
    let tries = 0;
    const pollClear = () => {
      voiceMaskReleaseTimer = null;
      if (voiceSession) return;
      tries += 1;
      if (!input.isConnected || normalizeComposerComparableText(readComposerDraftText(input)) === targetComparable || tries >= 8) {
        clearMainComposerVoiceMask();
        return;
      }
      voiceMaskReleaseTimer = setTimeout(pollClear, 25);
    };
    voiceMaskReleaseTimer = setTimeout(pollClear, 25);
  }

  function clearComposerInput(input, origEditorState = null) {
    if (!input) return false;
    try {
      const lexicalEditor = input.__lexicalEditor;
      if (lexicalEditor && origEditorState && typeof lexicalEditor.setEditorState === 'function') {
        try {
          lexicalEditor.setEditorState(origEditorState, { tag: 'skip-dom-selection' });
        } catch {
          lexicalEditor.setEditorState(origEditorState);
        }
        // Lexical setEditorState 提交状态时直接返回 true，绝不可落入 input.textContent = '' 破坏 Lexical 内部节点树
        return true;
      }
      if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
        const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(input, '');
        else input.value = '';
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null }));
        return true;
      }
      if (input.isContentEditable || input.getAttribute?.('contenteditable') || input.getAttribute?.('data-lexical-editor')) {
        internalComposerMutating = true;
        try {
          selectAllInEditable(input);
          let cleared = false;
          try {
            cleared = typeof document.execCommand === 'function' && document.execCommand('delete', false, null);
          } catch {}
          if (!cleared || readComposerDraftText(input).length > 0) {
            try {
              input.dispatchEvent(
                new InputEvent('beforeinput', {
                  bubbles: true,
                  cancelable: true,
                  inputType: 'deleteContentBackward',
                  data: null,
                })
              );
            } catch {}
          }
          if (readComposerDraftText(input).length > 0) {
            input.textContent = '';
            input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward', data: null }));
          }
        } finally {
          internalComposerMutating = false;
        }
        return true;
      }
    } catch {}
    return false;
  }

  function restoreMainComposerDraft(input, origDraft, origEditorState = null) {
    if (!input || !input.isConnected) return;
    const current = readComposerDraftText(input);
    const target = String(origDraft || '').trim();
    const lexicalEditor = input.__lexicalEditor;
    if (lexicalEditor && origEditorState && typeof lexicalEditor.setEditorState === 'function') {
      try {
        // 无论同步 DOM 是否已变，均用原子快照同步一次 Lexical 状态（不触碰原生 DOM 节点树，skip-dom-selection 绝不抢批注焦点）
        try {
          lexicalEditor.setEditorState(origEditorState, { tag: 'skip-dom-selection' });
        } catch {
          lexicalEditor.setEditorState(origEditorState);
        }
        try {
          const activeEl = document.activeElement;
          if (activeEl === input || (activeEl && input.contains?.(activeEl))) {
            input.blur?.();
          }
        } catch {}
        return;
      } catch {}
    }
    if (current === target) return;
    if (!target) {
      clearComposerInput(input, origEditorState);
    } else {
      writeTextIntoComposer(input, origDraft);
    }
    try {
      const activeEl = document.activeElement;
      if (activeEl === input || (activeEl && input.contains?.(activeEl))) {
        input.blur?.();
      }
    } catch {}
  }

  function scheduleSafeLexicalRestore(input, origDraft, origEditorState, { refocusPopover = false } = {}) {
    const run = () => {
      if (!mounted || !enabled || !input || !input.isConnected) return;
      restoreMainComposerDraft(input, origDraft, origEditorState);
      if (refocusPopover && editingId && editorHost && editorRenderedId === editingId) {
        const ta = editorHost.querySelector('.ag-annot-pop-ta');
        if (ta && document.activeElement !== ta) {
          try {
            ta.focus();
          } catch {}
        }
      }
    };
    if (typeof queueMicrotask === 'function') {
      queueMicrotask(run);
    } else {
      Promise.resolve().then(run);
    }
  }

  function normalizeForVoiceMatch(text) {
    return String(text || '')
      .replace(/[\s,，.。!！?？;；:：、"'“”‘’()（）\[\]【】\-—~～…]+/g, '')
      .toLowerCase();
  }

  function isVoiceResidueMatch(candidateText, origDraft, dictatedText) {
    const cur = String(candidateText || '').trim();
    const dictated = String(dictatedText || '').trim();
    if (!cur || !dictated) return false;
    const base = String(origDraft || '').trim();
    if (cur === base) return false;
    const delta = extractVoiceDelta(base, cur);
    if (cur === dictated || delta === dictated || cur.includes(dictated)) return true;
    // 原生流式语音在收尾重算时常把半角标点（如 ", "）升级成全角标点（如 "，"），按去标点纯文本做二次比对防止漏判
    const normDictated = normalizeForVoiceMatch(dictated);
    if (normDictated.length < 2) return false;
    const normCur = normalizeForVoiceMatch(cur);
    const normDelta = normalizeForVoiceMatch(delta);
    return (
      normCur === normDictated ||
      normDelta === normDictated ||
      normCur.includes(normDictated) ||
      normDictated.includes(normDelta || normCur)
    );
  }

  function extractVoiceDelta(origDraft, curText) {
    const base = String(origDraft || '').trim();
    const cur = String(curText || '').trim();
    if (!cur || cur === base) return '';
    if (!base) return cur;
    if (cur.startsWith(base)) return cur.slice(base.length).trim();
    if (cur.endsWith(base)) return cur.slice(0, cur.length - base.length).trim();
    let p = 0;
    const minLen = Math.min(base.length, cur.length);
    while (p < minLen && base[p] === cur[p]) p += 1;
    let s = 0;
    while (s < minLen - p && base[base.length - 1 - s] === cur[cur.length - 1 - s]) s += 1;
    return cur.slice(p, cur.length - s).trim();
  }

  function joinNoteVoiceParts(prefix, spoken, suffix) {
    const cleanSpoken = String(spoken || '').trim();
    if (!cleanSpoken) return `${prefix}${suffix}`;
    const needLeadSpace =
      prefix.length > 0 &&
      /[A-Za-z0-9]$/.test(prefix) &&
      /^[A-Za-z0-9]/.test(cleanSpoken);
    const needTrailSpace =
      suffix.length > 0 &&
      /[A-Za-z0-9]$/.test(cleanSpoken) &&
      /^[A-Za-z0-9]/.test(suffix);
    return `${prefix}${needLeadSpace ? ' ' : ''}${cleanSpoken}${needTrailSpace ? ' ' : ''}${suffix}`;
  }

  function hasActiveStopButton() {
    const footer = findMainComposerFooter();
    if (!footer || !footer.querySelectorAll) return false;
    const buttons = footer.querySelectorAll('button');
    for (const btn of buttons) {
      if (btn.closest?.('[data-ag-zh-ui="1"]')) continue;
      if (btn.disabled) continue;
      const label = `${btn.getAttribute?.('aria-label') || ''} ${btn.getAttribute?.('title') || ''}`;
      if (/(?:stop\b|cancel generation|停止|中止)/i.test(label) && isElementVisible(btn)) {
        return true;
      }
    }
    return false;
  }

  function isStreamingActive() {
    if (Date.now() - lastAiMutationAt < 1100) return true;
    if (hasActiveStopButton() && Date.now() - lastAiMutationAt < 3500) return true;
    return false;
  }

  function extractConversationId() {
    try {
      const footer = findMainComposerFooter();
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
    return '__default__';
  }

  function readComposerDraftText(input) {
    if (!input) return '';
    if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
      return String(input.value || '').trim();
    }
    return String(input.innerText ?? input.textContent ?? '').trim();
  }

  // Lexical / Chromium 富文本会把多行粘贴拆成多个 <p> 与 <p><br></p>，导致 innerText 比原文多出连续换行、零宽字符或 NBSP；
  // 统一归一化换行与不可见空白后再比对正文一致性，既精准识别真实改动，又不被富文本段落换行误杀
  function normalizeComposerComparableText(text) {
    return String(text || '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\u00A0/g, ' ')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .join('\n');
  }

  function selectAllInEditable(input) {
    if (!input) return;
    try {
      input.focus();
      const sel = window.getSelection?.();
      if (sel && document.createRange) {
        const range = document.createRange();
        range.selectNodeContents(input);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      try {
        document.execCommand?.('selectAll', false, null);
      } catch {}
      try {
        document.dispatchEvent(new Event('selectionchange'));
      } catch {}
    } catch {}
  }

  function writeTextIntoComposer(input, text) {
    if (!input) return false;
    try {
      input.focus();
      if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
        const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) setter.call(input, text);
        else input.value = text;
        input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        input.setSelectionRange?.(text.length, text.length);
        return true;
      }
      if (input.isContentEditable || input.getAttribute?.('contenteditable') || input.getAttribute?.('data-lexical-editor')) {
        const prevText = readComposerDraftText(input);
        selectAllInEditable(input);
        // 优先用自定义 paste + DataTransfer：Lexical 原生保留多行换行与引用段落
        // 注意：Lexical 接管 paste 时会同步调用 preventDefault() 并异步刷新 DOM；若未接管且输入框文本未变化，必须回退 execCommand，绝不可把旧草稿误判为写入成功
        let ok = false;
        try {
          if (typeof DataTransfer === 'function') {
            const dt = new DataTransfer();
            dt.setData('text/plain', text);
            const pasteEv = new Event('paste', { bubbles: true, cancelable: true });
            Object.defineProperty(pasteEv, 'clipboardData', { value: dt });
            const dispatched = input.dispatchEvent(pasteEv);
            const afterText = readComposerDraftText(input);
            ok =
              !dispatched ||
              Boolean(pasteEv.defaultPrevented) ||
              (afterText.length > 0 && afterText !== prevText);
          }
        } catch {}
        if (!ok) {
          try {
            ok = typeof document.execCommand === 'function' && document.execCommand('insertText', false, text);
          } catch {}
        }
        if (!ok) {
          input.textContent = text;
          input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        }
        return true;
      }
    } catch {}
    return false;
  }

  function findComposerFileInput() {
    const scope = findMainComposerContainer();
    const candidates = [
      ...(scope?.querySelectorAll?.('input[type="file"]') || []),
      ...(document.querySelectorAll?.('input[type="file"]') || []),
    ];
    for (const fi of candidates) {
      if (!fi || fi.closest?.('[data-ag-zh-ui="1"]')) continue;
      return fi;
    }
    return null;
  }

  function attachFilesToComposer(files, inputEl) {
    if (!Array.isArray(files) || files.length === 0) return true;
    try {
      if (typeof DataTransfer !== 'function') return false;
      const dt = new DataTransfer();
      for (const f of files) {
        if (f) dt.items.add(f);
      }
      if (dt.files.length === 0) return false;

      const fileInput = findComposerFileInput();
      if (fileInput) {
        try {
          fileInput.files = dt.files;
          if (!fileInput.files || fileInput.files.length < dt.files.length) {
            return false;
          }
          fileInput.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        } catch {}
      }
      if (inputEl) {
        const pasteEv = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(pasteEv, 'clipboardData', { value: dt });
        inputEl.dispatchEvent(pasteEv);
        // 降级派发 paste 时，必须确认原生输入框监听器通过 preventDefault 接管了附件，否则视为未接收
        return Boolean(pasteEv.defaultPrevented);
      }
    } catch {}
    return false;
  }

  function revokeAttachmentList(list) {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (item?.previewUrl) {
        try {
          URL.revokeObjectURL(item.previewUrl);
        } catch {}
      }
    }
  }

  function releaseStashedUndoAttachments() {
    for (const entry of stashedUndoAttachments.values()) {
      const list = Array.isArray(entry) ? entry : entry?.list;
      revokeAttachmentList(list);
    }
    stashedUndoAttachments.clear();
  }

  function stashAttachmentsForBulkUndo(noteIds = null) {
    releaseStashedUndoAttachments();
    const ids = Array.isArray(noteIds) ? noteIds : Array.from(noteAttachments.keys());
    for (const id of ids) {
      const list = noteAttachments.get(id);
      if (list && list.length > 0) {
        stashedUndoAttachments.set(id, {
          convId: noteAttachmentConv.get(id) || store?.getConversationId?.() || null,
          list,
        });
        noteAttachments.delete(id);
        noteAttachmentConv.delete(id);
      }
    }
  }

  function restoreStashedUndoAttachments() {
    for (const [id, entry] of stashedUndoAttachments.entries()) {
      const list = Array.isArray(entry) ? entry : entry?.list;
      const convId = Array.isArray(entry) ? null : entry?.convId || null;
      if (!list) continue;
      if (!noteAttachments.has(id)) {
        noteAttachments.set(id, list);
        if (convId) noteAttachmentConv.set(id, convId);
      } else {
        revokeAttachmentList(list);
      }
    }
    stashedUndoAttachments.clear();
  }

  function releaseNoteAttachments(noteId) {
    const list = noteAttachments.get(noteId);
    if (!list) {
      noteAttachmentConv.delete(noteId);
      return;
    }
    revokeAttachmentList(list);
    noteAttachments.delete(noteId);
    noteAttachmentConv.delete(noteId);
  }

  function releaseAllAttachments() {
    for (const noteId of Array.from(noteAttachments.keys())) {
      releaseNoteAttachments(noteId);
    }
    noteAttachmentConv.clear();
    releaseStashedUndoAttachments();
  }

  function pruneOldConversationAttachments(activeConvId, maxConvs = 16) {
    const convOrder = [];
    for (const convId of noteAttachmentConv.values()) {
      if (!convId || convId === activeConvId) continue;
      if (!convOrder.includes(convId)) convOrder.push(convId);
    }
    while (convOrder.length > maxConvs) {
      const evictConv = convOrder.shift();
      for (const [noteId, convId] of Array.from(noteAttachmentConv.entries())) {
        if (convId === evictConv) releaseNoteAttachments(noteId);
      }
    }
  }

  function getMissingAttachmentNamesForNote(note) {
    const persisted = Array.isArray(note?.attachmentNames) ? note.attachmentNames : [];
    if (persisted.length === 0) return [];
    const liveList = noteAttachments.get(note.id) || [];
    const liveCounts = new Map();
    for (const item of liveList) {
      if (!item?.file) continue;
      const key = String(item.name || '');
      liveCounts.set(key, (liveCounts.get(key) || 0) + 1);
    }
    const missing = [];
    for (const rawName of persisted) {
      const key = String(rawName || '');
      const rem = liveCounts.get(key) || 0;
      if (rem > 0) {
        liveCounts.set(key, rem - 1);
      } else if (key) {
        missing.push(key);
      }
    }
    return missing;
  }

  function addFilesToNote(noteId, fileList) {
    if (!store || !noteId || !fileList || fileList.length === 0) return 0;
    const list = noteAttachments.get(noteId) || [];
    const curNote = store.getById?.(noteId);
    const missingBefore = curNote ? getMissingAttachmentNamesForNote(curNote) : [];
    let added = 0;
    for (const file of Array.from(fileList)) {
      if (!file) continue;
      if (list.length >= 10) break;
      const isImage = String(file.type || '').startsWith('image/');
      let previewUrl = '';
      if (isImage && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        try {
          previewUrl = URL.createObjectURL(file);
        } catch {}
      }
      attSeq += 1;
      const name = file.name || (isImage ? `image-${attSeq}.png` : `file-${attSeq}`);
      list.push({
        attId: `att-${attSeq}`,
        file,
        name,
        isImage,
        previewUrl,
      });
      const missIdx = missingBefore.indexOf(name);
      if (missIdx >= 0) missingBefore.splice(missIdx, 1);
      added += 1;
    }
    if (added > 0) {
      noteAttachments.set(noteId, list);
      noteAttachmentConv.set(noteId, store.getConversationId());
      store.setAttachmentNames?.(noteId, [...list.map((a) => a.name), ...missingBefore]);
    }
    return added;
  }

  function removeAttachmentFromNote(noteId, attId) {
    const list = noteAttachments.get(noteId);
    if (!list) return false;
    const idx = list.findIndex((a) => a.attId === attId);
    if (idx < 0) return false;
    // 先在删除前计算原本就缺失的文件名，避免刚被用户移除的有效附件被误判为“需重传”
    const curNote = store?.getById?.(noteId);
    const missingBefore = curNote ? getMissingAttachmentNamesForNote(curNote) : [];
    const [removed] = list.splice(idx, 1);
    if (removed?.previewUrl) {
      try {
        URL.revokeObjectURL(removed.previewUrl);
      } catch {}
    }
    if (list.length === 0) {
      noteAttachments.delete(noteId);
      noteAttachmentConv.delete(noteId);
    } else {
      noteAttachments.set(noteId, list);
    }
    store?.setAttachmentNames?.(noteId, [...list.map((a) => a.name), ...missingBefore]);
    return true;
  }

  function removeMissingAttachmentName(noteId, targetName) {
    const curNote = store?.getById?.(noteId);
    if (!curNote) return false;
    const missing = getMissingAttachmentNamesForNote(curNote);
    const idx = missing.indexOf(String(targetName || ''));
    if (idx < 0) return false;
    missing.splice(idx, 1);
    const liveList = noteAttachments.get(noteId) || [];
    store?.setAttachmentNames?.(noteId, [...liveList.map((a) => a.name), ...missing]);
    return true;
  }

  const BLOCK_BREAK_TAGS = new Set([
    'P', 'DIV', 'LI', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'PRE', 'UL', 'OL', 'SECTION', 'ARTICLE',
  ]);

  function collectCleanNodeText(node, parts) {
    if (!node) return;
    if (node.nodeType === 3) {
      if (node.nodeValue) parts.push(node.nodeValue);
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = String(node.tagName || '').toUpperCase();
    if (
      tag === 'STYLE' ||
      tag === 'SCRIPT' ||
      node.getAttribute?.(SLOT_ATTR) === '1' ||
      node.getAttribute?.('data-ag-zh-ui') === '1'
    ) {
      return;
    }
    if (tag === 'BR') {
      parts.push('\n');
      return;
    }
    const isBlockChild = BLOCK_BREAK_TAGS.has(tag);
    const beforeLen = parts.length;
    if (isBlockChild && beforeLen > 0) parts.push('\n');

    const childList = node.childNodes && node.childNodes.length > 0
      ? node.childNodes
      : node.children && node.children.length > 0
        ? node.children
        : null;
    if (childList) {
      for (let i = 0; i < childList.length; i += 1) {
        collectCleanNodeText(childList[i], parts);
      }
    } else if (typeof node.textContent === 'string' && node.textContent.length > 0) {
      parts.push(node.textContent);
    }

    if (isBlockChild && parts.length > beforeLen) parts.push('\n');
  }

  function extractCleanBlockText(el) {
    if (!el) return '';
    try {
      // 始终走同一条纯 DOM 遍历路径并跳过自身注入的槽位节点，确保插入 slotHost 前后文本与 blockKey 100% 逐字节一致，彻底根治列表项批注反复闪现折叠
      const parts = [];
      const childList = el.childNodes && el.childNodes.length > 0
        ? el.childNodes
        : el.children && el.children.length > 0
          ? el.children
          : null;
      if (childList) {
        for (let i = 0; i < childList.length; i += 1) {
          collectCleanNodeText(childList[i], parts);
        }
      } else if (typeof el.textContent === 'string') {
        parts.push(el.textContent);
      }
      return parts
        .join('')
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    } catch {
      return String(el.textContent || '').replace(/\r\n/g, '\n').trim();
    }
  }

  function isValidAnnotatableBlock(el, container) {
    if (!el || !el.isConnected) return false;
    if (el.closest?.('[data-ag-zh-ui="1"]')) return false;
    const tag = el.tagName;
    if (tag === 'LI') {
      if (el.querySelector?.('ul, ol')) return false;
    }
    if (tag === 'P') {
      const parentLi = el.parentElement?.closest?.('li');
      if (parentLi && container.contains(parentLi) && !parentLi.querySelector?.('ul, ol')) {
        return false;
      }
    }
    if (tag === 'BLOCKQUOTE') {
      if (el.querySelector?.('p, li')) return false;
    }
    const text = extractCleanBlockText(el);
    return text.length > 0;
  }

  function scanResponseBlocks() {
    blockKeyToEl = new Map();
    elToBlockMeta = new WeakMap();
    if (typeof document === 'undefined' || !document.querySelectorAll) return;

    const rawContainers = Array.from(document.querySelectorAll(AI_RESPONSE_SELECTOR)).filter(
      (c) =>
        !c.closest?.('[data-ag-zh-ui="1"]') &&
        !c.closest?.(NON_MAIN_COMPOSER_SELECTOR) &&
        !c.closest?.('[data-testid="user-input-step"]')
    );
    // 去重嵌套容器（例如 planner-response-text 内部同时含 data-markdown-root 时仅保留外层一次）
    const containers = rawContainers.filter(
      (c) => !rawContainers.some((other) => other !== c && other.contains?.(c))
    );

    const usedKeys = new Set();
    containers.forEach((container, respIdx) => {
      const rawBlocks = Array.from(container.querySelectorAll(BLOCK_TAG_SELECTOR));
      const blocks = rawBlocks.filter((el) => isValidAnnotatableBlock(el, container));
      const finalBlocks = blocks.length > 0 ? blocks : extractCleanBlockText(container) ? [container] : [];

      finalBlocks.forEach((el, blockIdx) => {
        const text = extractCleanBlockText(el);
        if (!text) return;
        let key = `r${respIdx}:b${blockIdx}:${hashText(text)}`;
        if (usedKeys.has(key)) {
          let dup = 2;
          while (usedKeys.has(`${key}#${dup}`)) dup++;
          key = `${key}#${dup}`;
        }
        usedKeys.add(key);
        const meta = {
          blockKey: key,
          respIdx,
          blockIdx,
          text,
          container,
          el,
        };
        blockKeyToEl.set(key, el);
        elToBlockMeta.set(el, meta);
      });
    });

    if (store) {
      const all = store.getAllAnnotations();
      for (const note of all) {
        if (blockKeyToEl.has(note.blockKey)) {
          const el = blockKeyToEl.get(note.blockKey);
          const meta = elToBlockMeta.get(el);
          if (meta) {
            const curTuple = note.orderTuple || [0, 0, 0];
            if (curTuple[0] !== meta.respIdx || curTuple[1] !== meta.blockIdx) {
              store.syncBlockAnchor(note.id, {
                blockKey: meta.blockKey,
                orderTuple: [meta.respIdx, meta.blockIdx, curTuple[2] || 0],
              });
            }
          }
          continue;
        }
        const normQuote = String(note.quote || '').replace(/\s+/g, ' ').trim();
        for (const [k, el] of blockKeyToEl.entries()) {
          const meta = elToBlockMeta.get(el);
          if (!meta) continue;
          const normMeta = meta.text.replace(/\s+/g, ' ').trim();
          const matched = note.isSelection
            ? meta.text.includes(note.quote) || (normQuote && normMeta.includes(normQuote))
            : meta.text === note.quote || (normQuote && normMeta === normQuote);
          if (matched) {
            store.syncBlockAnchor(note.id, {
              blockKey: k,
              orderTuple: [meta.respIdx, meta.blockIdx, note.orderTuple?.[2] || 0],
            });
            break;
          }
        }
      }
    }
  }

  function findNearestBlockInContainer(container, clientY) {
    if (!container || !Number.isFinite(clientY)) return null;
    let bestEl = null;
    let bestDist = Infinity;
    for (const el of blockKeyToEl.values()) {
      if (!el || !el.isConnected || el === container || !container.contains?.(el)) continue;
      const r = el.getBoundingClientRect?.();
      if (!r || (r.width === 0 && r.height === 0)) continue;
      if (clientY >= r.top - 4 && clientY <= r.bottom + 4) {
        return el;
      }
      const dist = clientY < r.top ? r.top - clientY : clientY - r.bottom;
      if (dist < bestDist) {
        bestDist = dist;
        bestEl = el;
      }
    }
    return bestDist <= 28 ? bestEl : null;
  }

  function findAnnotatableBlockFromTarget(node, clientX, clientY) {
    if (!node) return null;
    let cur = node.nodeType === 1 ? node : node.parentElement;
    if (!cur || cur.closest?.('[data-ag-zh-ui="1"]')) return null;
    const container = cur.closest?.(AI_RESPONSE_SELECTOR);
    if (!container || container.closest?.(NON_MAIN_COMPOSER_SELECTOR)) return null;

    let probe = cur;
    while (probe && container.contains(probe)) {
      if (elToBlockMeta.has(probe)) return probe;
      if (probe === container) break;
      probe = probe.parentElement;
    }

    scanResponseBlocks();
    probe = cur;
    while (probe && container.contains(probe)) {
      if (elToBlockMeta.has(probe)) return probe;
      if (probe === container) break;
      probe = probe.parentElement;
    }
    if (elToBlockMeta.has(container)) return container;
    // 点击落在 AI 回复内的行尾空白、列表缩进区或段间间隙时，按纵向最近距离命中对应段落
    return findNearestBlockInContainer(container, clientY);
  }

  // ========== Apple 蓝外扩呼吸边框 + Light DOM 液态磨砂编辑弹框样式 ==========
  function buildHostPageStyles() {
    return `
      /* 用外扩 box-shadow 撑出 6px 轻盈留白：仅在悬停/编辑/定位时出现，收起后不框死正文，绝不把原文和批注包成同一个颜色块 */
      [data-ag-annot-hover="1"] {
        background-color: rgba(10, 122, 255, 0.055) !important;
        border-radius: 6px !important;
        box-shadow:
          0 0 0 5px rgba(10, 122, 255, 0.055),
          0 0 0 6.2px rgba(10, 122, 255, 0.30) !important;
        transition: background-color 0.16s ease, box-shadow 0.16s ease !important;
      }
      [data-ag-annot-marked="1"][data-ag-annot-hover="1"],
      [data-ag-annot-active="1"] {
        background-color: rgba(10, 122, 255, 0.085) !important;
        border-radius: 6px !important;
        box-shadow:
          0 0 0 5px rgba(10, 122, 255, 0.085),
          0 0 0 6.4px rgba(10, 122, 255, 0.54) !important;
      }
      [data-ag-annot-flash="1"] {
        background-color: rgba(10, 122, 255, 0.15) !important;
        border-radius: 6px !important;
        box-shadow:
          0 0 0 6px rgba(10, 122, 255, 0.15),
          0 0 0 8px rgba(10, 122, 255, 0.68) !important;
        transition: background-color 0.22s ease, box-shadow 0.22s ease !important;
      }

      html[data-ag-annot-dark="1"] [data-ag-annot-hover="1"] {
        background-color: rgba(100, 210, 255, 0.075) !important;
        box-shadow:
          0 0 0 5px rgba(100, 210, 255, 0.075),
          0 0 0 6.2px rgba(100, 210, 255, 0.32) !important;
      }
      html[data-ag-annot-dark="1"] [data-ag-annot-marked="1"][data-ag-annot-hover="1"],
      html[data-ag-annot-dark="1"] [data-ag-annot-active="1"] {
        background-color: rgba(100, 210, 255, 0.115) !important;
        box-shadow:
          0 0 0 5px rgba(100, 210, 255, 0.115),
          0 0 0 6.4px rgba(100, 210, 255, 0.60) !important;
      }
      html[data-ag-annot-dark="1"] [data-ag-annot-flash="1"] {
        background-color: rgba(100, 210, 255, 0.18) !important;
        box-shadow:
          0 0 0 6px rgba(100, 210, 255, 0.18),
          0 0 0 8px rgba(100, 210, 255, 0.74) !important;
      }

      /* 右侧批注面板打开时，为对话主区平滑让出右侧留白，确保完全不挡后面的正文文字，也不被右侧浏览器面板遮挡 */
      [data-ag-annot-pane-shifted="1"] {
        padding-right: var(--ag-annot-reserve, 0px) !important;
        box-sizing: border-box !important;
        transition: padding-right 0.2s cubic-bezier(0.22, 1, 0.36, 1) !important;
      }

      /* Light DOM Apple iOS 26 液态玻璃高级浅银灰磨砂右侧批注面板 */
      .ag-annot-pop {
        --ag-p-fg: #14181f;
        --ag-p-note-fg: #57534e;
        --ag-p-muted: rgba(40, 48, 60, 0.56);
        --ag-p-accent: #0a7aff;
        --ag-p-bg: linear-gradient(155deg, rgba(238, 240, 245, 0.78) 0%, rgba(226, 230, 237, 0.68) 100%);
        --ag-p-quote-bg: rgba(255, 255, 255, 0.76);
        --ag-p-quote-border: rgba(15, 23, 42, 0.08);
        --ag-p-border: rgba(255, 255, 255, 0.78);
        --ag-p-shadow:
          0 22px 52px -12px rgba(15, 23, 42, 0.17),
          0 6px 18px -4px rgba(15, 23, 42, 0.07),
          0 0 0 0.75px rgba(15, 23, 42, 0.09),
          inset 0 1.5px 1px rgba(255, 255, 255, 0.92),
          inset 0 -1px 1px rgba(15, 23, 42, 0.05),
          inset 0 0 18px rgba(255, 255, 255, 0.28);
        --ag-p-input-bg: rgba(253, 247, 236, 0.88);
        --ag-p-input-border: rgba(217, 158, 72, 0.34);
        --ag-p-hover: rgba(15, 23, 42, 0.07);
        --ag-p-chip-bg: rgba(255, 255, 255, 0.64);
        --ag-p-chip-border: rgba(15, 23, 42, 0.12);
        --ag-p-btn-bg: #1c2028;
        --ag-p-btn-fg: #ffffff;
        --ag-p-danger: #dc2626;
        position: fixed !important;
        z-index: 2147483638 !important;
        width: 348px;
        max-width: calc(100vw - 24px) !important;
        border-radius: 20px !important;
        padding: 18px 18px 15px 18px !important;
        background: var(--ag-p-bg) !important;
        border: 1px solid var(--ag-p-border) !important;
        box-shadow: var(--ag-p-shadow) !important;
        backdrop-filter: blur(36px) saturate(165%) brightness(1.03) !important;
        -webkit-backdrop-filter: blur(36px) saturate(165%) brightness(1.03) !important;
        color: var(--ag-p-fg) !important;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", sans-serif !important;
        box-sizing: border-box !important;
        display: none;
        animation: agAnnotPopIn 0.09s cubic-bezier(0.22, 1, 0.36, 1);
        transition: border-color 0.12s ease, box-shadow 0.12s ease !important;
      }
      .ag-annot-pop.is-open {
        display: block !important;
      }
      .ag-annot-pop.is-dragover {
        border: 1.5px dashed var(--ag-p-accent) !important;
        box-shadow:
          0 24px 56px -12px rgba(10, 122, 255, 0.24),
          0 0 0 3px rgba(10, 122, 255, 0.16) !important;
      }
      .ag-annot-pop.is-dark {
        --ag-p-fg: #f1f5f9;
        --ag-p-note-fg: #d6ccbc;
        --ag-p-muted: rgba(214, 222, 235, 0.62);
        --ag-p-accent: #64d2ff;
        --ag-p-bg: linear-gradient(155deg, rgba(64, 68, 78, 0.72) 0%, rgba(44, 48, 57, 0.66) 100%);
        --ag-p-quote-bg: rgba(255, 255, 255, 0.07);
        --ag-p-quote-border: rgba(255, 255, 255, 0.10);
        --ag-p-border: rgba(255, 255, 255, 0.22);
        --ag-p-shadow:
          0 28px 64px -12px rgba(0, 0, 0, 0.60),
          0 6px 18px -4px rgba(0, 0, 0, 0.32),
          0 0 0 0.75px rgba(255, 255, 255, 0.10),
          inset 0 1px 1.2px rgba(255, 255, 255, 0.22),
          inset 0 0 18px rgba(255, 255, 255, 0.05);
        --ag-p-input-bg: rgba(46, 38, 28, 0.72);
        --ag-p-input-border: rgba(245, 180, 75, 0.28);
        --ag-p-hover: rgba(255, 255, 255, 0.11);
        --ag-p-chip-bg: rgba(255, 255, 255, 0.10);
        --ag-p-chip-border: rgba(255, 255, 255, 0.18);
        --ag-p-btn-bg: #f1f5f9;
        --ag-p-btn-fg: #111317;
        --ag-p-danger: #f87171;
      }
      @keyframes agAnnotPopIn {
        from { opacity: 0; transform: translateX(6px) scale(0.995); }
        to { opacity: 1; transform: translateX(0) scale(1); }
      }
      .ag-annot-pop * {
        box-sizing: border-box !important;
      }
      .ag-annot-pop-head {
        display: flex !important;
        align-items: center !important;
        justify-content: space-between !important;
        gap: 10px !important;
        margin-bottom: 14px !important;
      }
      .ag-annot-pop-title {
        font-size: 14px !important;
        font-weight: 600 !important;
        color: var(--ag-p-fg) !important;
        letter-spacing: -0.01em !important;
      }
      .ag-annot-pop-close {
        appearance: none !important;
        border: none !important;
        background: transparent !important;
        color: var(--ag-p-fg) !important;
        opacity: 0.65 !important;
        width: 26px !important;
        height: 26px !important;
        border-radius: 8px !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        cursor: pointer !important;
        font-size: 15px !important;
        padding: 0 !important;
        transition: background 0.14s ease, opacity 0.14s ease !important;
      }
      .ag-annot-pop-close:hover {
        background: var(--ag-p-hover) !important;
        opacity: 1 !important;
      }
      .ag-annot-pop-quote {
        margin-bottom: 12px !important;
        padding: 9px 12px !important;
        border-radius: 12px !important;
        background: var(--ag-p-quote-bg) !important;
        border: 1px solid var(--ag-p-quote-border) !important;
        font-size: 12.5px !important;
        line-height: 1.58 !important;
        color: var(--ag-p-fg) !important;
        max-height: 92px !important;
        overflow-y: auto !important;
        white-space: pre-wrap !important;
        word-break: break-word !important;
      }
      .ag-annot-pop-ta {
        display: block !important;
        width: 100% !important;
        height: 96px !important;
        min-height: 96px !important;
        max-height: 220px !important;
        resize: vertical !important;
        overflow-y: auto !important;
        padding: 12px 14px !important;
        border-radius: 14px !important;
        border: 1px solid var(--ag-p-input-border) !important;
        background: var(--ag-p-input-bg) !important;
        box-shadow: inset 0 1px 2px rgba(15, 23, 42, 0.04) !important;
        color: var(--ag-p-note-fg) !important;
        font-family: inherit !important;
        font-size: 13.5px !important;
        line-height: 1.55 !important;
        outline: none !important;
        transition: border-color 0.16s ease, box-shadow 0.16s ease, background 0.16s ease !important;
      }
      .ag-annot-pop-ta::placeholder {
        color: var(--ag-p-muted) !important;
      }
      .ag-annot-pop-ta:focus {
        border-color: rgba(15, 23, 42, 0.42) !important;
        box-shadow: 0 0 0 3px rgba(10, 122, 255, 0.12), inset 0 1px 2px rgba(15, 23, 42, 0.03) !important;
      }
      .ag-annot-pop.is-dark .ag-annot-pop-ta:focus {
        border-color: var(--ag-p-accent) !important;
        box-shadow: 0 0 0 3px rgba(100, 210, 255, 0.18) !important;
      }
      .ag-annot-att-list {
        display: flex !important;
        flex-wrap: wrap !important;
        gap: 8px !important;
        margin-top: 10px !important;
      }
      .ag-annot-att-list:empty {
        display: none !important;
      }
      .ag-annot-att-thumb {
        position: relative !important;
        width: 48px !important;
        height: 48px !important;
        border-radius: 10px !important;
        overflow: hidden !important;
        border: 1px solid var(--ag-p-chip-border) !important;
        background: var(--ag-p-chip-bg) !important;
      }
      .ag-annot-att-thumb img {
        width: 100% !important;
        height: 100% !important;
        object-fit: cover !important;
        display: block !important;
      }
      .ag-annot-att-thumb-del {
        position: absolute !important;
        top: 2px !important;
        right: 2px !important;
        width: 16px !important;
        height: 16px !important;
        border-radius: 999px !important;
        border: none !important;
        background: rgba(15, 23, 42, 0.72) !important;
        color: #fff !important;
        font-size: 10px !important;
        line-height: 1 !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        cursor: pointer !important;
        padding: 0 !important;
      }
      .ag-annot-att-chip {
        display: inline-flex !important;
        align-items: center !important;
        gap: 6px !important;
        max-width: 210px !important;
        padding: 5px 8px 5px 10px !important;
        border-radius: 10px !important;
        border: 1px solid var(--ag-p-chip-border) !important;
        background: var(--ag-p-chip-bg) !important;
        font-size: 11.5px !important;
        color: var(--ag-p-fg) !important;
      }
      .ag-annot-att-chip.is-missing {
        border-color: rgba(217, 119, 6, 0.48) !important;
        background: rgba(254, 243, 199, 0.72) !important;
        color: #92400e !important;
      }
      [data-ag-annot-dark="1"] .ag-annot-att-chip.is-missing {
        border-color: rgba(251, 191, 36, 0.42) !important;
        background: rgba(120, 53, 15, 0.36) !important;
        color: #fde68a !important;
      }
      .ag-annot-att-name {
        overflow: hidden !important;
        text-overflow: ellipsis !important;
        white-space: nowrap !important;
      }
      .ag-annot-att-del {
        appearance: none !important;
        border: none !important;
        background: transparent !important;
        color: var(--ag-p-muted) !important;
        cursor: pointer !important;
        font-size: 12px !important;
        padding: 0 2px !important;
        line-height: 1 !important;
      }
      .ag-annot-att-del:hover { color: var(--ag-p-danger) !important; }
      .ag-annot-pop-foot {
        margin-top: 12px !important;
        display: flex !important;
        align-items: center !important;
        justify-content: space-between !important;
        gap: 8px !important;
      }
      .ag-annot-pop-foot-left {
        display: inline-flex !important;
        align-items: center !important;
        gap: 6px !important;
        min-width: 0 !important;
      }
      .ag-annot-pop-hint {
        font-size: 11.5px !important;
        color: var(--ag-p-muted) !important;
        white-space: nowrap !important;
        overflow: hidden !important;
        text-overflow: ellipsis !important;
      }
      .ag-note-mode-select {
        appearance: none !important;
        -webkit-appearance: none !important;
        height: 24px !important;
        padding: 0 20px 0 8px !important;
        border-radius: 999px !important;
        border: 1px solid var(--ag-p-chip-border) !important;
        background-color: var(--ag-p-chip-bg) !important;
        background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='10' viewBox='0 0 24 24' fill='none' stroke='%2364748b' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E") !important;
        background-repeat: no-repeat !important;
        background-position: right 6px center !important;
        background-size: 10px 10px !important;
        color: var(--ag-p-fg) !important;
        font-family: inherit !important;
        font-size: 11px !important;
        font-weight: 500 !important;
        cursor: pointer !important;
        outline: none !important;
        flex-shrink: 0 !important;
        transition: border-color 0.14s ease, background-color 0.14s ease, color 0.14s ease !important;
      }
      .ag-note-mode-select.is-quoted {
        border-color: rgba(10, 122, 255, 0.36) !important;
        background-color: rgba(10, 122, 255, 0.11) !important;
        color: var(--ag-p-accent) !important;
        font-weight: 600 !important;
      }
      .ag-annot-pop-actions {
        display: inline-flex !important;
        align-items: center !important;
        gap: 4px !important;
        flex-shrink: 0 !important;
      }
      .ag-annot-icon-btn {
        appearance: none !important;
        border: 1px solid transparent !important;
        background: transparent !important;
        color: var(--ag-p-fg) !important;
        opacity: 0.68 !important;
        width: 28px !important;
        height: 28px !important;
        border-radius: 8px !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        cursor: pointer !important;
        padding: 0 !important;
        transition: background 0.14s ease, opacity 0.14s ease, color 0.14s ease !important;
      }
      .ag-annot-icon-btn:hover:not(:disabled) {
        background: var(--ag-p-hover) !important;
        opacity: 1 !important;
      }
      .ag-annot-icon-btn:disabled {
        opacity: 0.24 !important;
        cursor: not-allowed !important;
      }
      .ag-annot-icon-btn.is-danger:hover:not(:disabled) {
        color: var(--ag-p-danger) !important;
        background: rgba(220, 38, 38, 0.10) !important;
        opacity: 1 !important;
      }
      .ag-annot-done-btn {
        appearance: none !important;
        border: none !important;
        background: var(--ag-p-btn-bg) !important;
        color: var(--ag-p-btn-fg) !important;
        height: 29px !important;
        padding: 0 13px !important;
        border-radius: 10px !important;
        font-size: 12px !important;
        font-weight: 600 !important;
        cursor: pointer !important;
        margin-left: 3px !important;
        transition: opacity 0.14s ease, transform 0.12s ease !important;
      }
      .ag-annot-done-btn:hover { opacity: 0.88 !important; }
      .ag-annot-done-btn:active { transform: scale(0.97) !important; }

      /* 批注面板内置语音录音按钮：录音时呈现与原生一致的红底呼吸脉冲 */
      .ag-annot-icon-btn.is-recording {
        background: #ef4444 !important;
        color: #ffffff !important;
        opacity: 1 !important;
        border-color: rgba(239, 68, 68, 0.5) !important;
        box-shadow: 0 0 0 3px rgba(239, 68, 68, 0.22) !important;
        animation: agAnnotMicPulse 1.35s ease-in-out infinite !important;
      }
      .ag-annot-icon-btn.is-recording:hover:not(:disabled) {
        background: #dc2626 !important;
        color: #ffffff !important;
        opacity: 1 !important;
      }
      @keyframes agAnnotMicPulse {
        0%, 100% { box-shadow: 0 0 0 2px rgba(239, 68, 68, 0.24); }
        50% { box-shadow: 0 0 0 5px rgba(239, 68, 68, 0.10); }
      }
      .ag-annot-pop-hint.is-recording {
        color: var(--ag-p-danger) !important;
        font-weight: 600 !important;
      }

      /* 批注语音录制及收尾期间：隔离底部主输入框，避免原本空白的主对话框蹦字、露流式底色、100ms 淡出闪烁或被撑高 */
      [data-ag-annot-voice-mirror="1"],
      [data-ag-annot-voice-mirror="1"] * {
        color: transparent !important;
        -webkit-text-fill-color: transparent !important;
        background: transparent !important;
        text-decoration: none !important;
        caret-color: transparent !important;
        transition: none !important;
      }
      [data-ag-annot-voice-mirror="1"]::selection,
      [data-ag-annot-voice-mirror="1"] *::selection {
        background: transparent !important;
        color: transparent !important;
      }
      [data-ag-annot-voice-mirror="1"] {
        height: var(--ag-annot-voice-lock-h, auto) !important;
        max-height: var(--ag-annot-voice-lock-h, 300px) !important;
        overflow: hidden !important;
      }
      [data-ag-annot-voice-empty="1"] {
        height: 40px !important;
        min-height: 40px !important;
        max-height: 40px !important;
        overflow: hidden !important;
      }
      [data-ag-annot-voice-wrap="1"] {
        position: relative !important;
      }
      [data-ag-annot-voice-wrap="1"] > p {
        opacity: 0 !important;
      }
      [data-ag-annot-voice-wrap="1"]::after {
        content: attr(data-ag-annot-voice-placeholder);
        position: absolute !important;
        left: 8px !important;
        right: 8px !important;
        top: 8px !important;
        line-height: 24px !important;
        font-size: 14px !important;
        color: rgba(110, 118, 132, 0.72) !important;
        pointer-events: none !important;
        white-space: nowrap !important;
        overflow: hidden !important;
        text-overflow: ellipsis !important;
        z-index: 2 !important;
      }
      [data-ag-annot-voice-wrap="1"][data-ag-annot-voice-has-draft="1"]::after {
        color: inherit !important;
        white-space: pre-wrap !important;
        display: -webkit-box !important;
        -webkit-line-clamp: 3 !important;
        -webkit-box-orient: vertical !important;
      }
      html[data-ag-annot-dark="1"] [data-ag-annot-voice-wrap="1"]:not([data-ag-annot-voice-has-draft="1"])::after {
        color: rgba(186, 196, 212, 0.56) !important;
      }

      /* 发送后批注气泡清爽呈现：无损隐藏原始模板节点，停用/卸载时立即还原 */
      [data-ag-annot-raw-hidden="1"] {
        display: none !important;
      }

      /* 底框为空但已有待发批注时：恢复原生禁用发送按钮的可点视觉反馈，或在空底框右侧补原生风格直发键 */
      [data-ag-annot-send-ready="1"] {
        opacity: 1 !important;
        cursor: pointer !important;
        pointer-events: auto !important;
      }
      .ag-annot-inline-send {
        appearance: none !important;
        position: relative !important;
        border: none !important;
        width: 28px !important;
        height: 28px !important;
        border-radius: 999px !important;
        margin-left: 4px !important;
        background: #14181f !important;
        color: #ffffff !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        cursor: pointer !important;
        flex-shrink: 0 !important;
        padding: 0 !important;
        box-shadow: 0 2px 8px -2px rgba(15, 23, 42, 0.28) !important;
        transition: transform 0.12s ease, opacity 0.14s ease !important;
      }
      .ag-annot-inline-send:hover { opacity: 0.88 !important; }
      .ag-annot-inline-send:active { transform: scale(0.94) !important; }
      html[data-ag-annot-dark="1"] .ag-annot-inline-send {
        background: #f1f5f9 !important;
        color: #111317 !important;
      }
      .ag-annot-inline-send-badge {
        position: absolute !important;
        top: -4px !important;
        right: -4px !important;
        min-width: 15px !important;
        height: 15px !important;
        padding: 0 3.5px !important;
        border-radius: 999px !important;
        background: #0a7aff !important;
        color: #ffffff !important;
        font-size: 9.5px !important;
        font-weight: 700 !important;
        line-height: 15px !important;
        text-align: center !important;
        pointer-events: none !important;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.22) !important;
      }
      html[data-ag-annot-dark="1"] .ag-annot-inline-send-badge {
        background: #64d2ff !important;
        color: #0f172a !important;
      }
    `;
  }

  function buildSentBubbleStyles() {
    return `
      :host {
        all: initial;
        display: block;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", sans-serif;
      }
      * { box-sizing: border-box; }
      .sb-root {
        --fg: #14181f;
        --muted: rgba(45, 55, 72, 0.62);
        --accent: #0a7aff;
        --accent-soft: rgba(10, 122, 255, 0.08);
        --accent-border: rgba(10, 122, 255, 0.24);
        --num-bg: rgba(15, 23, 42, 0.08);
        --num-fg: #334155;
        --quote-bg: rgba(15, 23, 42, 0.045);
        --quote-border: rgba(15, 23, 42, 0.12);
        --divider: rgba(15, 23, 42, 0.08);
        display: flex;
        flex-direction: column;
        gap: 7px;
        color: var(--fg);
        font-size: 14px;
        line-height: 1.56;
      }
      .sb-root.is-dark {
        --fg: #f1f5f9;
        --muted: rgba(214, 222, 235, 0.62);
        --accent: #64d2ff;
        --accent-soft: rgba(100, 210, 255, 0.11);
        --accent-border: rgba(100, 210, 255, 0.28);
        --num-bg: rgba(255, 255, 255, 0.11);
        --num-fg: #e2e8f0;
        --quote-bg: rgba(255, 255, 255, 0.06);
        --quote-border: rgba(255, 255, 255, 0.14);
        --divider: rgba(255, 255, 255, 0.10);
      }
      .sb-list {
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
      .sb-item {
        display: flex;
        align-items: flex-start;
        gap: 8px;
      }
      .sb-num {
        min-width: 19px;
        height: 19px;
        padding: 0 5px;
        margin-top: 2px;
        border-radius: 999px;
        background: var(--num-bg);
        color: var(--num-fg);
        font-size: 11px;
        font-weight: 700;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      .sb-body {
        min-width: 0;
        flex: 1;
        display: flex;
        flex-direction: column;
        gap: 4px;
      }
      .sb-comment {
        white-space: pre-wrap;
        word-break: break-word;
      }
      .sb-atts {
        font-size: 11.5px;
        color: var(--muted);
      }
      .sb-quote {
        margin-top: 2px;
        padding: 5px 9px;
        border-radius: 8px;
        border-left: 2px solid var(--accent-border);
        background: var(--quote-bg);
        color: var(--muted);
        font-size: 12px;
        line-height: 1.48;
        white-space: pre-wrap;
        word-break: break-word;
      }
      .sb-extra {
        padding-top: 6px;
        border-top: 1px dashed var(--divider);
        white-space: pre-wrap;
        word-break: break-word;
      }
      .sb-foot {
        display: flex;
        align-items: center;
        gap: 6px;
        margin-top: 1px;
      }
      .sb-toggle {
        appearance: none;
        border: 1px solid var(--accent-border);
        background: var(--accent-soft);
        color: var(--accent);
        border-radius: 999px;
        padding: 2px 9px;
        font-family: inherit;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        transition: opacity 0.14s ease;
      }
      .sb-toggle:hover { opacity: 0.85; }
    `;
  }

  // 收起态：独立贴在原文下方的温润暖砂便签卡（与冷白/深色 AI 原文形成一眼可见的色温与明暗差，不框死正文）
  function buildSlotStyles() {
    return `
      :host {
        all: initial;
        display: block;
        margin: 10px 0 8px 0;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", sans-serif;
      }
      * { box-sizing: border-box; }
      .slot-root {
        --fg: #57534e;
        --muted: rgba(87, 83, 78, 0.68);
        --accent: #d97706;
        --chip-bg: rgba(253, 246, 233, 0.95);
        --chip-border: rgba(217, 158, 72, 0.28);
        --chip-left-bar: rgba(217, 119, 6, 0.65);
        --chip-hover-border: rgba(217, 119, 6, 0.54);
        --chip-shadow: 0 2px 8px -3px rgba(120, 74, 15, 0.09);
        --hover-bg: rgba(120, 74, 15, 0.06);
        --danger: #dc2626;
        display: flex;
        flex-direction: column;
        gap: 6px;
        color: var(--fg);
        font-size: 12.5px;
        line-height: 1.5;
      }
      .slot-root.is-dark {
        --fg: #d2c8b8;
        --muted: rgba(210, 200, 184, 0.64);
        --accent: #f59e0b;
        --chip-bg: rgba(48, 39, 28, 0.90);
        --chip-border: rgba(245, 180, 75, 0.24);
        --chip-left-bar: rgba(245, 180, 75, 0.68);
        --chip-hover-border: rgba(245, 180, 75, 0.52);
        --chip-shadow: 0 4px 12px -4px rgba(0, 0, 0, 0.34);
        --hover-bg: rgba(255, 255, 255, 0.10);
        --danger: #f87171;
      }
      .note-strip {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 10px;
        padding: 7.5px 12px;
        border-radius: 11px;
        border: 1px solid var(--chip-border);
        border-left: 2.5px solid var(--chip-left-bar);
        background: var(--chip-bg);
        box-shadow: var(--chip-shadow);
        cursor: pointer;
        transition: border-color 0.15s ease, transform 0.12s ease;
      }
      .note-strip:hover {
        border-color: var(--chip-hover-border);
      }
      .note-strip.is-sent {
        background: rgba(244, 244, 246, 0.84);
        border-color: rgba(148, 163, 184, 0.28);
        border-left-color: rgba(148, 163, 184, 0.56);
        color: #6b7280;
        box-shadow: none;
        cursor: default;
      }
      .slot-root.is-dark .note-strip.is-sent {
        background: rgba(42, 46, 54, 0.72);
        border-color: rgba(148, 163, 184, 0.20);
        border-left-color: rgba(148, 163, 184, 0.42);
        color: #9ca3af;
      }
      .note-strip.is-sent:hover {
        border-color: rgba(148, 163, 184, 0.42);
      }
      .note-strip.is-sent .icon-btn {
        opacity: 0.42;
      }
      .note-strip.is-sent:hover .icon-btn {
        opacity: 0.92;
      }
      .note-sent-badge {
        height: 19px;
        padding: 0 6px;
        border-radius: 999px;
        background: rgba(148, 163, 184, 0.18);
        color: #6b7280;
        font-size: 10.5px;
        font-weight: 600;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        margin-top: 1px;
        white-space: nowrap;
      }
      .slot-root.is-dark .note-sent-badge {
        background: rgba(148, 163, 184, 0.16);
        color: #9ca3af;
      }
      .note-strip-body {
        min-width: 0;
        flex: 1;
        display: flex;
        align-items: flex-start;
        gap: 8px;
      }
      .note-badge {
        min-width: 19px;
        height: 19px;
        padding: 0 5px;
        border-radius: 999px;
        background: var(--accent);
        color: #ffffff;
        font-size: 11px;
        font-weight: 700;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        margin-top: 1px;
      }
      .slot-root.is-dark .note-badge {
        color: #0f172a;
      }
      .note-text-wrap {
        min-width: 0;
        flex: 1;
        word-break: break-word;
        white-space: pre-wrap;
      }
      .note-sel-preview {
        color: var(--muted);
        font-size: 11.5px;
        margin-right: 6px;
      }
      .note-strip-actions {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .note-mode-select {
        appearance: none;
        -webkit-appearance: none;
        height: 22px;
        padding: 0 18px 0 8px;
        border-radius: 999px;
        border: 1px solid var(--chip-border);
        background-color: transparent;
        background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='10' viewBox='0 0 24 24' fill='none' stroke='%2364748b' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E");
        background-repeat: no-repeat;
        background-position: right 6px center;
        background-size: 9px 9px;
        color: var(--muted);
        font-family: inherit;
        font-size: 11px;
        font-weight: 500;
        cursor: pointer;
        outline: none;
      }
      .note-mode-select:hover {
        color: var(--fg);
        border-color: var(--chip-hover-border);
      }
      .note-mode-select.is-quoted {
        border-color: var(--chip-hover-border);
        background-color: rgba(217, 119, 6, 0.11);
        color: var(--accent);
        font-weight: 600;
      }
      .icon-btn {
        appearance: none;
        border: none;
        background: transparent;
        color: var(--muted);
        width: 24px;
        height: 24px;
        border-radius: 7px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        padding: 0;
        flex-shrink: 0;
        transition: background 0.14s ease, color 0.14s ease;
      }
      .icon-btn:hover {
        color: var(--danger);
        background: rgba(220, 38, 38, 0.10);
      }
    `;
  }

  function buildOverlayStyles() {
    return `
      :host {
        all: initial;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", sans-serif;
      }
      * { box-sizing: border-box; }
      .ov-root {
        --fg: #14181f;
        --muted: rgba(54, 62, 74, 0.64);
        --accent: #0a7aff;
        --accent-soft: rgba(10, 122, 255, 0.09);
        --accent-border: rgba(10, 122, 255, 0.30);
        --glass-bg: linear-gradient(155deg, rgba(255, 255, 255, 0.92) 0%, rgba(246, 249, 254, 0.84) 100%);
        --glass-border: rgba(128, 138, 154, 0.32);
        --glass-shadow:
          0 14px 36px -10px rgba(30, 41, 59, 0.18),
          0 2px 8px rgba(30, 41, 59, 0.06),
          inset 0 1px 1.2px rgba(255, 255, 255, 0.98);
        --card-bg: rgba(255, 255, 255, 0.88);
        --border: rgba(15, 23, 42, 0.10);
        --hover: rgba(15, 23, 42, 0.06);
        --send-bg: #14181f;
        --send-fg: #ffffff;
        --danger: #dc2626;
        color: var(--fg);
        font-size: 12px;
        line-height: 1.45;
      }
      .ov-root.is-dark {
        --fg: #f1f5f9;
        --muted: rgba(214, 222, 235, 0.64);
        --accent: #64d2ff;
        --accent-soft: rgba(100, 210, 255, 0.13);
        --accent-border: rgba(100, 210, 255, 0.36);
        --glass-bg: linear-gradient(155deg, rgba(34, 39, 50, 0.92) 0%, rgba(22, 26, 35, 0.86) 100%);
        --glass-border: rgba(255, 255, 255, 0.17);
        --glass-shadow:
          0 20px 44px -10px rgba(0, 0, 0, 0.56),
          0 2px 10px rgba(0, 0, 0, 0.30),
          inset 0 1px 1px rgba(255, 255, 255, 0.12);
        --card-bg: rgba(38, 43, 55, 0.90);
        --border: rgba(255, 255, 255, 0.10);
        --hover: rgba(255, 255, 255, 0.10);
        --send-bg: #f1f5f9;
        --send-fg: #111317;
        --danger: #f87171;
      }
      .hover-btn, .sel-btn {
        position: fixed;
        z-index: 2147483634;
        display: none;
        align-items: center;
        gap: 4px;
        padding: 4px 11px;
        border-radius: 999px;
        border: 1px solid var(--glass-border);
        background: var(--glass-bg);
        backdrop-filter: blur(16px) saturate(180%);
        -webkit-backdrop-filter: blur(16px) saturate(180%);
        box-shadow:
          0 6px 18px -4px rgba(15, 23, 42, 0.14),
          inset 0 1px 1px rgba(255, 255, 255, 0.95);
        color: var(--fg);
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        user-select: none;
        transition: transform 0.12s ease, border-color 0.12s ease, color 0.12s ease;
      }
      .hover-btn.is-open, .sel-btn.is-open { display: inline-flex; }
      /* 隐形安全桥接区：向左延伸 16px 紧贴段落右缘，上下右各扩 8px，右滑去点「＋ 批注」零断触 */
      .hover-btn::before {
        content: "";
        position: absolute;
        left: -16px;
        right: -8px;
        top: -8px;
        bottom: -8px;
        background: transparent;
      }
      .hover-btn:hover, .sel-btn:hover {
        transform: translateY(-1px);
        border-color: var(--accent-border);
        color: var(--accent);
      }

      .dock-wrap {
        position: fixed;
        z-index: 2147483635;
        display: none;
        flex-direction: column;
        gap: 8px;
        pointer-events: none;
      }
      .dock-wrap.is-open { display: flex; }

      .panel-card {
        pointer-events: auto;
        display: none;
        flex-direction: column;
        max-height: min(44vh, 380px);
        border-radius: 16px;
        border: 1px solid var(--glass-border);
        background: var(--glass-bg);
        backdrop-filter: blur(22px) saturate(185%);
        -webkit-backdrop-filter: blur(22px) saturate(185%);
        box-shadow: var(--glass-shadow);
        overflow: hidden;
      }
      .panel-card.is-open { display: flex; }
      .panel-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 10px 14px;
        border-bottom: 1px solid var(--border);
        font-size: 12.5px;
        font-weight: 650;
      }
      .panel-list {
        overflow-y: auto;
        padding: 10px;
        display: flex;
        flex-direction: column;
        gap: 8px;
      }
      .memo-card {
        border-radius: 12px;
        border: 1px solid rgba(217, 158, 72, 0.28);
        border-left: 2.5px solid rgba(217, 119, 6, 0.65);
        background: rgba(253, 246, 233, 0.92);
        padding: 10px 12px;
        cursor: pointer;
        transition: border-color 0.14s ease, box-shadow 0.14s ease;
      }
      .ov-root.is-dark .memo-card {
        border-color: rgba(245, 180, 75, 0.24);
        border-left-color: rgba(245, 180, 75, 0.68);
        background: rgba(48, 39, 28, 0.90);
      }
      .memo-card:hover {
        border-color: rgba(217, 119, 6, 0.52);
        box-shadow: 0 4px 12px -4px rgba(120, 74, 15, 0.14);
      }
      .memo-top {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 5px;
      }
      .memo-ord {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        min-width: 0;
        font-size: 11.5px;
        color: var(--muted);
      }
      .ord-pill {
        width: 18px;
        height: 18px;
        border-radius: 999px;
        background: #d97706;
        color: #fff;
        font-size: 10.5px;
        font-weight: 700;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
      }
      .ov-root.is-dark .ord-pill {
        background: #f59e0b;
        color: #1c1917;
      }
      .memo-quote {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      .memo-comment {
        font-size: 12.5px;
        color: #57534e;
        white-space: pre-wrap;
        word-break: break-word;
        line-height: 1.5;
      }
      .ov-root.is-dark .memo-comment {
        color: #d2c8b8;
      }
      .memo-actions {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        flex-shrink: 0;
      }
      .mini-btn {
        appearance: none;
        border: 1px solid var(--border);
        background: transparent;
        color: var(--muted);
        border-radius: 7px;
        padding: 2px 8px;
        font-size: 11px;
        cursor: pointer;
      }
      .mini-btn:hover { background: var(--hover); color: var(--fg); }
      .mini-btn.danger:hover { color: var(--danger); }
      .memo-mode-select {
        appearance: none;
        -webkit-appearance: none;
        height: 21px;
        padding: 0 17px 0 7px;
        border-radius: 7px;
        border: 1px solid var(--border);
        background-color: transparent;
        background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='9' height='9' viewBox='0 0 24 24' fill='none' stroke='%2364748b' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E");
        background-repeat: no-repeat;
        background-position: right 5px center;
        background-size: 9px 9px;
        color: var(--muted);
        font-family: inherit;
        font-size: 11px;
        cursor: pointer;
        outline: none;
      }
      .memo-mode-select:hover { background-color: var(--hover); color: var(--fg); }
      .memo-mode-select.is-quoted {
        border-color: var(--accent-border);
        background-color: var(--accent-soft);
        color: var(--accent);
        font-weight: 600;
      }

      .dock-bar {
        pointer-events: auto;
        display: inline-flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        padding: 6px 8px 6px 11px;
        border-radius: 999px;
        border: 1px solid var(--glass-border);
        background: var(--glass-bg);
        backdrop-filter: blur(18px) saturate(180%);
        -webkit-backdrop-filter: blur(18px) saturate(180%);
        box-shadow: var(--glass-shadow);
      }
      .dock-left {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }
      .toggle-panel-btn {
        appearance: none;
        border: none;
        background: transparent;
        color: var(--fg);
        display: inline-flex;
        align-items: center;
        gap: 7px;
        padding: 2px 5px;
        border-radius: 8px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
      }
      .toggle-panel-btn:hover { background: var(--hover); }
      .count-badge {
        min-width: 19px;
        height: 19px;
        padding: 0 6px;
        border-radius: 999px;
        background: var(--accent);
        color: #fff;
        font-size: 11px;
        font-weight: 700;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .ov-root.is-dark .count-badge { color: #0f172a; }
      .dock-right {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex-shrink: 0;
      }
      .ghost-btn {
        appearance: none;
        border: none;
        background: transparent;
        color: var(--muted);
        font-size: 11.5px;
        padding: 4px 8px;
        border-radius: 999px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 4px;
      }
      .ghost-btn:hover { background: var(--hover); color: var(--fg); }
      .ghost-btn.undo-accent {
        color: var(--accent);
        font-weight: 600;
      }
      .quote-mode-wrap {
        position: relative;
        display: inline-flex;
        align-items: center;
      }
      .quote-mode-btn {
        appearance: none;
        border: 1px solid var(--border);
        background: transparent;
        color: var(--fg);
        font-size: 11.5px;
        font-weight: 500;
        padding: 3.5px 9px;
        border-radius: 999px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
      }
      .quote-mode-btn:hover,
      .quote-mode-btn.is-open {
        background: var(--hover);
        border-color: var(--accent-border);
      }
      .quote-mode-btn.is-full {
        border-color: var(--accent-border);
        background: var(--accent-soft);
        color: var(--accent);
        font-weight: 600;
      }
      .quote-mode-caret {
        font-size: 9px;
        opacity: 0.72;
        line-height: 1;
      }
      .quote-mode-menu {
        position: absolute;
        right: 0;
        bottom: calc(100% + 8px);
        z-index: 2147483640;
        width: 232px;
        padding: 6px;
        border-radius: 15px;
        border: 1px solid var(--glass-border);
        background: linear-gradient(155deg, rgba(240, 242, 247, 0.86) 0%, rgba(229, 233, 240, 0.78) 100%);
        backdrop-filter: blur(32px) saturate(165%);
        -webkit-backdrop-filter: blur(32px) saturate(165%);
        box-shadow:
          0 18px 40px -10px rgba(15, 23, 42, 0.20),
          0 4px 12px -2px rgba(15, 23, 42, 0.08),
          inset 0 1px 1px rgba(255, 255, 255, 0.90);
        display: none;
        flex-direction: column;
        gap: 2px;
      }
      .ov-root.is-dark .quote-mode-menu {
        background: linear-gradient(155deg, rgba(58, 62, 72, 0.86) 0%, rgba(40, 44, 52, 0.82) 100%);
        box-shadow:
          0 22px 48px -10px rgba(0, 0, 0, 0.62),
          inset 0 1px 1px rgba(255, 255, 255, 0.16);
      }
      .quote-mode-menu.is-open {
        display: flex;
      }
      .quote-mode-opt {
        appearance: none;
        border: none;
        background: transparent;
        color: var(--fg);
        text-align: left;
        width: 100%;
        padding: 7px 10px;
        border-radius: 10px;
        cursor: pointer;
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 8px;
        transition: background 0.12s ease;
      }
      .quote-mode-opt:hover {
        background: var(--hover);
      }
      .quote-mode-opt.is-active {
        background: var(--accent-soft);
      }
      .quote-mode-opt-text {
        display: flex;
        flex-direction: column;
        gap: 2px;
        min-width: 0;
      }
      .quote-mode-opt-title {
        font-size: 12px;
        font-weight: 600;
        color: var(--fg);
      }
      .quote-mode-opt.is-active .quote-mode-opt-title {
        color: var(--accent);
      }
      .quote-mode-opt-desc {
        font-size: 10.5px;
        color: var(--muted);
        line-height: 1.35;
      }
      .quote-mode-check {
        font-size: 12px;
        font-weight: 700;
        color: var(--accent);
        flex-shrink: 0;
        margin-top: 1px;
      }
      .send-pill-btn {
        appearance: none;
        border: none;
        background: var(--send-bg);
        color: var(--send-fg);
        font-size: 12px;
        font-weight: 600;
        padding: 5px 12px;
        border-radius: 999px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        transition: opacity 0.14s ease, transform 0.12s ease;
      }
      .send-pill-btn:hover { opacity: 0.9; }
      .send-pill-btn:active { transform: scale(0.97); }
      .toast-line {
        font-size: 11.5px;
        color: var(--accent);
        font-weight: 600;
        padding: 0 4px;
      }
    `;
  }

  const ICON_ATTACH_SVG =
    '<svg width="14.5" height="14.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>';
  const ICON_MIC_SVG =
    '<svg width="15" height="15" viewBox="0 -960 960 960" fill="currentColor"><path d="M409.04-449.04Q380-478.08 380-520V-760q0-41.92 29.04-70.96T480-860t70.96 29.04T580-760v240q0 41.92-29.04 70.96T480-420t-70.96-29.04ZM450-130V-261.85q-99-11.31-164.5-84.92T220-520h60q0 83 58.5 141.5T480-320t141.5-58.5T680-520h60q0 99.61-65.5 173.23T510-261.85V-130H450Zm58.5-361.5Q520-503 520-520V-760q0-17-11.5-28.5T480-800t-28.5 11.5T440-760v240q0 17 11.5 28.5T480-480t28.5-11.5Z"/></svg>';
  const ICON_STOP_REC_SVG =
    '<svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor"><rect x="3" y="3" width="10" height="10" rx="2.4"/></svg>';
  const ICON_ARROW_UP_SVG =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>';
  const ICON_CLEAR_SVG =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>';
  const ICON_UNDO_SVG =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>';
  const ICON_TRASH_SVG =
    '<svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>';
  const ICON_SEND_SVG =
    '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>';

  function showToast(msg, durationMs = 2400) {
    toastMessage = msg;
    if (toastTimer) clearTimeout(toastTimer);
    renderDock();
    toastTimer = setTimeout(() => {
      toastMessage = '';
      renderDock();
    }, durationMs);
  }

  function syncThemeClass() {
    const isDark = typeof detectDarkTheme === 'function' ? Boolean(detectDarkTheme()) : false;
    if (document.documentElement) {
      if (isDark) document.documentElement.setAttribute('data-ag-annot-dark', '1');
      else document.documentElement.removeAttribute('data-ag-annot-dark');
    }
    if (isDark === lastDark) return;
    lastDark = isDark;
    const ovRoot = overlayShadow?.querySelector('.ov-root');
    if (ovRoot) ovRoot.classList.toggle('is-dark', isDark);
    if (editorHost) editorHost.classList.toggle('is-dark', isDark);
    for (const host of blockSlots.values()) {
      const sr = host?.shadowRoot?.querySelector('.slot-root');
      if (sr) sr.classList.toggle('is-dark', isDark);
    }
    for (const entry of enhancedBubbleViews.values()) {
      const sb = entry?.hostEl?.shadowRoot?.querySelector('.sb-root');
      if (sb) sb.classList.toggle('is-dark', isDark);
    }
  }

  function ensureHostInfrastructure() {
    if (!document.head || !document.body) return;
    if (!styleEl || !styleEl.isConnected) {
      document.querySelectorAll(`[${STYLE_ATTR}="1"]`).forEach((n) => n.remove());
      styleEl = document.createElement('style');
      styleEl.setAttribute('data-ag-zh-ui', '1');
      styleEl.setAttribute(STYLE_ATTR, '1');
      styleEl.textContent = buildHostPageStyles();
      document.head.appendChild(styleEl);
    }
    if (!overlayHost || !overlayHost.isConnected) {
      document.querySelectorAll(`[${OVERLAY_ATTR}="1"]`).forEach((n) => n.remove());
      overlayHost = document.createElement('div');
      overlayHost.setAttribute('data-ag-zh-ui', '1');
      overlayHost.setAttribute(OVERLAY_ATTR, '1');
      overlayHost.setAttribute('translate', 'no');
      overlayShadow = overlayHost.attachShadow({ mode: 'open' });
      overlayShadow.innerHTML = `
        <style>${buildOverlayStyles()}</style>
        <div class="ov-root">
          <button type="button" class="hover-btn" data-action="hover-add"></button>
          <button type="button" class="sel-btn" data-action="sel-add"></button>
          <div class="dock-wrap">
            <div class="panel-card"></div>
            <div class="dock-bar"></div>
          </div>
        </div>
      `;

      const hoverBtn = overlayShadow.querySelector('.hover-btn');
      hoverBtn.addEventListener('mouseenter', () => {
        hoveringHoverBtn = true;
        if (hoverLeaveTimer) clearTimeout(hoverLeaveTimer);
      });
      hoverBtn.addEventListener('mouseleave', () => {
        hoveringHoverBtn = false;
        scheduleClearHover();
      });
      hoverBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      hoverBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (hoveredBlockEl && hoveredBlockEl.isConnected) {
          openBlockEditor(hoveredBlockEl);
        }
      });

      const selBtn = overlayShadow.querySelector('.sel-btn');
      selBtn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (pendingSelection) {
          const target = pendingSelection;
          hideSelButton();
          try {
            window.getSelection?.()?.removeAllRanges();
          } catch {}
          openSelectionEditor(target);
        }
      });

      document.body.appendChild(overlayHost);
      lastDark = null;
      syncThemeClass();
    }
    if (!editorHost || !editorHost.isConnected) {
      document.querySelectorAll(`[${EDITOR_ATTR}="1"]`).forEach((n) => n.remove());
      editorHost = document.createElement('div');
      editorHost.className = 'ag-annot-pop';
      editorHost.setAttribute('data-ag-zh-ui', '1');
      editorHost.setAttribute(EDITOR_ATTR, '1');
      editorHost.setAttribute('translate', 'no');
      // 阻止浮窗内点击或按键冒泡至宿主应用，确保点击输入框绝不误关、打字绝不跳到底部主对话框
      for (const evtName of ['mousedown', 'pointerdown', 'click', 'keydown', 'keypress', 'keyup', 'beforeinput', 'input']) {
        editorHost.addEventListener(evtName, (e) => {
          e.stopPropagation();
        });
      }
      document.body.appendChild(editorHost);
      lastDark = null;
      syncThemeClass();
    }
  }

  function clearHoveredBlock() {
    if (hoverLeaveTimer) {
      clearTimeout(hoverLeaveTimer);
      hoverLeaveTimer = null;
    }
    if (hoveredBlockEl) {
      try {
        hoveredBlockEl.removeAttribute('data-ag-annot-hover');
      } catch {}
      hoveredBlockEl = null;
    }
    lastHoverBtnRect = null;
    const hoverBtn = overlayShadow?.querySelector('.hover-btn');
    if (hoverBtn) hoverBtn.classList.remove('is-open');
  }

  function setActiveHoverBlock(blockEl) {
    if (!blockEl || !blockEl.isConnected) return;
    if (hoverLeaveTimer) {
      clearTimeout(hoverLeaveTimer);
      hoverLeaveTimer = null;
    }
    if (hoveredBlockEl && hoveredBlockEl !== blockEl) {
      try {
        hoveredBlockEl.removeAttribute('data-ag-annot-hover');
      } catch {}
    }
    hoveredBlockEl = blockEl;
    hoveredBlockEl.setAttribute('data-ag-annot-hover', '1');
    positionHoverButtonForBlock(hoveredBlockEl);
  }

  function isPointInHoverCorridor(x, y) {
    if (!hoveredBlockEl || !hoveredBlockEl.isConnected || !lastHoverBtnRect) return false;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    const r = hoveredBlockEl.getBoundingClientRect?.();
    if (!r) return false;
    if (
      x >= lastHoverBtnRect.left - 16 &&
      x <= lastHoverBtnRect.right + 16 &&
      y >= lastHoverBtnRect.top - 14 &&
      y <= lastHoverBtnRect.bottom + 14
    ) {
      return true;
    }
    const corridorLeft = Math.min(r.right - 10, lastHoverBtnRect.left - 10);
    const corridorRight = Math.max(r.right, lastHoverBtnRect.right) + 18;
    const corridorTop = Math.min(r.top, lastHoverBtnRect.top) - 12;
    const corridorBottom = Math.max(r.bottom, lastHoverBtnRect.bottom) + 12;
    return x >= corridorLeft && x <= corridorRight && y >= corridorTop && y <= corridorBottom;
  }

  function scheduleClearHover() {
    if (hoverLeaveTimer) clearTimeout(hoverLeaveTimer);
    hoverLeaveTimer = setTimeout(() => {
      hoverLeaveTimer = null;
      if (!hoveringHoverBtn) clearHoveredBlock();
    }, 280);
  }

  function findChatPaneElement() {
    try {
      const footer = findMainComposerFooter();
      const cv =
        footer?.closest?.('[data-testid="conversation-view"]') ||
        document.querySelector?.('[data-testid="conversation-view"]');
      if (cv && cv.isConnected) return cv;
    } catch {}
    return null;
  }

  function getChatPaneRect(paneEl = findChatPaneElement()) {
    try {
      if (paneEl && paneEl.isConnected) {
        const r = paneEl.getBoundingClientRect();
        if (r && r.width > 120 && r.height > 120) {
          return {
            left: Math.max(0, r.left),
            right: Math.min(window.innerWidth, r.right),
            top: Math.max(0, r.top),
            bottom: Math.min(window.innerHeight, r.bottom),
            width: Math.min(window.innerWidth, r.right) - Math.max(0, r.left),
            height: Math.min(window.innerHeight, r.bottom) - Math.max(0, r.top),
          };
        }
      }
    } catch {}
    return {
      left: 0,
      right: window.innerWidth,
      top: 0,
      bottom: window.innerHeight,
      width: window.innerWidth,
      height: window.innerHeight,
    };
  }

  function clearPaneReserve() {
    if (shiftedPaneEl) {
      try {
        shiftedPaneEl.removeAttribute('data-ag-annot-pane-shifted');
        shiftedPaneEl.style?.removeProperty?.('--ag-annot-reserve');
      } catch {}
      shiftedPaneEl = null;
    }
    lastPaneGeoKey = '';
  }

  function applyPaneReserve(paneEl, reservePx) {
    if (!paneEl || !paneEl.isConnected || reservePx <= 0) {
      clearPaneReserve();
      return;
    }
    if (shiftedPaneEl && shiftedPaneEl !== paneEl) {
      clearPaneReserve();
    }
    shiftedPaneEl = paneEl;
    try {
      paneEl.style?.setProperty?.('--ag-annot-reserve', `${Math.round(reservePx)}px`);
      paneEl.setAttribute('data-ag-annot-pane-shifted', '1');
    } catch {}
  }

  function positionHoverButtonForBlock(blockEl) {
    const hoverBtn = overlayShadow?.querySelector('.hover-btn');
    if (!hoverBtn || !blockEl || !blockEl.isConnected) return;
    const rect = blockEl.getBoundingClientRect();
    const paneRect = getChatPaneRect();
    if (rect.width < 20 || rect.height < 8 || rect.bottom < 0 || rect.top > window.innerHeight) {
      hoverBtn.classList.remove('is-open');
      lastHoverBtnRect = null;
      return;
    }
    hoverBtn.textContent = lang === 'zh' ? '＋ 批注' : '+ Note';
    const btnW = lang === 'zh' ? 72 : 68;
    const btnH = 26;
    const rightSpace = paneRect.right - rect.right;
    let left;
    let top;
    if (rightSpace >= btnW + 14) {
      // 常规/宽屏：放在段落右侧空白旁，与段落齐平，右滑即可随时点中，绝不压在下一段上方
      left = Math.round(rect.right + 10);
      if (rect.height <= 96) {
        top = Math.round(rect.top + (rect.height - btnH) / 2);
      } else {
        const visTop = Math.max(paneRect.top + 8, rect.top);
        const visBot = Math.min(paneRect.bottom - 8, rect.bottom);
        top = Math.round(visTop + Math.min(24, Math.max(0, (visBot - visTop - btnH) / 2)));
      }
    } else {
      // 窄分屏：右侧留白不足时贴在段落右上角内侧，依然绝不掉到段落底部挡住下一行
      const maxLeft = Math.max(paneRect.left + 8, paneRect.right - btnW - 8);
      left = Math.max(paneRect.left + 8, Math.round(Math.min(maxLeft, rect.right - btnW - 4)));
      top = Math.round(Math.max(paneRect.top + 8, rect.top) + 2);
    }
    top = Math.max(8, Math.min(window.innerHeight - btnH - 8, top));
    hoverBtn.style.left = `${left}px`;
    hoverBtn.style.top = `${top}px`;
    hoverBtn.classList.add('is-open');
    lastHoverBtnRect = {
      left,
      top,
      right: left + btnW,
      bottom: top + btnH,
    };
  }

  function hideSelButton() {
    pendingSelection = null;
    const selBtn = overlayShadow?.querySelector('.sel-btn');
    if (selBtn) selBtn.classList.remove('is-open');
  }

  function clearEditUndoTimer(noteId) {
    const t = inputUndoDebounceTimers.get(noteId);
    if (t) {
      clearTimeout(t);
      inputUndoDebounceTimers.delete(noteId);
    }
  }

  function cancelBulkUndoWindow() {
    if (bulkUndoHideTimer) {
      clearTimeout(bulkUndoHideTimer);
      bulkUndoHideTimer = null;
    }
    releaseStashedUndoAttachments();
  }

  function updateEditorVoiceUI() {
    if (!editorHost || !editingId) return;
    const isZh = lang === 'zh';
    const active = Boolean(voiceSession && voiceSession.noteId === editingId && !voiceSession.stopping);
    const finalizing = Boolean(voiceSession && voiceSession.noteId === editingId && voiceSession.stopping);
    const voiceBtn = editorHost.querySelector('[data-action="voice-note"]');
    const hintEl = editorHost.querySelector('.ag-annot-pop-hint');
    if (voiceBtn) {
      voiceBtn.classList.toggle('is-recording', active);
      voiceBtn.innerHTML = active ? ICON_STOP_REC_SVG : ICON_MIC_SVG;
      voiceBtn.setAttribute(
        'title',
        active
          ? isZh ? '点击停止语音录音' : 'Stop voice recording'
          : isZh ? '语音输入（复用原生录音）' : 'Voice input (native dictation)'
      );
      voiceBtn.setAttribute(
        'aria-label',
        active
          ? isZh ? '停止语音录音' : 'Stop voice recording'
          : isZh ? '批注语音输入' : 'Voice input for annotation'
      );
    }
    if (hintEl) {
      hintEl.classList.toggle('is-recording', active);
      hintEl.textContent = active
        ? isZh ? '正在录音…' : 'Recording…'
        : finalizing
          ? isZh ? '同步尾字…' : 'Finishing…'
          : isZh ? '自动保存' : 'Auto-saved';
    }
  }

  function isVoiceSessionInOriginContext(sess) {
    if (!sess) return false;
    const curConvId = extractConversationId();
    if (sess.convId && (curConvId !== sess.convId || store?.getConversationId?.() !== sess.convId)) {
      return false;
    }
    if (sess.mode === 'native') {
      if (!sess.mainInput || !sess.mainInput.isConnected) return false;
      if (findComposerEditableInput() !== sess.mainInput) return false;
    }
    return true;
  }

  function isVoiceBaselineValidForContext(baseline, mainInput) {
    if (!baseline) return false;
    const curConvId = extractConversationId();
    if (baseline.convId && (curConvId !== baseline.convId || store?.getConversationId?.() !== baseline.convId)) {
      return false;
    }
    if (baseline.mainInput && mainInput && baseline.mainInput !== mainInput) {
      return false;
    }
    return true;
  }

  function applyVoiceTextToNote(noteId, spokenText, { recordUndo = false, sessionRef = voiceSession } = {}) {
    if (!store || !sessionRef || sessionRef.noteId !== noteId) return false;
    if (sessionRef.convId && (store.getConversationId() !== sessionRef.convId || extractConversationId() !== sessionRef.convId)) {
      return false;
    }
    if (!store.getById(noteId)) return false;
    const nextVal = joinNoteVoiceParts(sessionRef.taPrefix, spokenText, sessionRef.taSuffix);
    if (nextVal === sessionRef.lastAppliedVal) return false;
    sessionRef.lastAppliedVal = nextVal;
    store.updateComment(noteId, nextVal, { recordUndo });
    if (editorHost && editorRenderedId === noteId) {
      const ta = editorHost.querySelector('.ag-annot-pop-ta');
      if (ta && ta.value !== nextVal) {
        ta.value = nextVal;
        try {
          const curH = ta.clientHeight || 96;
          const scrollH = ta.scrollHeight || 96;
          if (scrollH > curH + 2) {
            ta.style.setProperty('height', `${Math.min(200, scrollH)}px`, 'important');
            ensurePopoverInViewport();
          }
          const caret = nextVal.length - sessionRef.taSuffix.length;
          ta.setSelectionRange?.(caret, caret);
          ta.scrollTop = ta.scrollHeight;
        } catch {}
      }
      const clearBtn = editorHost.querySelector('[data-action="clear-note"]');
      const undoBtn = editorHost.querySelector('[data-action="undo-note"]');
      const deleteBtn = editorHost.querySelector('[data-action="delete-note"]');
      const curNote = store.getById(noteId);
      const hasContent =
        nextVal.trim().length > 0 ||
        (Array.isArray(curNote?.attachmentNames) && curNote.attachmentNames.length > 0);
      if (clearBtn) clearBtn.disabled = nextVal.length === 0;
      if (undoBtn) undoBtn.disabled = !store.canUndoComment(noteId);
      if (deleteBtn) deleteBtn.disabled = !hasContent;
    } else {
      // 用户已点「完成」关掉弹窗，晚到的收尾文字同步补进段落下方批注微条
      renderInlineSlots();
    }
    renderDock();
    return true;
  }

  function clearPostVoiceGuard() {
    if (!postVoiceGuard) return;
    if (postVoiceGuard.timer) {
      clearTimeout(postVoiceGuard.timer);
    }
    if (postVoiceGuard.pollTimer) {
      clearInterval(postVoiceGuard.pollTimer);
    }
    if (typeof postVoiceGuard.unsubLexical === 'function') {
      try {
        postVoiceGuard.unsubLexical();
      } catch {}
    }
    postVoiceGuard = null;
  }

  function armPostVoiceGuard(sess) {
    clearPostVoiceGuard();
    if (!mounted || !enabled || !sess || sess.mode !== 'native') return;
    if (!isVoiceSessionInOriginContext(sess)) return;
    const guard = {
      mode: 'native',
      convId: sess.convId || store?.getConversationId?.() || null,
      mainInput: sess.mainInput || null,
      noteId: sess.noteId,
      origMainDraft: sess.origMainDraft,
      origEditorState: sess.origEditorState,
      taPrefix: sess.taPrefix,
      taSuffix: sess.taSuffix,
      lastAppliedVal: sess.lastAppliedVal,
      recordedUndo: sess.recordedUndo,
      lastDictatedText: sess.lastDictatedText || '',
      timer: null,
      pollTimer: null,
      unsubLexical: null,
    };
    const sweepLateText = ({ fromAudioSync = false, deferRestore = false } = {}) => {
      if (postVoiceGuard !== guard || !mounted || !enabled || voiceSession) {
        clearPostVoiceGuard();
        return;
      }
      if (!isVoiceSessionInOriginContext(guard)) {
        clearPostVoiceGuard();
        return;
      }
      const mainInput = guard.mainInput;
      const curMain = readComposerDraftText(mainInput);
      const baseTarget = String(guard.origMainDraft || '').trim();
      if (curMain === baseTarget) return;
      const lateDelta = extractVoiceDelta(guard.origMainDraft, curMain);
      if (lateDelta) {
        guard.lastDictatedText = lateDelta;
        if (lastCleanVoiceBaseline && isVoiceBaselineValidForContext(lastCleanVoiceBaseline, mainInput)) {
          lastCleanVoiceBaseline.lastDictatedText = lateDelta;
          lastCleanVoiceBaseline.restoredAt = Date.now();
        }
        applyVoiceTextToNote(guard.noteId, lateDelta, {
          recordUndo: !guard.recordedUndo,
          sessionRef: guard,
        });
        guard.recordedUndo = true;
      }
      if (deferRestore) {
        scheduleSafeLexicalRestore(mainInput, guard.origMainDraft, guard.origEditorState, {
          refocusPopover: Boolean(fromAudioSync),
        });
      } else {
        restoreMainComposerDraft(mainInput, guard.origMainDraft, guard.origEditorState);
      }
    };

    const initInput = guard.mainInput;
    if (initInput?.__lexicalEditor?.registerUpdateListener) {
      try {
        guard.unsubLexical = initInput.__lexicalEditor.registerUpdateListener((payload) => {
          if (postVoiceGuard !== guard) return;
          const tags = payload?.tags;
          if (tags && typeof tags.has === 'function') {
            if (tags.has('skip-dom-selection')) return;
            if (tags.has('audio-streaming-sync')) {
              // 原生流式语音晚到回写（含 endAudioSession 收尾重算标点/尾字）：在微任务里离散原子恢复底框并把光标还给批注窗
              sweepLateText({ fromAudioSync: true, deferRestore: true });
              return;
            }
          }
          // 绝不因 document.activeElement === mainInput 而自杀（Lexical dHb.select 会把焦点程序化拉进底框）；
          // 只有真实的用户点击/按键/输入事件（onDocPointerDown / onDocKeyDown / onDocMainUserInput）才解除守卫
          sweepLateText({ fromAudioSync: false, deferRestore: true });
        });
      } catch {}
    }
    guard.pollTimer = setInterval(() => sweepLateText({ fromAudioSync: false, deferRestore: false }), 160);
    guard.timer = setTimeout(() => {
      if (postVoiceGuard === guard) {
        sweepLateText({ fromAudioSync: false, deferRestore: false });
        clearPostVoiceGuard();
      }
    }, 8000);
    postVoiceGuard = guard;
  }

  function stopVoiceInput({ immediate = false, restoreFocus = false, keepEditorDetached = false, skipRestoreDraft = false } = {}) {
    const sess = voiceSession;
    if (!sess) return;
    if (sess.pollTimer) {
      clearInterval(sess.pollTimer);
      sess.pollTimer = null;
    }
    if (sess.finalizeTimer) {
      clearTimeout(sess.finalizeTimer);
      sess.finalizeTimer = null;
    }
    if (sess.finalizeInterval) {
      clearInterval(sess.finalizeInterval);
      sess.finalizeInterval = null;
    }

    const syncLatestNativeDelta = () => {
      if (!isVoiceSessionInOriginContext(sess)) return false;
      const mainInput = sess.mainInput;
      const curMain = readComposerDraftText(mainInput);
      const delta = extractVoiceDelta(sess.origMainDraft, curMain);
      if (delta) {
        sess.lastDictatedText = delta;
        const changed = applyVoiceTextToNote(sess.noteId, delta, {
          recordUndo: !sess.recordedUndo,
          sessionRef: sess,
        });
        sess.recordedUndo = true;
        if (changed) {
          sess.lastTextChangeAt = Date.now();
          return true;
        }
      }
      return false;
    };

    const finalizeClose = () => {
      if (sess.finalizeTimer) {
        clearTimeout(sess.finalizeTimer);
        sess.finalizeTimer = null;
      }
      if (sess.finalizeInterval) {
        clearInterval(sess.finalizeInterval);
        sess.finalizeInterval = null;
      }
      if (typeof sess.unsubLexical === 'function') {
        try {
          sess.unsubLexical();
        } catch {}
        sess.unsubLexical = null;
      }
      if (sess.waitStartTimer) {
        clearTimeout(sess.waitStartTimer);
        sess.waitStartTimer = null;
      }
      const inOriginContext = isVoiceSessionInOriginContext(sess);
      if (sess.mode === 'native') {
        if (inOriginContext) {
          syncLatestNativeDelta();
          lastCleanVoiceBaseline = {
            convId: sess.convId || store?.getConversationId?.() || null,
            mainInput: sess.mainInput || null,
            origMainDraft: sess.origMainDraft,
            origEditorState: sess.origEditorState,
            lastDictatedText: sess.lastDictatedText || '',
            restoredAt: Date.now(),
          };
          if (!skipRestoreDraft) {
            restoreMainComposerDraft(sess.mainInput, sess.origMainDraft, sess.origEditorState);
          }
          if (immediate || skipRestoreDraft) {
            clearMainComposerVoiceMask();
          } else {
            scheduleReleaseVoiceMaskAfterRestore(sess.mainInput, sess.origMainDraft);
          }
        } else {
          // 会话或编辑器已切换：绝不读取新会话草稿，也绝不把旧会话草稿覆盖到新编辑器
          clearMainComposerVoiceMask();
        }
      }
      if (voiceSession === sess) {
        voiceSession = null;
      }
      if (
        editingId !== sess.noteId &&
        store &&
        (!sess.convId || store.getConversationId() === sess.convId)
      ) {
        store.finalizeEdit(sess.noteId);
        renderInlineSlots();
      }
      updateEditorVoiceUI();
      renderDock();
      if (sess.mode === 'native' && inOriginContext && !immediate && mounted && enabled) {
        armPostVoiceGuard(sess);
      }
      if (inOriginContext && restoreFocus && !keepEditorDetached && editorHost && editorRenderedId === sess.noteId) {
        const ta = editorHost.querySelector('.ag-annot-pop-ta');
        ta?.focus?.();
      }
    };

    if (sess.mode === 'speech') {
      voiceSession = null;
      try {
        sess.recognition?.stop?.();
      } catch {}
      updateEditorVoiceUI();
      if (restoreFocus && !keepEditorDetached && editorHost && editorRenderedId === sess.noteId) {
        editorHost.querySelector('.ag-annot-pop-ta')?.focus?.();
      }
      return;
    }

    // Native voice bridge stop
    if (immediate) {
      // 立即中止（如直接点发送、删除批注、切换会话、或秒切到下一条开始新录音）：
      // 仅在仍处原会话与原编辑器时同步现有文字；再用原生 cancelRecording 干净中断残留流式尾包
      const inOriginContext = isVoiceSessionInOriginContext(sess);
      if (inOriginContext) {
        syncLatestNativeDelta();
      }
      const boundBtn = sess.nativeBtn?.isConnected ? sess.nativeBtn : inOriginContext ? findNativeVoiceButton() : null;
      const actions = getNativeVoiceActions(boundBtn);
      if (
        actions.cancelRecording &&
        ((actions.audioPhase && actions.audioPhase !== 'idle') || (inOriginContext && sess.nativeStartedByUs))
      ) {
        sess.nativeClickStopSent = true;
        try {
          actions.cancelRecording();
        } catch {}
      } else if (!sess.nativeClickStopSent && boundBtn) {
        sess.nativeClickStopSent = true;
        if (isNativeVoiceRecording(boundBtn) || (inOriginContext && sess.nativeStartedByUs)) {
          try {
            boundBtn.click();
          } catch {}
        }
      }
      finalizeClose();
      return;
    }

    if (!sess.nativeClickStopSent) {
      sess.nativeClickStopSent = true;
      const inOriginContext = isVoiceSessionInOriginContext(sess);
      const nativeBtn = sess.nativeBtn?.isConnected ? sess.nativeBtn : inOriginContext ? findNativeVoiceButton() : null;
      const actions = getNativeVoiceActions(nativeBtn);
      if (nativeBtn && (isNativeVoiceRecording(nativeBtn) || (inOriginContext && sess.nativeStartedByUs))) {
        try {
          nativeBtn.click();
        } catch {}
      } else if (actions.stopRecording && (actions.audioPhase === 'recording' || (inOriginContext && sess.nativeStartedByUs))) {
        try {
          actions.stopRecording();
        } catch {}
      }
    }

    // 等待 Antigravity 原生 audioPhase（从麦克风按钮或常驻 .agy-composer-footer 读取）完整走完 finalizing -> idle，
    // 接住 runAfterStopTail(500ms) + endAudioSession 最终重算标点与尾字后再原子清空底部主框并撤掉视觉遮罩
    sess.stopping = true;
    sess.stopRequestedAt = Date.now();
    sess.idleSinceAt = 0;
    sess.sawFiberPhase = Boolean(getNativeAudioPhase(findNativeVoiceButton()));
    updateEditorVoiceUI();

    const checkFinalized = () => {
      if (voiceSession !== sess) return;
      if (!isVoiceSessionInOriginContext(sess)) {
        stopVoiceInput({ immediate: true, keepEditorDetached: true, skipRestoreDraft: true });
        return;
      }
      syncLatestNativeDelta();
      const now = Date.now();
      const elapsed = now - sess.stopRequestedAt;
      const sinceLastChange = now - (sess.lastTextChangeAt || sess.stopRequestedAt);
      const nativeBtn = findNativeVoiceButton();
      const phase = getNativeAudioPhase(nativeBtn);

      if (phase) {
        sess.sawFiberPhase = true;
        if (phase === 'idle') {
          if (!sess.idleSinceAt) sess.idleSinceAt = now;
          // 回到 idle 后保留 240ms 静默窗接住 React useEffect 最后一帧 audio-streaming-sync，极晚到达的回写交给 8 秒守卫
          if (now - sess.idleSinceAt >= 240 && sinceLastChange >= 220) {
            finalizeClose();
            return;
          }
        } else {
          sess.idleSinceAt = 0;
        }
        if (elapsed >= 8000) {
          finalizeClose();
        }
        return;
      }

      // 若之前曾观测到 Fiber audioPhase、现在短暂读不到（例如切换渲染帧），不要立刻在 320ms 误判结束
      if (sess.sawFiberPhase) {
        if (elapsed >= 8000) finalizeClose();
        return;
      }

      // 完全无 React Fiber audioPhase 时（如测试环境/界面改版）：等 320ms 静默窗，最长 1800ms
      if ((elapsed >= 320 && sinceLastChange >= 260) || elapsed >= 1800) {
        finalizeClose();
      }
    };

    sess.finalizeInterval = setInterval(checkFinalized, 80);
    sess.finalizeTimer = setTimeout(() => {
      if (voiceSession === sess) finalizeClose();
    }, 8200);
  }

  function startVoiceInput(noteId) {
    if (!enabled || !store || !noteId) return false;
    clearPostVoiceGuard();

    // 若前一条语音还在运行或刚进入收尾，先把它的真实干净底框基准继承下来，
    // 彻底杜绝 Lexical setEditorState 异步刷新前或云端迟到回写把上一条的语音文字误当成“原草稿”导致第 2/3 条露字！
    const currentConvId = store.getConversationId();
    let inheritedBaseline = null;
    if (voiceSession) {
      const sameActiveNote = voiceSession.noteId === noteId && !voiceSession.stopping;
      if (sameActiveNote) {
        stopVoiceInput({ restoreFocus: true });
        return true;
      }
      if (voiceSession.mode === 'native' && isVoiceSessionInOriginContext(voiceSession)) {
        inheritedBaseline = {
          convId: voiceSession.convId || currentConvId,
          mainInput: voiceSession.mainInput || null,
          origMainDraft: voiceSession.origMainDraft,
          origEditorState: voiceSession.origEditorState,
        };
      }
      stopVoiceInput({ immediate: true });
    } else if (lastCleanVoiceBaseline) {
      // 用户在结束上一条语音后并未主动点击/输入过底部主框：
      // 仅在同一会话、同一编辑器下复用干净基准
      const mainNow = findComposerEditableInput();
      if (isVoiceBaselineValidForContext(lastCleanVoiceBaseline, mainNow)) {
        const curMainNow = readComposerDraftText(mainNow);
        const ageMs = Date.now() - (lastCleanVoiceBaseline.restoredAt || 0);
        const hasKnownResidue = isVoiceResidueMatch(
          curMainNow,
          lastCleanVoiceBaseline.origMainDraft,
          lastCleanVoiceBaseline.lastDictatedText
        );
        if (ageMs < 30000 || !curMainNow || hasKnownResidue) {
          inheritedBaseline = {
            convId: lastCleanVoiceBaseline.convId || currentConvId,
            mainInput: lastCleanVoiceBaseline.mainInput || mainNow,
            origMainDraft: lastCleanVoiceBaseline.origMainDraft,
            origEditorState: lastCleanVoiceBaseline.origEditorState,
          };
        }
      }
    }

    const note = store.getById(noteId);
    if (!note) return false;
    const ta = editorHost && editorRenderedId === noteId ? editorHost.querySelector('.ag-annot-pop-ta') : null;
    const curVal = ta ? String(ta.value ?? '') : String(note.comment ?? '');
    const selStart =
      ta && typeof ta.selectionStart === 'number' ? Math.max(0, Math.min(curVal.length, ta.selectionStart)) : curVal.length;
    const selEnd =
      ta && typeof ta.selectionEnd === 'number' ? Math.max(selStart, Math.min(curVal.length, ta.selectionEnd)) : selStart;
    const taPrefix = curVal.slice(0, selStart);
    const taSuffix = curVal.slice(selEnd);

    // 优先方案：直接复用 Antigravity 原生底栏流式语音录音（零额外费用、同款识别准确率，同时全程隐藏底部主框文字并在结束时原子恢复）
    const nativeBtn = findNativeVoiceButton();
    const mainInput = findComposerEditableInput();
    if (nativeBtn && !nativeBtn.disabled && mainInput) {
      let origMainDraft = readComposerDraftText(mainInput);
      let origEditorState = null;
      try {
        origEditorState = mainInput.__lexicalEditor?.getEditorState?.() || null;
      } catch {}

      if (inheritedBaseline) {
        origMainDraft = inheritedBaseline.origMainDraft;
        if (inheritedBaseline.origEditorState) {
          origEditorState = inheritedBaseline.origEditorState;
        }
        // 仅在底框当前确实还有未刷完残字时才主动归位，避免空底框多排一次无谓的异步 setEditorState 冲掉后续输入
        if (readComposerDraftText(mainInput) !== String(origMainDraft || '').trim()) {
          restoreMainComposerDraft(mainInput, origMainDraft, origEditorState);
        }
      }

      const initPhase = getNativeAudioPhase(nativeBtn);
      const alreadyRecording = initPhase ? initPhase === 'recording' : isNativeVoiceRecording(nativeBtn);
      const needWaitIdleBeforeStart = Boolean(initPhase && initPhase !== 'idle' && initPhase !== 'recording');
      const sess = {
        mode: 'native',
        convId: currentConvId,
        mainInput,
        nativeBtn,
        noteId,
        origMainDraft,
        origEditorState,
        taPrefix,
        taSuffix,
        lastAppliedVal: curVal,
        lastDictatedText: '',
        recordedUndo: false,
        nativeStartedByUs: !alreadyRecording,
        nativeSeenRecording: alreadyRecording,
        nativeClickStopSent: false,
        stopping: false,
        startedAt: Date.now(),
        lastTextChangeAt: Date.now(),
        stopRequestedAt: 0,
        idleSinceAt: 0,
        pollTimer: null,
        finalizeTimer: null,
        finalizeInterval: null,
        waitStartTimer: null,
        unsubLexical: null,
      };
      voiceSession = sess;
      applyMainComposerVoiceMask(mainInput, origMainDraft);

      const syncFromMainComposer = () => {
        if (voiceSession !== sess) return;
        if (!isVoiceSessionInOriginContext(sess)) {
          stopVoiceInput({ immediate: true, keepEditorDetached: true, skipRestoreDraft: true });
          return;
        }
        // 仍在等待上一条 finalizing 结束前，绝不把上一条残留文字错同步到新批注里
        if (sess.waitStartTimer) return;
        const curMain = readComposerDraftText(sess.mainInput);
        const delta = extractVoiceDelta(sess.origMainDraft, curMain);
        if (delta) {
          sess.lastDictatedText = delta;
          const changed = applyVoiceTextToNote(noteId, delta, {
            recordUndo: !sess.recordedUndo,
            sessionRef: sess,
          });
          sess.recordedUndo = true;
          if (changed) {
            sess.lastTextChangeAt = Date.now();
          }
        }
      };

      if (mainInput.__lexicalEditor?.registerUpdateListener) {
        try {
          sess.unsubLexical = mainInput.__lexicalEditor.registerUpdateListener(() => {
            if (voiceSession === sess) syncFromMainComposer();
          });
        } catch {}
      }

      const triggerNativeStart = () => {
        if (voiceSession !== sess || sess.stopping) return;
        if (!isVoiceSessionInOriginContext(sess)) {
          stopVoiceInput({ immediate: true, keepEditorDetached: true, skipRestoreDraft: true });
          return;
        }
        const btnNow = sess.nativeBtn?.isConnected ? sess.nativeBtn : findNativeVoiceButton();
        sess.nativeBtn = btnNow || sess.nativeBtn;
        restoreMainComposerDraft(sess.mainInput, sess.origMainDraft, sess.origEditorState);
        if (btnNow && !isNativeVoiceRecording(btnNow)) {
          try {
            btnNow.click();
          } catch {
            stopVoiceInput({ immediate: true });
            return;
          }
        }
        sess.startedAt = Date.now();
        if (ta) {
          const refocusNote = () => {
            if (voiceSession === sess && editingId === noteId && editorHost?.contains?.(ta)) {
              try {
                ta.focus();
              } catch {}
            }
          };
          if (typeof requestAnimationFrame === 'function') requestAnimationFrame(refocusNote);
          else setTimeout(refocusNote, 16);
        }
      };

      if (!alreadyRecording) {
        if (needWaitIdleBeforeStart) {
          // 上一条原生录音刚进入 finalizing，等它回到 idle 后再启动新一轮录音（最多等 650ms）
          const waitStartSince = Date.now();
          const waitForIdle = () => {
            sess.waitStartTimer = null;
            if (voiceSession !== sess || sess.stopping) return;
            const curPhase = getNativeAudioPhase(findNativeVoiceButton());
            if (!curPhase || curPhase === 'idle' || Date.now() - waitStartSince >= 650) {
              triggerNativeStart();
              return;
            }
            sess.waitStartTimer = setTimeout(waitForIdle, 60);
          };
          sess.waitStartTimer = setTimeout(waitForIdle, 60);
        } else {
          try {
            nativeBtn.click();
          } catch {
            if (typeof sess.unsubLexical === 'function') {
              try {
                sess.unsubLexical();
              } catch {}
            }
            clearMainComposerVoiceMask();
            voiceSession = null;
            updateEditorVoiceUI();
            return false;
          }
        }
      }
      updateEditorVoiceUI();
      renderDock();

      // 防止原生录音按钮点击时把光标抢回底部主框
      if (ta && !needWaitIdleBeforeStart) {
        const refocusNote = () => {
          if (voiceSession === sess && editingId === noteId && editorHost?.contains?.(ta)) {
            try {
              ta.focus();
            } catch {}
          }
        };
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(refocusNote);
        else setTimeout(refocusNote, 16);
      }

      sess.pollTimer = setInterval(() => {
        if (voiceSession !== sess || !mounted || !enabled) {
          stopVoiceInput({ immediate: true });
          return;
        }
        if (!isVoiceSessionInOriginContext(sess)) {
          stopVoiceInput({ immediate: true, keepEditorDetached: true, skipRestoreDraft: true });
          return;
        }
        if (sess.waitStartTimer) return;
        if (editingId !== noteId) {
          stopVoiceInput({ immediate: false, keepEditorDetached: true });
          return;
        }
        syncFromMainComposer();
        const curBtn = findNativeVoiceButton();
        const phase = getNativeAudioPhase(curBtn);
        const recNow = phase ? phase === 'recording' : isNativeVoiceRecording(curBtn);
        if (recNow) {
          sess.nativeSeenRecording = true;
        } else if (sess.nativeSeenRecording && !sess.stopping && Date.now() - sess.startedAt > 500) {
          // 用户在原生底栏手动停掉了录音，或原生流式录音已自动进入收尾/结束
          sess.nativeClickStopSent = true;
          stopVoiceInput({ restoreFocus: true });
        }
      }, 100);
      return true;
    }

    // 平滑降级：当原生底栏录音按钮不可用时使用内置 Web SpeechRecognition
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (typeof SpeechRec === 'function') {
      try {
        const rec = new SpeechRec();
        rec.lang = lang === 'zh' ? 'zh-CN' : 'en-US';
        rec.continuous = true;
        rec.interimResults = true;
        const sess = {
          mode: 'speech',
          convId: currentConvId,
          noteId,
          taPrefix,
          taSuffix,
          lastAppliedVal: curVal,
          recordedUndo: false,
          recognition: rec,
          finalText: '',
        };
        voiceSession = sess;
        rec.onresult = (ev) => {
          if (voiceSession !== sess) return;
          let finalPart = '';
          let interimPart = '';
          const results = ev?.results || [];
          for (let i = 0; i < results.length; i += 1) {
            const piece = String(results[i]?.[0]?.transcript || '');
            if (results[i]?.isFinal) finalPart += piece;
            else interimPart += piece;
          }
          sess.finalText = finalPart;
          const combined = `${finalPart}${interimPart}`.trim();
          if (combined) {
            applyVoiceTextToNote(noteId, combined, { recordUndo: !sess.recordedUndo });
            sess.recordedUndo = true;
          }
        };
        rec.onerror = () => {
          if (voiceSession === sess) {
            voiceSession = null;
            updateEditorVoiceUI();
          }
        };
        rec.onend = () => {
          if (voiceSession === sess) {
            voiceSession = null;
            updateEditorVoiceUI();
          }
        };
        rec.start();
        updateEditorVoiceUI();
        return true;
      } catch {}
    }

    showToast(lang === 'zh' ? '当前窗口暂不支持语音录音' : 'Voice input unavailable in this window');
    return false;
  }

  function finishCurrentEditing({ keepPaneReserve = false, immediateStopVoice = false } = {}) {
    pendingBlockClickDown = null;
    if (voiceSession && (!voiceSession.stopping || immediateStopVoice)) {
      stopVoiceInput({ immediate: Boolean(immediateStopVoice), keepEditorDetached: true });
    }
    if (!editingId || !store) return;
    const prevId = editingId;
    const waitingTailForThisNote = Boolean(
      voiceSession && voiceSession.noteId === prevId && voiceSession.stopping
    );
    editingId = null;
    editorRenderedId = null;
    editorAnchorBlockKey = null;
    clearEditUndoTimer(prevId);
    if (!waitingTailForThisNote) {
      store.finalizeEdit(prevId);
    }
    if (editorHost) {
      editorHost.classList.remove('is-open');
      editorHost.innerHTML = '';
    }
    if (!keepPaneReserve) {
      clearPaneReserve();
    }
    clearActiveBlockHighlight();
    positionDockAboveComposer();
  }

  function clearActiveBlockHighlight() {
    if (typeof document === 'undefined' || !document.querySelectorAll) return;
    document.querySelectorAll('[data-ag-annot-active="1"]').forEach((el) => {
      el.removeAttribute('data-ag-annot-active');
    });
  }

  function positionEditorPopover() {
    if (!editorHost || !editingId || !editorAnchorBlockKey) return;
    const blockEl = blockKeyToEl.get(editorAnchorBlockKey);
    if (!blockEl || !blockEl.isConnected) return;

    const paneEl = findChatPaneElement();
    const paneRect = getChatPaneRect(paneEl);
    lastPaneGeoKey = `${Math.round(paneRect.left)}:${Math.round(paneRect.right)}:${Math.round(paneRect.width)}:${Math.round(paneRect.height)}`;

    let panelW = 348;
    let reservePx = 364;
    if (paneRect.width >= 960) {
      panelW = 348;
      reservePx = 364;
    } else if (paneRect.width >= 660) {
      panelW = 304;
      reservePx = 318;
    } else if (paneRect.width >= 520) {
      panelW = 264;
      reservePx = 276;
    } else {
      panelW = Math.max(240, Math.min(320, paneRect.width - 16));
      reservePx = 0;
    }

    // 为当前对话区右侧留出专属批注栏空间，做到正文完全不被遮挡，同时严守对话区右边界绝不被右侧浏览器面板遮住
    applyPaneReserve(paneEl, reservePx);

    const rect = blockEl.getBoundingClientRect();
    const popH = editorHost.getBoundingClientRect?.().height || 290;
    const left = Math.max(paneRect.left + 8, Math.round(paneRect.right - panelW - 10));
    const minTop = Math.max(56, Math.round(paneRect.top + 10));
    const maxTop = Math.max(minTop, Math.round(paneRect.bottom - popH - 18));
    const top = Math.max(minTop, Math.min(maxTop, Math.round(rect.top - 10)));

    editorHost.style.width = `${Math.round(panelW)}px`;
    editorHost.style.left = `${left}px`;
    editorHost.style.right = 'auto';
    editorHost.style.top = `${top}px`;
    positionDockAboveComposer();
  }

  function renderAttachmentListHtml(noteId, isZh) {
    const list = noteAttachments.get(noteId) || [];
    const curNote = store?.getById?.(noteId);
    const missingNames = curNote ? getMissingAttachmentNamesForNote(curNote) : [];
    if (list.length === 0 && missingNames.length === 0) return '';
    const liveHtml = list
      .map((item) => {
        if (item.isImage && item.previewUrl) {
          return `
            <div class="ag-annot-att-thumb" title="${escapeHtml(item.name)}">
              <img src="${escapeHtml(item.previewUrl)}" alt="${escapeHtml(item.name)}" />
              <button type="button" class="ag-annot-att-thumb-del" data-action="remove-att" data-att-id="${escapeHtml(item.attId)}" title="${isZh ? '移除图片' : 'Remove image'}">✕</button>
            </div>
          `;
        }
        return `
          <div class="ag-annot-att-chip" title="${escapeHtml(item.name)}">
            <span class="ag-annot-att-name">📎 ${escapeHtml(item.name)}</span>
            <button type="button" class="ag-annot-att-del" data-action="remove-att" data-att-id="${escapeHtml(item.attId)}" title="${isZh ? '移除文件' : 'Remove file'}">✕</button>
          </div>
        `;
      })
      .join('');
    const missingHtml = missingNames
      .map(
        (name) => `
          <div class="ag-annot-att-chip is-missing" title="${escapeHtml(isZh ? `${name}（文件已失效，请重新添加或移除）` : `${name} (missing, re-attach or remove)`)}">
            <span class="ag-annot-att-name">⚠️ ${escapeHtml(name)}${isZh ? '（需重传）' : ' (re-attach)'}</span>
            <button type="button" class="ag-annot-att-del" data-action="remove-missing-att" data-att-name="${escapeHtml(name)}" title="${isZh ? '移除失效附件' : 'Remove missing attachment'}">✕</button>
          </div>
        `
      )
      .join('');
    return `${liveHtml}${missingHtml}`;
  }

  function ensurePopoverInViewport() {
    if (!editorHost || !editingId) return;
    const popRect = editorHost.getBoundingClientRect?.();
    if (!popRect || !popRect.height) return;
    if (popRect.bottom > window.innerHeight - 96) {
      const nextTop = Math.max(60, window.innerHeight - popRect.height - 96);
      editorHost.style.top = `${Math.round(nextTop)}px`;
    }
  }

  function refreshEditorAttachmentsUI(noteId) {
    if (!editorHost || editorRenderedId !== noteId) return;
    const isZh = lang === 'zh';
    const attContainer = editorHost.querySelector('.ag-annot-att-list');
    if (!attContainer) return;
    attContainer.innerHTML = renderAttachmentListHtml(noteId, isZh);
    const syncAfterRemove = () => {
      refreshEditorAttachmentsUI(noteId);
      const deleteBtn = editorHost.querySelector('[data-action="delete-note"]');
      const curNote = store?.getById?.(noteId);
      const hasContent =
        Boolean(curNote?.comment?.trim()) ||
        (Array.isArray(curNote?.attachmentNames) && curNote.attachmentNames.length > 0);
      if (deleteBtn) deleteBtn.disabled = !hasContent;
      renderDock();
    };
    attContainer.querySelectorAll('[data-action="remove-att"]').forEach((btn) => {
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (removeAttachmentFromNote(noteId, btn.getAttribute('data-att-id'))) {
          syncAfterRemove();
        }
      });
    });
    attContainer.querySelectorAll('[data-action="remove-missing-att"]').forEach((btn) => {
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (removeMissingAttachmentName(noteId, btn.getAttribute('data-att-name'))) {
          syncAfterRemove();
        }
      });
    });
    ensurePopoverInViewport();
  }

  function getEffectiveNoteMode(note) {
    if (note?.quoteMode === 'none' || note?.quoteMode === 'anchor' || note?.quoteMode === 'full') {
      return note.quoteMode;
    }
    return quoteMode;
  }

  function renderNoteModeSelectHtml(note, className, isZh) {
    const eff = getEffectiveNoteMode(note);
    const quotedCls = eff !== 'none' ? ' is-quoted' : '';
    return `
      <select class="${className}${quotedCls}" data-ag-zh-ui="1" data-action="note-quote-mode" data-note-id="${escapeHtml(note.id)}" title="${isZh ? '单独设置这条批注的发送方式（默认精简定位）' : 'Per-note send format (Short anchor by default)'}">
        <option value="anchor"${eff === 'anchor' ? ' selected' : ''}>${isZh ? '精简定位' : 'Short anchor'}</option>
        <option value="none"${eff === 'none' ? ' selected' : ''}>${isZh ? '仅发批注' : 'Note only'}</option>
        <option value="full"${eff === 'full' ? ' selected' : ''}>${isZh ? '完整原文' : 'Full quote'}</option>
      </select>
    `;
  }

  function renderEditorPopover(focusTextarea = false) {
    if (!editorHost || !store) return;
    if (!enabled || !editingId) {
      editorHost.classList.remove('is-open');
      editorHost.classList.remove('is-dragover');
      editorRenderedId = null;
      clearActiveBlockHighlight();
      return;
    }

    const note = store.getById(editingId);
    if (!note) {
      finishCurrentEditing();
      return;
    }

    editorAnchorBlockKey = note.blockKey;
    clearActiveBlockHighlight();
    const blockEl = blockKeyToEl.get(note.blockKey);
    if (blockEl && blockEl.isConnected) {
      blockEl.setAttribute('data-ag-annot-active', '1');
    }

    const isDark = typeof detectDarkTheme === 'function' ? Boolean(detectDarkTheme()) : false;
    editorHost.classList.toggle('is-dark', isDark);
    editorHost.classList.add('is-open');

    if (editorRenderedId === note.id && editorHost.querySelector?.('.ag-annot-pop-ta')) {
      const undoBtn = editorHost.querySelector('[data-action="undo-note"]');
      if (undoBtn) undoBtn.disabled = !store.canUndoComment(note.id);
      const clearBtn = editorHost.querySelector('[data-action="clear-note"]');
      if (clearBtn) clearBtn.disabled = !note.comment.length;
      const deleteBtn = editorHost.querySelector('[data-action="delete-note"]');
      const hasContent =
        note.comment.trim().length > 0 || (Array.isArray(note.attachmentNames) && note.attachmentNames.length > 0);
      if (deleteBtn) deleteBtn.disabled = !hasContent;
      if (focusTextarea) {
        const ta = editorHost.querySelector('.ag-annot-pop-ta');
        ta?.focus();
      }
      return;
    }

    editorRenderedId = note.id;
    const isZh = lang === 'zh';
    const titleText = note.isSelection
      ? isZh ? '批注所选文字' : 'Annotate selection'
      : isZh ? '批注当前段落' : 'Annotate paragraph';
    const canUndo = store.canUndoComment(note.id);
    const hasText = note.comment.length > 0;
    const hasContent =
      note.comment.trim().length > 0 || (Array.isArray(note.attachmentNames) && note.attachmentNames.length > 0);

    editorHost.innerHTML = `
      <div class="ag-annot-pop-head">
        <span class="ag-annot-pop-title">${escapeHtml(titleText)}</span>
        <button type="button" class="ag-annot-pop-close" data-action="close-editor" title="${isZh ? '关闭批注框' : 'Close'}">✕</button>
      </div>
      <div class="ag-annot-pop-quote">${escapeHtml(note.quote)}</div>
      <textarea class="ag-annot-pop-ta" data-ag-zh-ui="1" data-note-id="${escapeHtml(note.id)}" placeholder="${isZh ? '输入你的意见（支持打字、语音、粘贴或拖入图片/文件）...' : 'Type, dictate, paste or drop images/files...'}"></textarea>
      <div class="ag-annot-att-list"></div>
      <input type="file" multiple class="ag-annot-file-input" data-ag-zh-ui="1" style="display:none !important;" />
      <div class="ag-annot-pop-foot">
        <div class="ag-annot-pop-foot-left">
          <button type="button" class="ag-annot-icon-btn" data-action="pick-files" title="${isZh ? '上传图片或文件（也支持直接粘贴/拖拽）' : 'Attach images or files'}">${ICON_ATTACH_SVG}</button>
          <button type="button" class="ag-annot-icon-btn" data-action="voice-note" title="${isZh ? '语音输入（复用原生录音）' : 'Voice input (native dictation)'}" aria-label="${isZh ? '批注语音输入' : 'Voice input for annotation'}">${ICON_MIC_SVG}</button>
          ${renderNoteModeSelectHtml(note, 'ag-note-mode-select', isZh)}
          <span class="ag-annot-pop-hint">${isZh ? '自动保存' : 'Auto-saved'}</span>
        </div>
        <div class="ag-annot-pop-actions">
          <button type="button" class="ag-annot-icon-btn" data-action="clear-note" title="${isZh ? '清空批注框' : 'Clear note'}" ${hasText ? '' : 'disabled'}>${ICON_CLEAR_SVG}</button>
          <button type="button" class="ag-annot-icon-btn" data-action="undo-note" title="${isZh ? '撤销刚才清空或修改' : 'Undo last change'}" ${canUndo ? '' : 'disabled'}>${ICON_UNDO_SVG}</button>
          <button type="button" class="ag-annot-icon-btn is-danger" data-action="delete-note" title="${isZh ? '删除这条批注' : 'Delete note'}" ${hasContent ? '' : 'disabled'}>${ICON_TRASH_SVG}</button>
          <button type="button" class="ag-annot-done-btn" data-action="close-editor">${isZh ? '完成' : 'Done'}</button>
        </div>
      </div>
    `;

    const initTa = editorHost.querySelector('.ag-annot-pop-ta');
    if (initTa) initTa.value = note.comment;
    bindEditorPopoverEvents(note.id);
    refreshEditorAttachmentsUI(note.id);
    positionEditorPopover();

    const ta = editorHost.querySelector('.ag-annot-pop-ta');
    if (ta) {
      const focusNow = () => {
        if (editingId !== note.id) return;
        ta.focus();
        try {
          ta.setSelectionRange(ta.value.length, ta.value.length);
        } catch {}
      };
      // 先同步聚焦保证零帧延迟，再在下一帧兜底防 click 默认行为夺焦
      focusNow();
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(focusNow);
      else setTimeout(focusNow, 10);
    }
  }

  function bindEditorPopoverEvents(noteId) {
    if (!editorHost) return;
    const ta = editorHost.querySelector('.ag-annot-pop-ta');
    const clearBtn = editorHost.querySelector('[data-action="clear-note"]');
    const undoBtn = editorHost.querySelector('[data-action="undo-note"]');
    const deleteBtn = editorHost.querySelector('[data-action="delete-note"]');
    const pickBtn = editorHost.querySelector('[data-action="pick-files"]');
    const voiceBtn = editorHost.querySelector('[data-action="voice-note"]');
    const fileInput = editorHost.querySelector('.ag-annot-file-input');
    const modeSelect = editorHost.querySelector('[data-action="note-quote-mode"]');

    if (voiceBtn) {
      voiceBtn.addEventListener('mousedown', (e) => e.preventDefault());
      voiceBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (voiceSession && voiceSession.noteId === noteId && !voiceSession.stopping) {
          stopVoiceInput({ restoreFocus: true });
        } else {
          startVoiceInput(noteId);
        }
      });
      updateEditorVoiceUI();
    }

    if (modeSelect) {
      modeSelect.addEventListener('change', (e) => {
        e.stopPropagation();
        const nextMode = modeSelect.value;
        store.setNoteQuoteMode?.(noteId, nextMode);
        modeSelect.classList.toggle('is-quoted', nextMode !== 'none');
        lastInjectedPayload = '';
        lastInjectedExtraText = '';
        lastInjectedConvId = null;
        lastInjectedSnapshot = null;
        renderDock();
      });
    }

    const handleAddedFiles = (files) => {
      if (!files || files.length === 0) return;
      const added = addFilesToNote(noteId, files);
      if (added > 0) {
        if (deleteBtn) deleteBtn.disabled = false;
        refreshEditorAttachmentsUI(noteId);
        renderDock();
      }
    };

    // 支持直接拖拽图片/常规文件到批注弹窗上传
    editorHost.ondragover = (e) => {
      e.preventDefault();
      e.stopPropagation();
      editorHost.classList.add('is-dragover');
    };
    editorHost.ondragleave = (e) => {
      e.stopPropagation();
      if (!editorHost.contains?.(e.relatedTarget)) {
        editorHost.classList.remove('is-dragover');
      }
    };
    editorHost.ondrop = (e) => {
      e.preventDefault();
      e.stopPropagation();
      editorHost.classList.remove('is-dragover');
      const files = e.dataTransfer?.files;
      if (files && files.length > 0) handleAddedFiles(files);
    };

    if (pickBtn && fileInput) {
      pickBtn.addEventListener('mousedown', (e) => e.preventDefault());
      pickBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        fileInput.value = '';
        fileInput.click();
      });
      fileInput.addEventListener('change', (e) => {
        e.stopPropagation();
        if (fileInput.files && fileInput.files.length > 0) {
          handleAddedFiles(fileInput.files);
        }
        ta?.focus();
      });
    }

    editorHost.querySelectorAll('[data-action="close-editor"]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        finishCurrentEditing();
        renderAll();
      });
    });

    if (deleteBtn) {
      deleteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        clearPostVoiceGuard();
        if (voiceSession && voiceSession.noteId === noteId) {
          stopVoiceInput({ immediate: true, keepEditorDetached: true });
        }
        clearEditUndoTimer(noteId);
        editingId = null;
        editorRenderedId = null;
        editorAnchorBlockKey = null;
        clearPaneReserve();
        const res = store.removeAnnotation(noteId);
        if (res.canUndoBulk) {
          stashAttachmentsForBulkUndo([noteId]);
          scheduleBulkUndoWindow();
        } else {
          releaseNoteAttachments(noteId);
        }
        renderAll();
      });
    }

    if (ta) {
      let undoCheckpointArmed = true;

      // 锁定输入框初始高度，仅在内容真正超出 3 行时平滑增高，且绝不重新定位弹窗，彻底消除打字瞬间跳动
      const adjustHeightGently = () => {
        try {
          if (!ta.value) {
            ta.style.removeProperty('height');
            return;
          }
          const curH = ta.clientHeight || 92;
          const scrollH = ta.scrollHeight || 92;
          if (scrollH > curH + 2) {
            const nextH = Math.min(200, scrollH);
            ta.style.setProperty('height', `${nextH}px`, 'important');
            ensurePopoverInViewport();
          }
        } catch {}
      };
      adjustHeightGently();

      // 支持直接在批注输入框 Cmd+V 粘贴截图/图片/文件
      ta.addEventListener('paste', (e) => {
        e.stopPropagation();
        const cd = e.clipboardData;
        if (!cd) return;
        const files = [];
        if (cd.files && cd.files.length > 0) {
          files.push(...Array.from(cd.files));
        } else if (cd.items) {
          for (const item of Array.from(cd.items)) {
            if (item.kind === 'file') {
              const f = item.getAsFile?.();
              if (f) files.push(f);
            }
          }
        }
        if (files.length > 0) {
          e.preventDefault();
          handleAddedFiles(files);
        }
      });

      ta.addEventListener('input', (e) => {
        e.stopPropagation();
        adjustHeightGently();
        const nextVal = ta.value;
        const shouldRecord = undoCheckpointArmed;
        store.updateComment(noteId, nextVal, { recordUndo: shouldRecord });
        undoCheckpointArmed = false;

        clearEditUndoTimer(noteId);
        inputUndoDebounceTimers.set(
          noteId,
          setTimeout(() => {
            undoCheckpointArmed = true;
          }, 900)
        );

        const curNote = store.getById(noteId);
        const hasContent =
          nextVal.trim().length > 0 ||
          (Array.isArray(curNote?.attachmentNames) && curNote.attachmentNames.length > 0);
        if (clearBtn) clearBtn.disabled = nextVal.length === 0;
        if (undoBtn) undoBtn.disabled = !store.canUndoComment(noteId);
        if (deleteBtn) deleteBtn.disabled = !hasContent;
        renderDock();
      });

      ta.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          finishCurrentEditing();
          renderAll();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          finishCurrentEditing();
          renderAll();
        }
      });

      if (clearBtn) {
        clearBtn.addEventListener('mousedown', (e) => e.preventDefault());
        clearBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          clearEditUndoTimer(noteId);
          const res = store.clearComment(noteId);
          if (res.cleared) {
            ta.value = '';
            undoCheckpointArmed = true;
            adjustHeightGently();
            clearBtn.disabled = true;
            if (undoBtn) undoBtn.disabled = !store.canUndoComment(noteId);
            const curNote = store.getById(noteId);
            const hasFiles = Array.isArray(curNote?.attachmentNames) && curNote.attachmentNames.length > 0;
            if (deleteBtn) deleteBtn.disabled = !hasFiles;
            ta.focus();
            renderDock();
          }
        });
      }

      if (undoBtn) {
        undoBtn.addEventListener('mousedown', (e) => e.preventDefault());
        undoBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          clearEditUndoTimer(noteId);
          const res = store.undoComment(noteId);
          if (res.restored) {
            ta.value = res.comment;
            undoCheckpointArmed = true;
            adjustHeightGently();
            if (clearBtn) clearBtn.disabled = ta.value.length === 0;
            undoBtn.disabled = !store.canUndoComment(noteId);
            const curNote = store.getById(noteId);
            const hasContent =
              ta.value.trim().length > 0 ||
              (Array.isArray(curNote?.attachmentNames) && curNote.attachmentNames.length > 0);
            if (deleteBtn) deleteBtn.disabled = !hasContent;
            ta.focus();
            try {
              ta.setSelectionRange(ta.value.length, ta.value.length);
            } catch {}
            renderDock();
          }
        });
      }
    }
  }

  function openBlockEditor(blockEl) {
    if (!enabled || !store || !blockEl) return;
    syncConversation();
    scanResponseBlocks();
    const meta = elToBlockMeta.get(blockEl);
    if (!meta) return;

    if (editingId) {
      const existingSame = store.findByBlockKey(meta.blockKey, { isSelection: false });
      if (existingSame && existingSame.id === editingId) {
        renderEditorPopover(true);
        return;
      }
      finishCurrentEditing({ keepPaneReserve: true });
    }

    let note = store.findByBlockKey(meta.blockKey, { isSelection: false });
    if (!note) {
      note = store.createDraft({
        blockKey: meta.blockKey,
        orderTuple: [meta.respIdx, meta.blockIdx, 0],
        quote: meta.text,
        isSelection: false,
        comment: '',
      });
    }
    if (!note) return;
    cancelBulkUndoWindow();
    pendingBlockClickDown = null;
    editingId = note.id;
    clearHoveredBlock();
    renderInlineSlots();
    renderEditorPopover(true);
    renderDock();
  }

  function openSelectionEditor(target) {
    if (!enabled || !store || !target || !target.quote) return;
    syncConversation();
    if (editingId) finishCurrentEditing({ keepPaneReserve: true });
    const note = store.createDraft({
      blockKey: target.blockKey,
      orderTuple: [target.respIdx, target.blockIdx, target.selectionOffset || 0],
      quote: target.quote,
      isSelection: true,
      comment: '',
    });
    if (!note) return;
    cancelBulkUndoWindow();
    pendingBlockClickDown = null;
    editingId = note.id;
    clearHoveredBlock();
    renderInlineSlots();
    renderEditorPopover(true);
    renderDock();
  }

  function openExistingNoteEditor(noteId) {
    if (!store) return;
    const note = store.getById(noteId);
    if (!note) return;
    if (editingId && editingId !== noteId) finishCurrentEditing({ keepPaneReserve: true });
    cancelBulkUndoWindow();
    pendingBlockClickDown = null;
    editingId = note.id;
    renderInlineSlots();
    renderEditorPopover(true);
    renderDock();
  }

  function attachSlotAfterBlock(blockEl, slotHost) {
    if (!blockEl || !blockEl.isConnected) return false;
    const tag = blockEl.tagName;
    if (tag === 'LI') {
      if (slotHost.parentElement !== blockEl) blockEl.appendChild(slotHost);
      return true;
    }
    if (tag === 'TR') {
      const table = blockEl.closest?.('table') || blockEl.parentElement;
      if (table && table.parentElement) {
        let tail = table;
        let cur = table.nextSibling;
        while (cur && cur.nodeType === 1 && cur.getAttribute?.(SLOT_ATTR) === '1') {
          if (cur === slotHost) return true;
          tail = cur;
          cur = cur.nextSibling;
        }
        tail.after(slotHost);
        return true;
      }
    }
    if (blockEl.parentElement) {
      if (blockEl.nextSibling !== slotHost) blockEl.after(slotHost);
      return true;
    }
    return false;
  }

  function renderInlineSlots() {
    if (!store) return;
    scanResponseBlocks();

    const readySorted = enabled ? store.getReadyAnnotations() : [];
    const sentSorted = enabled ? (store.getSentAnnotations?.() || []) : [];
    const orderMap = new Map(readySorted.map((n, i) => [n.id, i + 1]));

    // 段落标记：包含待发送批注、已发送历史留痕以及正在编辑中的段落
    const markedKeys = new Set([
      ...readySorted.map((n) => n.blockKey),
      ...sentSorted.map((n) => n.blockKey),
    ]);
    if (enabled && editingId) {
      const curNote = store.getById(editingId);
      if (curNote) markedKeys.add(curNote.blockKey);
    }

    // 正文下方渲染历史已发送批注 + 本轮已收起的待发送批注；当前正在浮窗里编辑的这条暂不插入行内微条，彻底消除打字瞬间页面跳动
    const grouped = new Map();
    const visibleNotes = [...sentSorted, ...readySorted];
    for (const note of visibleNotes) {
      if (note.id === editingId) continue;
      if (!grouped.has(note.blockKey)) grouped.set(note.blockKey, []);
      grouped.get(note.blockKey).push(note);
    }

    if (typeof document !== 'undefined' && document.querySelectorAll) {
      document.querySelectorAll('[data-ag-annot-marked="1"]').forEach((el) => {
        const meta = elToBlockMeta.get(el);
        if (!meta || !markedKeys.has(meta.blockKey)) {
          el.removeAttribute('data-ag-annot-marked');
        }
      });
    }

    for (const key of markedKeys) {
      const el = blockKeyToEl.get(key);
      if (el && el.isConnected) {
        el.setAttribute('data-ag-annot-marked', '1');
      }
    }

    for (const [k, host] of Array.from(blockSlots.entries())) {
      if (!grouped.has(k) || !blockKeyToEl.has(k)) {
        try {
          host.remove();
        } catch {}
        blockSlots.delete(k);
        blockSlotRenderKeys.delete(k);
      }
    }

    if (!enabled) return;

    const isDark = typeof detectDarkTheme === 'function' ? Boolean(detectDarkTheme()) : false;
    const isZh = lang === 'zh';

    for (const [blockKey, notes] of grouped.entries()) {
      const blockEl = blockKeyToEl.get(blockKey);
      if (!blockEl || !blockEl.isConnected) continue;

      let host = blockSlots.get(blockKey);
      if (!host || !host.isConnected) {
        host = document.createElement('div');
        host.setAttribute('data-ag-zh-ui', '1');
        host.setAttribute(SLOT_ATTR, '1');
        host.setAttribute('translate', 'no');
        const sr = host.attachShadow({ mode: 'open' });
        sr.innerHTML = `<style>${buildSlotStyles()}</style><div class="slot-root"></div>`;
        blockSlots.set(blockKey, host);
        blockSlotRenderKeys.delete(blockKey);
      }
      attachSlotAfterBlock(blockEl, host);

      const sr = host.shadowRoot;
      const root = sr?.querySelector('.slot-root');
      if (!root) continue;
      root.classList.toggle('is-dark', isDark);

      const slotRenderKey = JSON.stringify([
        lang,
        quoteMode,
        notes.map((n) => [
          n.id,
          n.status || 'draft',
          n.status === 'sent' ? 0 : (orderMap.get(n.id) || 1),
          n.isSelection ? n.quote : '',
          n.comment,
          n.quoteMode || null,
          n.attachmentNames || [],
        ]),
      ]);
      if (blockSlotRenderKeys.get(blockKey) === slotRenderKey) {
        continue;
      }
      blockSlotRenderKeys.set(blockKey, slotRenderKey);

      root.innerHTML = notes
        .map((note) => {
          const isSent = note.status === 'sent';
          const ord = orderMap.get(note.id) || 1;
          const selPreview = note.isSelection
            ? `<span class="note-sel-preview">「${escapeHtml(note.quote.length > 24 ? `${note.quote.slice(0, 24)}…` : note.quote)}」</span>`
            : '';
          const attCount = Array.isArray(note.attachmentNames) ? note.attachmentNames.length : 0;
          const attBadge =
            attCount > 0
              ? `<span class="note-sel-preview">📎 ${attCount}${isZh ? '个附件' : ' file(s)'}</span>`
              : '';
          const commentText = note.comment.trim() || (isZh ? '（附带图片/文件）' : '(Attached files)');
          const badgeHtml = isSent
            ? `<span class="note-sent-badge">✓ ${isZh ? '已发' : 'Sent'}</span>`
            : `<span class="note-badge">${ord}</span>`;
          const actionsHtml = isSent
            ? `<button type="button" class="icon-btn" data-action="delete-note" data-note-id="${escapeHtml(note.id)}" title="${isZh ? '删除这条历史批注' : 'Remove sent note'}">${ICON_TRASH_SVG}</button>`
            : `${renderNoteModeSelectHtml(note, 'note-mode-select', isZh)}<button type="button" class="icon-btn" data-action="delete-note" data-note-id="${escapeHtml(note.id)}" title="${isZh ? '删除批注' : 'Delete note'}">${ICON_TRASH_SVG}</button>`;
          return `
            <div class="note-strip${isSent ? ' is-sent' : ''}"${isSent ? ' data-sent="1"' : ' data-action="open-note"'} data-note-id="${escapeHtml(note.id)}">
              <div class="note-strip-body">
                ${badgeHtml}
                <div class="note-text-wrap">${selPreview}${attBadge}<span>${escapeHtml(commentText)}</span></div>
              </div>
              <div class="note-strip-actions">
                ${actionsHtml}
              </div>
            </div>
          `;
        })
        .join('');

      bindSlotEvents(root);
    }
  }

  function bindSlotEvents(root) {
    root.querySelectorAll('[data-action="open-note"]').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (
          e.target.closest?.('[data-action="delete-note"]') ||
          e.target.closest?.('[data-action="note-quote-mode"]')
        ) {
          return;
        }
        e.stopPropagation();
        openExistingNoteEditor(el.getAttribute('data-note-id'));
      });
    });

    root.querySelectorAll('[data-action="note-quote-mode"]').forEach((sel) => {
      sel.addEventListener('click', (e) => e.stopPropagation());
      sel.addEventListener('mousedown', (e) => e.stopPropagation());
      sel.addEventListener('change', (e) => {
        e.stopPropagation();
        const noteId = sel.getAttribute('data-note-id');
        const nextMode = sel.value;
        store.setNoteQuoteMode?.(noteId, nextMode);
        sel.classList.toggle('is-quoted', nextMode !== 'none');
        lastInjectedPayload = '';
        lastInjectedExtraText = '';
        lastInjectedConvId = null;
        lastInjectedSnapshot = null;
        renderDock();
      });
    });

    root.querySelectorAll('[data-action="delete-note"]').forEach((btn) => {
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const noteId = btn.getAttribute('data-note-id');
        if (editingId === noteId) {
          finishCurrentEditing();
        }
        const res = store.removeAnnotation(noteId);
        if (res.canUndoBulk) {
          stashAttachmentsForBulkUndo([noteId]);
          scheduleBulkUndoWindow();
        } else {
          releaseNoteAttachments(noteId);
        }
        renderAll();
      });
    });
  }

  function scheduleBulkUndoWindow() {
    if (bulkUndoHideTimer) clearTimeout(bulkUndoHideTimer);
    bulkUndoHideTimer = setTimeout(() => {
      bulkUndoHideTimer = null;
      releaseStashedUndoAttachments();
      renderDock();
    }, 6000);
  }

  function positionDockAboveComposer() {
    const dockWrap = overlayShadow?.querySelector('.dock-wrap');
    if (!dockWrap || !dockWrap.classList.contains('is-open')) return;
    const composer = findMainComposerContainer();
    if (!composer || !composer.isConnected) {
      dockWrap.classList.remove('is-open');
      return;
    }
    const paneRect = getChatPaneRect();
    const rect = composer.getBoundingClientRect();
    const maxWidth = Math.max(240, paneRect.width - 20);
    const width = Math.min(Math.max(280, rect.width), maxWidth);
    const maxLeft = Math.max(paneRect.left + 8, paneRect.right - width - 8);
    const left = Math.max(paneRect.left + 8, Math.min(maxLeft, rect.left));
    const bottom = Math.max(12, window.innerHeight - rect.top + 8);
    dockWrap.style.left = `${Math.round(left)}px`;
    dockWrap.style.width = `${Math.round(width)}px`;
    dockWrap.style.bottom = `${Math.round(bottom)}px`;
    dockWrap.style.top = 'auto';
  }

  function clearComposerSendState() {
    if (readySendBtnEl) {
      try {
        readySendBtnEl.removeAttribute('data-ag-annot-send-ready');
      } catch {}
      readySendBtnEl = null;
    }
    if (inlineSendBtn) {
      try {
        inlineSendBtn.remove();
      } catch {}
      inlineSendBtn = null;
    }
  }

  function syncComposerSendState() {
    if (!mounted || !enabled || !store) {
      clearComposerSendState();
      return;
    }
    const ready = store.getReadyAnnotations();
    if (ready.length === 0) {
      clearComposerSendState();
      return;
    }

    const sendBtn = findComposerSendButton();
    if (sendBtn && sendBtn.isConnected) {
      if (inlineSendBtn) {
        try {
          inlineSendBtn.remove();
        } catch {}
        inlineSendBtn = null;
      }
      if (readySendBtnEl && readySendBtnEl !== sendBtn) {
        try {
          readySendBtnEl.removeAttribute('data-ag-annot-send-ready');
        } catch {}
      }
      const isDisabled = Boolean(sendBtn.disabled) || sendBtn.getAttribute?.('aria-disabled') === 'true';
      if (isDisabled) {
        sendBtn.setAttribute('data-ag-annot-send-ready', '1');
        readySendBtnEl = sendBtn;
      } else {
        sendBtn.removeAttribute('data-ag-annot-send-ready');
        readySendBtnEl = null;
      }
      return;
    }

    // Antigravity 2.0 空底框时原生隐藏了发送按钮：在底栏右侧补一颗原生风格直发按钮，一点直接发批注
    if (readySendBtnEl) {
      try {
        readySendBtnEl.removeAttribute('data-ag-annot-send-ready');
      } catch {}
      readySendBtnEl = null;
    }
    const footer = findMainComposerFooter();
    if (!footer || !footer.isConnected) {
      if (inlineSendBtn) {
        try {
          inlineSendBtn.remove();
        } catch {}
        inlineSendBtn = null;
      }
      return;
    }
    const rightGroup =
      footer.lastElementChild && footer.lastElementChild.tagName === 'DIV' ? footer.lastElementChild : footer;
    if (!rightGroup) return;

    const isZh = lang === 'zh';
    const label = isZh ? `直接发送 ${ready.length} 条批注` : `Send ${ready.length} annotations`;
    if (!inlineSendBtn || !inlineSendBtn.isConnected || inlineSendBtn.parentElement !== rightGroup) {
      if (inlineSendBtn) {
        try {
          inlineSendBtn.remove();
        } catch {}
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ag-annot-inline-send';
      btn.setAttribute('data-ag-zh-ui', '1');
      btn.setAttribute(INLINE_SEND_ATTR, '1');
      btn.setAttribute('translate', 'no');
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        triggerSendWithAnnotations();
      });
      rightGroup.appendChild(btn);
      inlineSendBtn = btn;
    }
    inlineSendBtn.setAttribute('title', label);
    inlineSendBtn.setAttribute('aria-label', label);
    inlineSendBtn.innerHTML = `${ICON_ARROW_UP_SVG}<span class="ag-annot-inline-send-badge">${ready.length}</span>`;
  }

  function restoreSentAnnotationBubbles() {
    for (const [rawEl, entry] of Array.from(enhancedBubbleViews.entries())) {
      try {
        rawEl.removeAttribute('data-ag-annot-raw-hidden');
      } catch {}
      try {
        entry?.hostEl?.remove();
      } catch {}
    }
    enhancedBubbleViews.clear();
    if (typeof document !== 'undefined' && document.querySelectorAll) {
      document.querySelectorAll(`[${BUBBLE_VIEW_ATTR}="1"]`).forEach((el) => {
        try {
          el.remove();
        } catch {}
      });
      document.querySelectorAll('[data-ag-annot-raw-hidden="1"]').forEach((el) => {
        try {
          el.removeAttribute('data-ag-annot-raw-hidden');
        } catch {}
      });
    }
  }

  function renderSentBubbleCard(entry, parsed, isDark) {
    const sr = entry.hostEl?.shadowRoot;
    const root = sr?.querySelector('.sb-root');
    if (!root) return;
    root.classList.toggle('is-dark', isDark);

    const isZh = (parsed.lang || lang) === 'zh';
    const showNums = parsed.items.length > 1;
    const quotedItems = parsed.items.filter((it) => Boolean(it.quote));
    const allFull = quotedItems.length > 0 && quotedItems.every((it) => it.mode === 'full');
    const itemsHtml = parsed.items
      .map((it, idx) => {
        const numHtml = showNums ? `<span class="sb-num">${it.index || idx + 1}</span>` : '';
        const attsHtml =
          Array.isArray(it.attachments) && it.attachments.length > 0
            ? `<div class="sb-atts">📎 ${escapeHtml(it.attachments.join('、'))}</div>`
            : '';
        const quoteHtml =
          entry.expanded && it.quote
            ? `<div class="sb-quote">${escapeHtml(it.mode === 'anchor' ? `定位「${it.quote}」` : it.quote)}</div>`
            : '';
        return `
          <div class="sb-item">
            ${numHtml}
            <div class="sb-body">
              <div class="sb-comment">${escapeHtml(it.comment)}</div>
              ${attsHtml}
              ${quoteHtml}
            </div>
          </div>
        `;
      })
      .join('');

    const extraHtml = parsed.extra ? `<div class="sb-extra">${escapeHtml(parsed.extra)}</div>` : '';
    const toggleLabel = quotedItems.length > 0
      ? entry.expanded
        ? isZh ? '收起定位依据 ▴' : 'Hide anchors ▴'
        : allFull
          ? isZh ? `📎 引用原文 · ${quotedItems.length} 处 ▾` : `📎 Quoted · ${quotedItems.length} ▾`
          : isZh ? `📍 精简定位 · ${quotedItems.length} 处 ▾` : `📍 Anchored · ${quotedItems.length} ▾`
      : '';
    const footHtml = toggleLabel
      ? `<div class="sb-foot"><button type="button" class="sb-toggle" data-action="toggle-quotes">${escapeHtml(toggleLabel)}</button></div>`
      : '';

    root.innerHTML = `<div class="sb-list">${itemsHtml}</div>${extraHtml}${footHtml}`;
    const toggleBtn = root.querySelector('[data-action="toggle-quotes"]');
    if (toggleBtn) {
      toggleBtn.addEventListener('mousedown', (e) => e.stopPropagation());
      toggleBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        entry.expanded = !entry.expanded;
        renderSentBubbleCard(entry, parsed, typeof detectDarkTheme === 'function' ? Boolean(detectDarkTheme()) : false);
      });
    }
  }

  function enhanceSentAnnotationBubbles() {
    if (!mounted || !enabled || !store || typeof store.parseFormattedMessage !== 'function') {
      if (!enabled) restoreSentAnnotationBubbles();
      return;
    }
    if (typeof document === 'undefined' || !document.querySelectorAll) return;

    // 清理已断开的旧气泡视图
    for (const [rawEl, entry] of Array.from(enhancedBubbleViews.entries())) {
      if (!rawEl.isConnected) {
        try {
          entry?.hostEl?.remove();
        } catch {}
        enhancedBubbleViews.delete(rawEl);
      }
    }

    const isDark = typeof detectDarkTheme === 'function' ? Boolean(detectDarkTheme()) : false;
    const containers = Array.from(document.querySelectorAll(USER_MESSAGE_SELECTOR));
    for (const container of containers) {
      if (!container || container.closest?.('[data-ag-zh-ui="1"]')) continue;
      const rawEl = container.querySelector?.('[data-quotable="true"]');
      if (!rawEl || rawEl.closest?.('[data-ag-zh-ui="1"]')) continue;

      const rawText = String(rawEl.textContent || '');
      const parsed = store.parseFormattedMessage(rawText);
      const existing = enhancedBubbleViews.get(rawEl);

      if (!parsed) {
        if (existing) {
          rawEl.removeAttribute('data-ag-annot-raw-hidden');
          try {
            existing.hostEl?.remove();
          } catch {}
          enhancedBubbleViews.delete(rawEl);
        }
        continue;
      }

      const renderKey = `${lang}:${rawText}`;
      if (existing && existing.hostEl?.isConnected && existing.renderKey === renderKey) {
        const sb = existing.hostEl.shadowRoot?.querySelector('.sb-root');
        if (sb) sb.classList.toggle('is-dark', isDark);
        continue;
      }

      let hostEl = existing?.hostEl;
      if (!hostEl || !hostEl.isConnected) {
        hostEl = document.createElement('div');
        hostEl.setAttribute('data-ag-zh-ui', '1');
        hostEl.setAttribute(BUBBLE_VIEW_ATTR, '1');
        hostEl.setAttribute('translate', 'no');
        const sr = hostEl.attachShadow({ mode: 'open' });
        sr.innerHTML = `<style>${buildSentBubbleStyles()}</style><div class="sb-root"></div>`;
        rawEl.after(hostEl);
      }
      rawEl.setAttribute('data-ag-annot-raw-hidden', '1');
      const entry = {
        hostEl,
        renderKey,
        expanded: existing ? existing.expanded : false,
      };
      enhancedBubbleViews.set(rawEl, entry);
      renderSentBubbleCard(entry, parsed, isDark);
    }
  }

  function scheduleBubbleEnhance() {
    if (bubbleEnhanceTimer) return;
    bubbleEnhanceTimer = setTimeout(() => {
      bubbleEnhanceTimer = null;
      enhanceSentAnnotationBubbles();
    }, 80);
  }

  function renderDock() {
    if (!overlayShadow || !store) return;
    const dockWrap = overlayShadow.querySelector('.dock-wrap');
    const panelCard = overlayShadow.querySelector('.panel-card');
    const dockBar = overlayShadow.querySelector('.dock-bar');
    if (!dockWrap || !panelCard || !dockBar) return;

    const ready = enabled ? store.getReadyAnnotations() : [];
    const showBulkUndo = enabled && ready.length === 0 && store.canUndoBulk() && Boolean(bulkUndoHideTimer);
    const hasComposer = Boolean(findMainComposerFooter());

    if (!enabled || !hasComposer || (ready.length === 0 && !showBulkUndo && !toastMessage)) {
      dockWrap.classList.remove('is-open');
      panelCard.classList.remove('is-open');
      panelOpen = false;
      quoteMenuOpen = false;
      lastDockRenderKey = '';
      syncComposerSendState();
      return;
    }

    const isZh = lang === 'zh';
    const inputEl = findComposerEditableInput();
    let effectiveMainDraft = '';
    if (voiceSession && voiceSession.mode === 'native' && isVoiceSessionInOriginContext(voiceSession)) {
      effectiveMainDraft = String(voiceSession.origMainDraft || '').trim();
    } else {
      const rawDraft = readComposerDraftText(inputEl);
      if (postVoiceGuard && isVoiceSessionInOriginContext(postVoiceGuard)) {
        effectiveMainDraft = String(postVoiceGuard.origMainDraft || '').trim();
      } else if (
        isVoiceBaselineValidForContext(lastCleanVoiceBaseline, inputEl) &&
        lastCleanVoiceBaseline.lastDictatedText &&
        isVoiceResidueMatch(rawDraft, lastCleanVoiceBaseline.origMainDraft, lastCleanVoiceBaseline.lastDictatedText)
      ) {
        effectiveMainDraft = String(lastCleanVoiceBaseline.origMainDraft || '').trim();
      } else {
        effectiveMainDraft = rawDraft;
      }
    }
    const hasDraft = ready.length > 0 ? Boolean(effectiveMainDraft) : false;
    const dockRenderKey = JSON.stringify([
      lang,
      panelOpen,
      quoteMenuOpen,
      quoteMode,
      showBulkUndo,
      toastMessage,
      hasDraft,
      ready.length,
      panelOpen
        ? ready.map((n) => [n.id, n.blockKey, n.quote, n.comment, n.quoteMode || null, n.attachmentNames || []])
        : null,
    ]);

    dockWrap.classList.add('is-open');
    if (dockRenderKey === lastDockRenderKey) {
      positionDockAboveComposer();
      syncComposerSendState();
      return;
    }
    lastDockRenderKey = dockRenderKey;

    if (ready.length === 0) {
      panelOpen = false;
      panelCard.classList.remove('is-open');
      const undoHtml = showBulkUndo
        ? `<button type="button" class="ghost-btn undo-accent" data-action="undo-bulk">${ICON_UNDO_SVG}<span>${isZh ? '撤销刚才删除/清空' : 'Undo clear'}</span></button>`
        : '';
      const toastHtml = toastMessage ? `<span class="toast-line">${escapeHtml(toastMessage)}</span>` : '';
      dockBar.innerHTML = `<div class="dock-left">${toastHtml}${undoHtml}</div><div class="dock-right"></div>`;
    } else {
      const sendLabel = hasDraft
        ? isZh ? `合并发送（含 ${ready.length} 条批注）` : `Send with ${ready.length} notes`
        : isZh ? `发送 ${ready.length} 条批注` : `Send ${ready.length} notes`;

      const arrow = panelOpen ? '▲' : '▼';
      const quoteModeOptions = [
        {
          id: 'anchor',
          label: isZh ? '精简定位' : 'Short anchor',
          desc: isZh ? '默认推荐：极短首尾定位，省上下文又精准' : 'Default: compact anchor for exact targeting',
        },
        {
          id: 'none',
          label: isZh ? '仅发批注' : 'Notes only',
          desc: isZh ? '只发你的批注，自动分段不带原文' : 'Send your notes cleanly without quotes',
        },
        {
          id: 'full',
          label: isZh ? '完整原文' : 'Full quote',
          desc: isZh ? '附带整段原文引用，适合逐字校对' : 'Include complete verbatim quote',
        },
      ];
      const activeModeOpt = quoteModeOptions.find((o) => o.id === quoteMode) || quoteModeOptions[0];
      const quoteMenuHtml = quoteModeOptions
        .map((opt) => {
          const active = opt.id === quoteMode;
          return `
            <button type="button" class="quote-mode-opt${active ? ' is-active' : ''}" data-action="select-quote-mode" data-quote-mode="${opt.id}">
              <span class="quote-mode-opt-text">
                <span class="quote-mode-opt-title">${escapeHtml(opt.label)}</span>
                <span class="quote-mode-opt-desc">${escapeHtml(opt.desc)}</span>
              </span>
              <span class="quote-mode-check">${active ? '✓' : ''}</span>
            </button>
          `;
        })
        .join('');
      dockBar.innerHTML = `
        <div class="dock-left">
          <button type="button" class="toggle-panel-btn" data-action="toggle-panel">
            <span class="count-badge">${ready.length}</span>
            <span>${isZh ? '本轮批注便签' : 'Annotations'}</span>
            <span style="opacity:0.65;font-size:10px;">${arrow}</span>
          </button>
          ${toastMessage ? `<span class="toast-line">${escapeHtml(toastMessage)}</span>` : ''}
        </div>
        <div class="dock-right">
          <div class="quote-mode-wrap">
            <button type="button" class="quote-mode-btn${quoteMode !== 'none' ? ' is-full' : ''}${quoteMenuOpen ? ' is-open' : ''}" data-action="toggle-quote-menu" title="${isZh ? '统一设置全部批注的发送方式（也可在每条批注后单独改）' : 'Set default send format for all notes'}">
              <span>${escapeHtml(activeModeOpt.label)}</span>
              <span class="quote-mode-caret">${quoteMenuOpen ? '▴' : '▾'}</span>
            </button>
            <div class="quote-mode-menu${quoteMenuOpen ? ' is-open' : ''}">${quoteMenuHtml}</div>
          </div>
          <button type="button" class="ghost-btn" data-action="clear-all" title="${isZh ? '清空全部批注' : 'Clear all'}">
            ${ICON_CLEAR_SVG}<span>${isZh ? '清空' : 'Clear'}</span>
          </button>
          <button type="button" class="send-pill-btn" data-action="send-all">
            <span>${escapeHtml(sendLabel)}</span>${ICON_SEND_SVG}
          </button>
        </div>
      `;

      if (panelOpen) {
        panelCard.classList.add('is-open');
        panelCard.innerHTML = `
          <div class="panel-head">
            <span>${isZh ? `本轮批注便签（${ready.length} 条 · 可逐条单独改发送方式）` : `Session Notes (${ready.length})`}</span>
            <button type="button" class="mini-btn" data-action="close-panel">${isZh ? '收起' : 'Hide'}</button>
          </div>
          <div class="panel-list">
            ${ready
              .map(
                (n, idx) => `
                <div class="memo-card" data-action="memo-edit" data-note-id="${escapeHtml(n.id)}">
                  <div class="memo-top">
                    <div class="memo-ord">
                      <span class="ord-pill">${idx + 1}</span>
                      <span class="memo-quote">${escapeHtml(n.quote.replace(/\s+/g, ' '))}</span>
                    </div>
                    <div class="memo-actions">
                      ${renderNoteModeSelectHtml(n, 'memo-mode-select', isZh)}
                      <button type="button" class="mini-btn" data-action="locate-note" data-block-key="${escapeHtml(n.blockKey)}">${isZh ? '定位' : 'Locate'}</button>
                      <button type="button" class="mini-btn danger" data-action="delete-memo" data-note-id="${escapeHtml(n.id)}">✕</button>
                    </div>
                  </div>
                  <div class="memo-comment">${escapeHtml(n.comment.trim() || (isZh ? '（附带图片/文件）' : '(Attached files)'))}${
                    Array.isArray(n.attachmentNames) && n.attachmentNames.length > 0
                      ? `<div style="margin-top:4px;font-size:11px;opacity:0.7;">📎 ${escapeHtml(n.attachmentNames.join('、'))}</div>`
                      : ''
                  }</div>
                </div>
              `
              )
              .join('')}
          </div>
        `;
      } else {
        panelCard.classList.remove('is-open');
      }
    }

    bindDockEvents(dockBar, panelCard);
    positionDockAboveComposer();
    syncComposerSendState();
  }

  function bindDockEvents(dockBar, panelCard) {
    dockBar.querySelector('[data-action="toggle-panel"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      quoteMenuOpen = false;
      panelOpen = !panelOpen;
      renderDock();
    });
    dockBar.querySelector('[data-action="toggle-quote-menu"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      quoteMenuOpen = !quoteMenuOpen;
      renderDock();
    });
    dockBar.querySelectorAll('[data-action="select-quote-mode"]').forEach((optBtn) => {
      optBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const nextMode = optBtn.getAttribute('data-quote-mode');
        quoteMode = nextMode === 'anchor' || nextMode === 'full' ? nextMode : 'none';
        quoteMenuOpen = false;
        store.clearAllNoteQuoteModes?.();
        try {
          window.localStorage?.setItem(QUOTE_MODE_STORAGE_KEY, quoteMode);
        } catch {}
        lastInjectedPayload = '';
        lastInjectedExtraText = '';
        lastInjectedConvId = null;
        lastInjectedSnapshot = null;
        renderAll();
      });
    });
    dockBar.querySelector('[data-action="clear-all"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (editingId) finishCurrentEditing();
      const clearedIds = store
        .getAllAnnotations()
        .filter((n) => n.status !== 'sent')
        .map((n) => n.id);
      const res = store.clearAll();
      panelOpen = false;
      quoteMenuOpen = false;
      if (res.canUndoBulk) {
        stashAttachmentsForBulkUndo(clearedIds);
        scheduleBulkUndoWindow();
      } else {
        for (const id of clearedIds) releaseNoteAttachments(id);
      }
      renderAll();
    });
    dockBar.querySelector('[data-action="undo-bulk"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (bulkUndoHideTimer) {
        clearTimeout(bulkUndoHideTimer);
        bulkUndoHideTimer = null;
      }
      store.undoBulk();
      restoreStashedUndoAttachments();
      renderAll();
    });
    dockBar.querySelector('[data-action="send-all"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      triggerSendWithAnnotations();
    });

    panelCard.querySelector('[data-action="close-panel"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      panelOpen = false;
      renderDock();
    });
    panelCard.querySelectorAll('[data-action="locate-note"]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        locateBlock(btn.getAttribute('data-block-key'));
      });
    });
    panelCard.querySelectorAll('[data-action="delete-memo"]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const noteId = btn.getAttribute('data-note-id');
        if (editingId === noteId) finishCurrentEditing();
        const res = store.removeAnnotation(noteId);
        if (res.canUndoBulk) {
          stashAttachmentsForBulkUndo([noteId]);
          scheduleBulkUndoWindow();
        } else {
          releaseNoteAttachments(noteId);
        }
        renderAll();
      });
    });
    panelCard.querySelectorAll('[data-action="note-quote-mode"]').forEach((sel) => {
      sel.addEventListener('click', (e) => e.stopPropagation());
      sel.addEventListener('mousedown', (e) => e.stopPropagation());
      sel.addEventListener('change', (e) => {
        e.stopPropagation();
        const noteId = sel.getAttribute('data-note-id');
        const nextMode = sel.value;
        store.setNoteQuoteMode?.(noteId, nextMode);
        lastInjectedPayload = '';
        lastInjectedExtraText = '';
        lastInjectedConvId = null;
        lastInjectedSnapshot = null;
        renderAll();
      });
    });
    panelCard.querySelectorAll('[data-action="memo-edit"]').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (
          e.target.closest?.('[data-action="locate-note"]') ||
          e.target.closest?.('[data-action="delete-memo"]') ||
          e.target.closest?.('[data-action="note-quote-mode"]')
        ) {
          return;
        }
        e.stopPropagation();
        const noteId = card.getAttribute('data-note-id');
        const note = store.getById(noteId);
        if (note) {
          locateBlock(note.blockKey);
          openExistingNoteEditor(noteId);
        }
      });
    });
  }

  function locateBlock(blockKey) {
    scanResponseBlocks();
    const el = blockKeyToEl.get(blockKey);
    if (!el || !el.isConnected) return false;
    try {
      el.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    } catch {}
    el.setAttribute('data-ag-annot-flash', '1');
    if (flashTimer) clearTimeout(flashTimer);
    flashTimer = setTimeout(() => {
      flashTimer = null;
      try {
        el.removeAttribute('data-ag-annot-flash');
      } catch {}
    }, 1150);
    return true;
  }

  function triggerSendWithAnnotations() {
    if (!enabled || !store || sendingLock) return false;
    syncConversation();

    // 在立即中止录音或清理守卫前，先锁定真正的“用户手写底框草稿”，
    // 防止 Lexical setEditorState 异步刷完前把批注语音镜像文字错读成「补充说明」重复发出去！
    let preservedExtraText = null;
    const preInputEl = findComposerEditableInput();
    if (voiceSession && voiceSession.mode === 'native' && isVoiceSessionInOriginContext(voiceSession)) {
      preservedExtraText = String(voiceSession.origMainDraft || '').trim();
    } else if (postVoiceGuard && isVoiceSessionInOriginContext(postVoiceGuard)) {
      const curMain = readComposerDraftText(preInputEl);
      const baseDraft = String(postVoiceGuard.origMainDraft || '').trim();
      if (curMain && curMain !== baseDraft) {
        const lateDelta = extractVoiceDelta(postVoiceGuard.origMainDraft, curMain);
        if (lateDelta) {
          applyVoiceTextToNote(postVoiceGuard.noteId, lateDelta, {
            recordUndo: !postVoiceGuard.recordedUndo,
            sessionRef: postVoiceGuard,
          });
          postVoiceGuard.recordedUndo = true;
        }
      }
      preservedExtraText = baseDraft;
    } else if (
      isVoiceBaselineValidForContext(lastCleanVoiceBaseline, preInputEl) &&
      lastCleanVoiceBaseline.lastDictatedText &&
      preInputEl
    ) {
      const curMain = readComposerDraftText(preInputEl);
      const baseDraft = String(lastCleanVoiceBaseline.origMainDraft || '').trim();
      if (isVoiceResidueMatch(curMain, baseDraft, lastCleanVoiceBaseline.lastDictatedText)) {
        preservedExtraText = baseDraft;
      }
    }

    clearPostVoiceGuard();
    lastCleanVoiceBaseline = null;
    if (voiceSession) {
      stopVoiceInput({ immediate: true, keepEditorDetached: true, skipRestoreDraft: true });
    }
    finishCurrentEditing({ immediateStopVoice: true });

    const expectedConvId = extractConversationId();
    if (store.getConversationId() !== expectedConvId) {
      syncConversation();
      return false;
    }

    const ready = store.getReadyAnnotations();
    if (ready.length === 0) return false;

    // 校验待发批注中声明的附件实体是否齐全：若页面刷新/重载导致仅剩持久化文件名但真实 File 已缺失，
    // 阻止发出“写着附件名却无文件”的消息，并打开对应批注弹窗提示重新添加或移除
    const missingFileNames = [];
    let firstMissingNoteId = null;
    for (const n of ready) {
      const missing = getMissingAttachmentNamesForNote(n);
      if (missing.length > 0) {
        if (!firstMissingNoteId) firstMissingNoteId = n.id;
        for (const name of missing) {
          if (!missingFileNames.includes(name)) missingFileNames.push(name);
        }
      }
    }
    if (missingFileNames.length > 0) {
      const previewNames =
        missingFileNames.length <= 2
          ? missingFileNames.join('、')
          : `${missingFileNames.slice(0, 2).join('、')} 等 ${missingFileNames.length} 个`;
      showToast(
        lang === 'zh'
          ? `附件「${previewNames}」文件已失效，请重新添加或移除后再发送`
          : `Attachment "${missingFileNames[0]}" is missing; re-attach or remove before sending`,
        4200
      );
      if (firstMissingNoteId) {
        openExistingNoteEditor(firstMissingNoteId);
      }
      return false;
    }

    const inputEl = findComposerEditableInput();
    if (!inputEl || !inputEl.isConnected) return false;
    const rawDomDraft = readComposerDraftText(inputEl);
    const extraText = preservedExtraText !== null ? preservedExtraText : rawDomDraft;
    const extraComparable = normalizeComposerComparableText(extraText);
    const currentSnapshot = ready.map((n) => ({ id: n.id, updatedAt: n.updatedAt }));
    const isSameInjectedSnapshot = (a, b) =>
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, idx) => item.id === b[idx]?.id && item.updatedAt === b[idx]?.updatedAt);
    const hasPreviousInjectedDraft =
      Boolean(lastInjectedPayload) &&
      lastInjectedConvId === expectedConvId &&
      extraComparable === normalizeComposerComparableText(lastInjectedPayload);
    const basePayloadNoExtra = store.buildSendPayload('', lang, { quoteMode });
    const isAlreadyFormattedPayloadInComposer =
      !hasPreviousInjectedDraft &&
      Boolean(basePayloadNoExtra) &&
      extraComparable.length > 0 &&
      extraComparable === normalizeComposerComparableText(basePayloadNoExtra);
    // 只有当前待发批注快照与上次注入完全一致（或底框内已是当前批注的完整格式化正文）时，才直接复用上次正文；
    // 若发送失败后用户修改/增删了批注，则剥离上次残留的旧注入正文，用原始补充说明重新生成最新正文覆盖写入
    const isRetryingInjected =
      (hasPreviousInjectedDraft && isSameInjectedSnapshot(currentSnapshot, lastInjectedSnapshot)) ||
      isAlreadyFormattedPayloadInComposer;
    const effectiveExtraText = hasPreviousInjectedDraft
      ? lastInjectedExtraText
      : isAlreadyFormattedPayloadInComposer
        ? ''
        : extraText;

    const payload =
      hasPreviousInjectedDraft && isSameInjectedSnapshot(currentSnapshot, lastInjectedSnapshot)
        ? lastInjectedPayload
        : store.buildSendPayload(effectiveExtraText, lang, { quoteMode });
    const sentSnapshot =
      hasPreviousInjectedDraft &&
      isSameInjectedSnapshot(currentSnapshot, lastInjectedSnapshot) &&
      Array.isArray(lastInjectedSnapshot)
        ? lastInjectedSnapshot
        : currentSnapshot;
    if (!payload) return false;

    sendingLock = true;
    if (sendingLockTimer) clearTimeout(sendingLockTimer);
    sendingLockTimer = setTimeout(() => {
      sendingLock = false;
    }, 1200);

    // 收集本次待发批注挂着的所有真实图片/文件，一并挂载到原生对话框；
    // 若上一轮发送失败但附件已挂进当前输入框，修改文字后重试时跳过已挂过的附件，避免重复上传成 2 张同图
    if (injectedAttachmentsConvId !== expectedConvId || injectedAttachmentsInputEl !== inputEl) {
      injectedAttachmentIds.clear();
      injectedAttachmentsConvId = null;
      injectedAttachmentsInputEl = null;
    }
    const pendingAttachEntries = [];
    for (const n of ready) {
      const attList = noteAttachments.get(n.id);
      if (attList && attList.length > 0) {
        for (const item of attList) {
          if (!item?.file) continue;
          const attKey = item.attId || `${n.id}:${item.name}:${item.file.size || 0}`;
          if (injectedAttachmentIds.has(attKey)) continue;
          pendingAttachEntries.push({ attKey, file: item.file });
        }
      }
    }
    const filesToAttach = pendingAttachEntries.map((entry) => entry.file);

    if (submitRetryTimer) {
      clearTimeout(submitRetryTimer);
      submitRetryTimer = null;
    }
    if (submitConfirmTimer) {
      clearTimeout(submitConfirmTimer);
      submitConfirmTimer = null;
    }

    const isRichEditableInput =
      Boolean(inputEl.isContentEditable) ||
      Boolean(inputEl.getAttribute?.('contenteditable')) ||
      Boolean(inputEl.getAttribute?.('data-lexical-editor'));
    const expectedComparable = normalizeComposerComparableText(payload);
    let preWriteComparable = '';

    const dispatchSubmit = (attempt = 0) => {
      submitRetryTimer = null;
      if (
        !mounted ||
        !enabled ||
        extractConversationId() !== expectedConvId ||
        store.getConversationId() !== expectedConvId
      ) {
        sendingLock = false;
        return;
      }
      if (!inputEl.isConnected || findComposerEditableInput() !== inputEl) {
        sendingLock = false;
        return;
      }

      // 提交前核对最终输入框正文：归一化富文本段落换行后再比对；若等待期间被改写为其他内容，立刻中止，绝不发出错误正文或误标已发
      const curComparable = normalizeComposerComparableText(readComposerDraftText(inputEl));
      if (curComparable !== expectedComparable) {
        const waitingAsyncPasteFlush =
          isRichEditableInput &&
          attempt < 4 &&
          (curComparable.length === 0 || (preWriteComparable.length > 0 && curComparable === preWriteComparable));
        if (waitingAsyncPasteFlush) {
          submitRetryTimer = setTimeout(() => dispatchSubmit(attempt + 1), 35);
          return;
        }
        if (curComparable.length > 0) {
          sendingLock = false;
          lastInjectedPayload = '';
          lastInjectedExtraText = '';
          lastInjectedConvId = null;
          lastInjectedSnapshot = null;
          showToast(
            lang === 'zh' ? '检测到输入框内容已变化，已取消自动发送，批注仍保留' : 'Input changed before sending; annotations kept',
            3400
          );
          return;
        }
        sendingLock = false;
        lastInjectedPayload = '';
        lastInjectedExtraText = '';
        lastInjectedConvId = null;
        lastInjectedSnapshot = null;
        showToast(
          lang === 'zh' ? '输入框内容为空，已取消自动发送，批注仍保留' : 'Input became empty; send cancelled and annotations kept',
          3400
        );
        return;
      }

      const sendBtn = findComposerSendButton();
      if (sendBtn && !sendBtn.disabled && sendBtn.getAttribute?.('aria-disabled') !== 'true') {
        const beforeUserMsgCount = document.querySelectorAll(USER_MESSAGE_SELECTOR).length;
        const completeArchive = () => {
          if (submitConfirmTimer) {
            clearTimeout(submitConfirmTimer);
            submitConfirmTimer = null;
          }
          if (sendingLockTimer) {
            clearTimeout(sendingLockTimer);
            sendingLockTimer = null;
          }
          if (!mounted || store.getConversationId() !== expectedConvId) {
            sendingLock = false;
            return;
          }
          for (const item of sentSnapshot) {
            const cur = store.getById(item.id);
            if (cur && cur.updatedAt === item.updatedAt) {
              releaseNoteAttachments(item.id);
            }
          }
          store.markSentAndClear(sentSnapshot);
          lastInjectedPayload = '';
          lastInjectedExtraText = '';
          lastInjectedConvId = null;
          lastInjectedSnapshot = null;
          injectedAttachmentIds.clear();
          injectedAttachmentsConvId = null;
          injectedAttachmentsInputEl = null;
          sendingLock = false;
          panelOpen = false;
          quoteMenuOpen = false;
          lastDockRenderKey = '';
          renderAll();
        };

        const hasNativeSubmitConfirmed = () => {
          if (!mounted || extractConversationId() !== expectedConvId || store.getConversationId() !== expectedConvId) {
            return false;
          }
          if (!inputEl.isConnected || findComposerEditableInput() !== inputEl) return true;
          // 只有输入框被原生提交彻底清空才算提交成功；被用户改写成其他非空内容绝不可误判为已发
          if (normalizeComposerComparableText(readComposerDraftText(inputEl)) === '') return true;
          if (!sendBtn.isConnected || sendBtn.disabled || sendBtn.getAttribute?.('aria-disabled') === 'true') return true;
          if (isStreamingActive()) return true;
          if (document.querySelectorAll(USER_MESSAGE_SELECTOR).length > beforeUserMsgCount) return true;
          return false;
        };

        sendBtn.click();
        if (hasNativeSubmitConfirmed()) {
          completeArchive();
          return;
        }

        let confirmChecks = 0;
        const verifyNativeSubmit = () => {
          submitConfirmTimer = null;
          if (
            !mounted ||
            !enabled ||
            extractConversationId() !== expectedConvId ||
            store.getConversationId() !== expectedConvId
          ) {
            sendingLock = false;
            return;
          }
          if (hasNativeSubmitConfirmed()) {
            completeArchive();
            return;
          }
          // 若确认窗口内用户手动改写了主输入框（非空且不再等于待发正文），立即中止确认并保留批注
          const liveComparable = normalizeComposerComparableText(readComposerDraftText(inputEl));
          if (liveComparable.length > 0 && liveComparable !== expectedComparable) {
            sendingLock = false;
            lastInjectedPayload = '';
            lastInjectedExtraText = '';
            lastInjectedConvId = null;
            lastInjectedSnapshot = null;
            return;
          }
          confirmChecks += 1;
          if (confirmChecks < 10) {
            submitConfirmTimer = setTimeout(verifyNativeSubmit, 30);
            return;
          }
          // 超过确认窗口原生按钮仍无任何提交反应：保留批注与附件不归档
          sendingLock = false;
          showToast(
            lang === 'zh' ? '未能确认发送成功，批注已保留，请手动点击发送或重试' : 'Submit not confirmed; annotations kept',
            3600
          );
        };
        submitConfirmTimer = setTimeout(verifyNativeSubmit, 30);
        return;
      }
      if (attempt < 6) {
        submitRetryTimer = setTimeout(() => dispatchSubmit(attempt + 1), 35);
        return;
      }
      sendingLock = false;
      showToast(
        lang === 'zh' ? '已填入输入框，请点发送按钮提交' : 'Filled into input, click Send to submit',
        3600
      );
    };

    const scheduleSubmitAfterWrite = () => {
      const initialDelay = filesToAttach.length > 0 ? 180 : 0;
      if (initialDelay > 0) {
        submitRetryTimer = setTimeout(() => dispatchSubmit(0), initialDelay);
      } else if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => dispatchSubmit(0));
      } else {
        submitRetryTimer = setTimeout(() => dispatchSubmit(0), 16);
      }
    };

    const performWriteAndSubmit = () => {
      if (filesToAttach.length > 0) {
        const attached = attachFilesToComposer(filesToAttach, inputEl);
        if (!attached) {
          if (sendingLockTimer) {
            clearTimeout(sendingLockTimer);
            sendingLockTimer = null;
          }
          sendingLock = false;
          showToast(
            lang === 'zh'
              ? '未能将附件挂载到输入框，已取消发送（批注与附件仍保留），请手动拖入附件后重试'
              : 'Could not attach files to composer; send cancelled and annotations kept',
            4200
          );
          return false;
        }
        injectedAttachmentsConvId = expectedConvId;
        injectedAttachmentsInputEl = inputEl;
        for (const entry of pendingAttachEntries) {
          injectedAttachmentIds.add(entry.attKey);
        }
      }
      preWriteComparable = normalizeComposerComparableText(readComposerDraftText(inputEl));
      const written = writeTextIntoComposer(inputEl, payload);
      if (!written) {
        try {
          navigator.clipboard?.writeText?.(payload);
          showToast(lang === 'zh' ? '已复制批注，请粘贴发送' : 'Copied annotations to clipboard');
        } catch {
          showToast(lang === 'zh' ? '未能写入输入框，请重试' : 'Could not fill input box');
        }
        sendingLock = false;
        return false;
      }
      lastInjectedPayload = payload;
      lastInjectedExtraText = effectiveExtraText;
      lastInjectedConvId = expectedConvId;
      lastInjectedSnapshot = sentSnapshot;
      scheduleSubmitAfterWrite();
      return true;
    };

    if (!isRetryingInjected) {
      const isRichEditable =
        Boolean(inputEl.isContentEditable) ||
        Boolean(inputEl.getAttribute?.('contenteditable')) ||
        Boolean(inputEl.getAttribute?.('data-lexical-editor'));
      // 当主输入框已有草稿或仍有未刷完的语音镜像残字且为 Lexical 富文本时，先全选并让选区变更同步 1 帧再覆盖粘贴，
      // 彻底避免 Lexical 把合并内容追加到旧内容后面造成顺序颠倒和重复
      if (isRichEditable && (extraText.length > 0 || rawDomDraft.length > 0)) {
        selectAllInEditable(inputEl);
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            if (!mounted || !enabled || extractConversationId() !== expectedConvId) {
              sendingLock = false;
              return;
            }
            performWriteAndSubmit();
          });
        } else {
          submitRetryTimer = setTimeout(() => performWriteAndSubmit(), 16);
        }
        return true;
      }
      return performWriteAndSubmit();
    }

    scheduleSubmitAfterWrite();
    return true;
  }

  function onDocMouseMove(e) {
    if (!enabled || !overlayShadow) return;
    if (editingId) {
      clearHoveredBlock();
      return;
    }
    if (isStreamingActive()) {
      clearHoveredBlock();
      return;
    }
    // 按住触控板/鼠标拖动划选文字，或当前已有选中文本时，隐藏段落悬停蓝框与按钮，绝不干扰复制
    if ((e.buttons || 0) !== 0) {
      clearHoveredBlock();
      return;
    }
    const activeSel = window.getSelection?.();
    if (activeSel && !activeSel.isCollapsed && String(activeSel.toString?.() || '').trim().length > 0) {
      clearHoveredBlock();
      return;
    }
    const target = e.target;
    if (target?.closest?.('[data-ag-zh-ui="1"]')) return;

    const blockEl = findAnnotatableBlockFromTarget(target);
    if (blockEl === hoveredBlockEl) {
      if (blockEl) {
        if (hoverLeaveTimer) {
          clearTimeout(hoverLeaveTimer);
          hoverLeaveTimer = null;
        }
        positionHoverButtonForBlock(blockEl);
      }
      return;
    }

    // 光标正处于从段落右滑到「＋ 批注」按钮的安全走廊内时，保持当前段落不切换也不消失
    if (isPointInHoverCorridor(e.clientX, e.clientY)) {
      if (hoverLeaveTimer) {
        clearTimeout(hoverLeaveTimer);
        hoverLeaveTimer = null;
      }
      return;
    }

    if (blockEl) {
      setActiveHoverBlock(blockEl);
    } else {
      // 移入空白区时不提前清空 hoveredBlockEl，留给 scheduleClearHover 优雅收起，防止点击瞬间落空
      scheduleClearHover();
    }
  }

  function onDocMouseUp(e) {
    if (!enabled || !overlayShadow) return;
    if (e.target?.closest?.('[data-ag-zh-ui="1"]')) return;
    setTimeout(() => {
      const sel = window.getSelection?.();
      if (!sel || sel.isCollapsed) {
        hideSelButton();
        return;
      }
      const quote = String(sel.toString() || '').replace(/\r\n/g, '\n').trim();
      if (quote.length < 2) {
        hideSelButton();
        return;
      }
      const blockEl = findAnnotatableBlockFromTarget(sel.anchorNode);
      if (!blockEl) {
        hideSelButton();
        return;
      }
      const meta = elToBlockMeta.get(blockEl);
      if (!meta) {
        hideSelButton();
        return;
      }
      const range = sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
      const rect = range?.getBoundingClientRect?.();
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        hideSelButton();
        return;
      }
      const offset = Math.max(0, meta.text.indexOf(quote));
      pendingSelection = {
        blockKey: meta.blockKey,
        respIdx: meta.respIdx,
        blockIdx: meta.blockIdx,
        selectionOffset: offset,
        quote,
      };
      const selBtn = overlayShadow.querySelector('.sel-btn');
      if (selBtn) {
        const paneRect = getChatPaneRect();
        selBtn.textContent = lang === 'zh' ? '＋ 批注所选文字' : '+ Note selection';
        const btnW = 116;
        let maxLeft = Math.max(paneRect.left + 8, paneRect.right - btnW - 8);
        if (editingId && editorHost?.classList?.contains('is-open')) {
          const edRect = editorHost.getBoundingClientRect?.();
          if (edRect && edRect.left > paneRect.left + btnW + 16) {
            maxLeft = Math.min(maxLeft, edRect.left - btnW - 8);
          }
        }
        const left = Math.max(paneRect.left + 8, Math.min(maxLeft, rect.left + rect.width / 2 - btnW / 2));
        let top = rect.top - 34;
        if (top < 8) top = Math.min(window.innerHeight - 36, rect.bottom + 8);
        selBtn.style.left = `${Math.round(left)}px`;
        selBtn.style.top = `${Math.round(top)}px`;
        selBtn.classList.add('is-open');
      }
    }, 10);
  }

  function hasActiveTextSelection() {
    const sel = window.getSelection?.();
    if (!sel) return false;
    const text = String(sel.toString?.() || '').trim();
    if (!text) return false;
    // 忽略批注浮窗内部的文本选中，避免影响在正文中点击切换段落
    const anchorEl = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
    if (anchorEl && editorHost && (anchorEl === editorHost || editorHost.contains?.(anchorEl))) {
      return false;
    }
    return true;
  }

  function onDocClick(e) {
    if (!enabled || !store) return;
    const clickDown = pendingBlockClickDown;
    pendingBlockClickDown = null;
    const target = e.target;
    if (target?.closest?.('[data-ag-zh-ui="1"]')) return;
    syncConversation();

    const sendBtn = findComposerSendButton();
    if (sendBtn && (target === sendBtn || sendBtn.contains?.(target))) {
      if (!sendingLock && store.getReadyAnnotations().length > 0) {
        e.preventDefault();
        e.stopPropagation();
        triggerSendWithAnnotations();
        return;
      }
    }

    // 在 AI 回复任意段落或空白处做干净单击（非拖动划选、非取消旧选区、非交互控件）：
    // - 不受 1.1s 流式冷却、250ms 切窗冷却、5px 触控板微颤或连点次数的误拦截，一点即秒弹；
    // - 已打开批注窗时，点击另一段立即自动保存当前批注并无缝切换；点击同一段或外部空白保持不误关。
    if (!clickDown) return;
    if (clickDown.hadSelection) return;
    const dx = (Number(e.clientX) || 0) - clickDown.x;
    const dy = (Number(e.clientY) || 0) - clickDown.y;
    if (Math.hypot(dx, dy) >= 18) return;
    if (e.shiftKey) return;
    if (hasActiveTextSelection()) return;
    if (target?.closest?.(INTERACTIVE_CLICK_SELECTOR)) return;

    const blockEl = findAnnotatableBlockFromTarget(target, e.clientX, e.clientY);
    if (!blockEl) return;

    if (editingId) {
      const curNote = store.getById(editingId);
      const targetMeta = elToBlockMeta.get(blockEl);
      if (curNote && targetMeta && curNote.blockKey === targetMeta.blockKey) {
        return;
      }
    }
    openBlockEditor(blockEl);
  }

  function onDocPointerDown(e) {
    if (!enabled || !store) return;
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
    if (!path.includes(overlayHost)) {
      hideSelButton();
      if (quoteMenuOpen) {
        quoteMenuOpen = false;
        renderDock();
      }
    }
    // 批注窗打开后绝不因外部点击或按下触控板而自动收起，确保滑动框选复制全程纹丝不动；
    // 仅记录主按键按下坐标，供 click 阶段区分“拖动复制”与“干净单击切换另一段”。
    pendingBlockClickDown = null;
    const isPrimaryBtn = e.button === undefined || e.button === 0;
    const outsideOwnUi =
      (!editorHost || (!path.includes(editorHost) && !editorHost.contains?.(e.target))) &&
      (!overlayHost || (!path.includes(overlayHost) && !overlayHost.contains?.(e.target))) &&
      !e.target?.closest?.(`[${SLOT_ATTR}="1"]`);

    if (isPrimaryBtn && outsideOwnUi) {
      // 用户主动点击到底部主输入框里准备自己打字时，立刻解除语音后守卫并清空基准，绝不干扰用户手打草稿
      if (!voiceSession && (lastCleanVoiceBaseline || postVoiceGuard)) {
        const mainInput = findComposerEditableInput();
        if (mainInput && (e.target === mainInput || mainInput.contains?.(e.target) || path.includes(mainInput))) {
          clearPostVoiceGuard();
          lastCleanVoiceBaseline = null;
        }
      }
      // 主按键点在处于禁用态的原生发送按钮上（例如底部主框为空但已有待发批注）时，直接合并/发送批注；
      // 右键/中键绝不触发。
      if (!sendingLock && store.getReadyAnnotations().length > 0) {
        const sendBtn = findComposerSendButton();
        const isDisabledSend =
          sendBtn && (Boolean(sendBtn.disabled) || sendBtn.getAttribute?.('aria-disabled') === 'true');
        if (isDisabledSend) {
          let hitDisabledSend =
            path.includes(sendBtn) || e.target === sendBtn || Boolean(sendBtn.contains?.(e.target));
          if (!hitDisabledSend && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
            const sr = sendBtn.getBoundingClientRect?.();
            if (
              sr &&
              sr.width > 0 &&
              sr.height > 0 &&
              e.clientX >= sr.left &&
              e.clientX <= sr.right &&
              e.clientY >= sr.top &&
              e.clientY <= sr.bottom
            ) {
              hitDisabledSend = true;
            }
          }
          if (hitDisabledSend) {
            e.preventDefault();
            e.stopPropagation();
            triggerSendWithAnnotations();
            return;
          }
        }
      }

      pendingBlockClickDown = {
        x: Number(e.clientX) || 0,
        y: Number(e.clientY) || 0,
        hadSelection: hasActiveTextSelection(),
      };
    }
  }

  function onDocKeyDown(e) {
    if (!enabled || !store || sendingLock) return;
    // 如果焦点在我们的批注编辑器里，绝不干预
    if (editorHost && (e.target === editorHost || editorHost.contains?.(e.target))) return;
    if (e.key === 'Escape') {
      if (editingId) {
        e.preventDefault();
        e.stopPropagation();
        finishCurrentEditing();
        renderAll();
        return;
      }
      if (hoveredBlockEl) {
        clearHoveredBlock();
        return;
      }
    }
    const inputEl = findComposerEditableInput();
    if (inputEl && (e.target === inputEl || inputEl.contains?.(e.target))) {
      if (!voiceSession && (lastCleanVoiceBaseline || postVoiceGuard)) {
        clearPostVoiceGuard();
        lastCleanVoiceBaseline = null;
      }
    }
    if (e.key !== 'Enter' || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    if (!inputEl) return;
    const target = e.target;
    if (target !== inputEl && !inputEl.contains?.(target)) return;
    syncConversation();
    if (store.getReadyAnnotations().length === 0) return;

    e.preventDefault();
    e.stopPropagation();
    triggerSendWithAnnotations();
  }

  function onDocMainUserInput(e) {
    if (!enabled || sendingLock || internalComposerMutating || voiceSession) return;
    if (!postVoiceGuard && !lastCleanVoiceBaseline) return;
    const inputEl = findComposerEditableInput();
    if (!inputEl) return;
    const target = e?.target;
    if (target === inputEl || inputEl.contains?.(target)) {
      clearPostVoiceGuard();
      lastCleanVoiceBaseline = null;
    }
  }

  function onWindowFocus() {
    lastWindowFocusAt = Date.now();
  }

  function onViewportChange() {
    if (!enabled) return;
    if (hoveredBlockEl) positionHoverButtonForBlock(hoveredBlockEl);
    if (editingId) positionEditorPopover();
    positionDockAboveComposer();
  }

  function scheduleRender() {
    if (renderRaf) return;
    const flush = () => {
      renderRaf = null;
      renderAll();
    };
    if (typeof requestAnimationFrame === 'function') renderRaf = requestAnimationFrame(flush);
    else renderRaf = setTimeout(flush, 32);
  }

  function syncConversation() {
    if (!store) return;
    const convId = extractConversationId();
    if (convId !== lastConvId) {
      clearPostVoiceGuard();
      lastCleanVoiceBaseline = null;
      if (submitRetryTimer) {
        clearTimeout(submitRetryTimer);
        submitRetryTimer = null;
      }
      if (submitConfirmTimer) {
        clearTimeout(submitConfirmTimer);
        submitConfirmTimer = null;
      }
      sendingLock = false;
      if (voiceSession) {
        stopVoiceInput({ immediate: true, keepEditorDetached: true, skipRestoreDraft: true });
      }
      if (editingId) {
        finishCurrentEditing({ immediateStopVoice: true });
      }
      cancelBulkUndoWindow();
      pruneOldConversationAttachments(convId);
      lastConvId = convId;
      panelOpen = false;
      quoteMenuOpen = false;
      clearHoveredBlock();
      hideSelButton();
      store.switchConversation(convId);
      renderAll();
    }
  }

  function renderAll() {
    if (!mounted) return;
    ensureHostInfrastructure();
    syncThemeClass();
    renderInlineSlots();
    renderEditorPopover(false);
    renderDock();
    enhanceSentAnnotationBubbles();
  }

  function isOwnUiNode(node) {
    if (!node || node.nodeType !== 1) return false;
    return node.getAttribute?.('data-ag-zh-ui') === '1' || Boolean(node.closest?.('[data-ag-zh-ui="1"]'));
  }

  function onDomMutations(mutations) {
    if (!mounted || !enabled || !store || !Array.isArray(mutations)) return;
    let aiTouched = false;
    let userMsgTouched = false;
    for (const m of mutations) {
      const target = m.target?.nodeType === 1 ? m.target : m.target?.parentElement;
      if (!target || target.closest?.('[data-ag-zh-ui="1"]')) continue;
      if (m.type === 'childList') {
        const changedNodes = [...(m.addedNodes || []), ...(m.removedNodes || [])];
        if (changedNodes.length > 0 && changedNodes.every((n) => isOwnUiNode(n))) {
          continue;
        }
      }
      if (!aiTouched && (target.closest?.(AI_RESPONSE_SELECTOR) || target.querySelector?.(AI_RESPONSE_SELECTOR))) {
        aiTouched = true;
      }
      if (!userMsgTouched && (target.closest?.(USER_MESSAGE_SELECTOR) || target.querySelector?.(USER_MESSAGE_SELECTOR))) {
        userMsgTouched = true;
      }
      if (aiTouched && userMsgTouched) break;
    }
    if (aiTouched) {
      lastAiMutationAt = Date.now();
      if (store.getAllAnnotations().length > 0) {
        scheduleRender();
      }
    }
    if (userMsgTouched) {
      scheduleBubbleEnhance();
    }
  }

  function onStorageUpdate(e) {
    if (!mounted || !enabled || !store || !e?.key) return;
    if (e.key === `agZhAnnotations:${store.getConversationId()}`) {
      store.reloadFromStorage?.();
      renderAll();
    }
  }

  function start() {
    if (mounted || !isDesktopTopWindow() || !store) return;
    mounted = true;
    try {
      const savedMode = window.localStorage?.getItem(QUOTE_MODE_STORAGE_KEY);
      if (savedMode === 'none' || savedMode === 'anchor' || savedMode === 'full') {
        quoteMode = savedMode;
      }
    } catch {}
    ensureHostInfrastructure();
    lastConvId = extractConversationId();
    store.switchConversation(lastConvId);
    renderAll();

    document.addEventListener('mousemove', onDocMouseMove, true);
    document.addEventListener('mouseup', onDocMouseUp, true);
    document.addEventListener('click', onDocClick, true);
    document.addEventListener('pointerdown', onDocPointerDown, true);
    document.addEventListener('keydown', onDocKeyDown, true);
    document.addEventListener('beforeinput', onDocMainUserInput, true);
    document.addEventListener('paste', onDocMainUserInput, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('storage', onStorageUpdate);
    window.addEventListener('focus', onWindowFocus);

    if (typeof setInterval === 'function') {
      maintenanceTimer = setInterval(() => {
        if (!mounted) return;
        syncConversation();
        syncThemeClass();
        if (enabled && store.getAllAnnotations().length > 0) {
          renderInlineSlots();
          if (editingId) {
            const pr = getChatPaneRect();
            const geoKey = `${Math.round(pr.left)}:${Math.round(pr.right)}:${Math.round(pr.width)}:${Math.round(pr.height)}`;
            if (geoKey !== lastPaneGeoKey) positionEditorPopover();
          }
          renderDock();
        } else {
          positionDockAboveComposer();
          syncComposerSendState();
        }
        if (enabled) {
          enhanceSentAnnotationBubbles();
        }
      }, 1200);
    }
  }

  function setEnabled(next) {
    enabled = Boolean(next);
    if (!enabled) {
      clearPostVoiceGuard();
      lastCleanVoiceBaseline = null;
      stopVoiceInput({ immediate: true, keepEditorDetached: true });
      clearMainComposerVoiceMask();
      finishCurrentEditing({ immediateStopVoice: true });
      panelOpen = false;
      clearHoveredBlock();
      hideSelButton();
      clearComposerSendState();
      restoreSentAnnotationBubbles();
    }
    renderAll();
  }

  function setLang(nextLang) {
    if (nextLang !== 'zh' && nextLang !== 'en') return;
    if (nextLang === lang) return;
    lang = nextLang;
    editorRenderedId = null;
    renderAll();
  }

  function cleanup() {
    mounted = false;
    pendingBlockClickDown = null;
    clearPostVoiceGuard();
    lastCleanVoiceBaseline = null;
    stopVoiceInput({ immediate: true, keepEditorDetached: true });
    clearMainComposerVoiceMask();
    finishCurrentEditing({ immediateStopVoice: true });
    clearPaneReserve();
    clearHoveredBlock();
    hideSelButton();
    clearComposerSendState();
    restoreSentAnnotationBubbles();
    if (hoverLeaveTimer) clearTimeout(hoverLeaveTimer);
    if (sendingLockTimer) clearTimeout(sendingLockTimer);
    if (bulkUndoHideTimer) clearTimeout(bulkUndoHideTimer);
    if (toastTimer) clearTimeout(toastTimer);
    if (flashTimer) clearTimeout(flashTimer);
    if (submitRetryTimer) clearTimeout(submitRetryTimer);
    if (submitConfirmTimer) clearTimeout(submitConfirmTimer);
    submitRetryTimer = null;
    submitConfirmTimer = null;
    if (bubbleEnhanceTimer) {
      clearTimeout(bubbleEnhanceTimer);
      bubbleEnhanceTimer = null;
    }
    if (maintenanceTimer) clearInterval(maintenanceTimer);
    lastDockRenderKey = '';
    lastInjectedPayload = '';
    lastInjectedExtraText = '';
    lastInjectedConvId = null;
    lastInjectedSnapshot = null;
    injectedAttachmentIds.clear();
    injectedAttachmentsConvId = null;
    injectedAttachmentsInputEl = null;
    if (renderRaf) {
      try {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(renderRaf);
        else clearTimeout(renderRaf);
      } catch {}
    }
    for (const t of inputUndoDebounceTimers.values()) clearTimeout(t);
    inputUndoDebounceTimers.clear();

    document.removeEventListener('mousemove', onDocMouseMove, true);
    document.removeEventListener('mouseup', onDocMouseUp, true);
    document.removeEventListener('click', onDocClick, true);
    document.removeEventListener('pointerdown', onDocPointerDown, true);
    document.removeEventListener('keydown', onDocKeyDown, true);
    document.removeEventListener('beforeinput', onDocMainUserInput, true);
    document.removeEventListener('paste', onDocMainUserInput, true);
    window.removeEventListener('resize', onViewportChange);
    window.removeEventListener('scroll', onViewportChange, true);
    window.removeEventListener('storage', onStorageUpdate);
    window.removeEventListener('focus', onWindowFocus);

    for (const host of blockSlots.values()) {
      try {
        host.remove();
      } catch {}
    }
    blockSlots.clear();
    blockSlotRenderKeys.clear();
    releaseAllAttachments();

    try {
      document
        .querySelectorAll(
          '[data-ag-annot-marked="1"], [data-ag-annot-hover="1"], [data-ag-annot-active="1"], [data-ag-annot-flash="1"]'
        )
        .forEach((el) => {
          el.removeAttribute('data-ag-annot-marked');
          el.removeAttribute('data-ag-annot-hover');
          el.removeAttribute('data-ag-annot-active');
          el.removeAttribute('data-ag-annot-flash');
        });
      document.documentElement?.removeAttribute('data-ag-annot-dark');
      styleEl?.remove();
      overlayHost?.remove();
      editorHost?.remove();
    } catch {}
    styleEl = null;
    overlayHost = null;
    overlayShadow = null;
    editorHost = null;
    editorRenderedId = null;
    editorAnchorBlockKey = null;
  }

  return {
    start,
    setEnabled,
    setLang,
    syncTheme: syncThemeClass,
    syncConversation,
    onDomMutations,
    cleanup,
    getStore: () => store,
    triggerSendWithAnnotations,
    locateBlock,
    openBlockEditor,
    setQuoteMode: (nextMode) => {
      quoteMode = nextMode === 'anchor' || nextMode === 'full' ? nextMode : 'none';
      quoteMenuOpen = false;
      store?.clearAllNoteQuoteModes?.();
      try {
        window.localStorage?.setItem(QUOTE_MODE_STORAGE_KEY, quoteMode);
      } catch {}
      lastInjectedPayload = '';
      lastInjectedExtraText = '';
      lastInjectedConvId = null;
      lastInjectedSnapshot = null;
      renderAll();
    },
  };
}
