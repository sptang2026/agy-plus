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
  const NON_MAIN_COMPOSER_SELECTOR =
    '[data-side-panel-composer], [data-testid="side-question-tab-content"], [data-testid="subagent-tab-composer"], [data-testid="voice-dock-composer"]';
  const AI_RESPONSE_SELECTOR =
    '[data-testid="planner-response-text"], [data-testid="agent-response"] [data-markdown-root], [data-message-author-role="assistant"]';
  const BLOCK_TAG_SELECTOR = 'p, li, h1, h2, h3, h4, h5, h6, blockquote, pre, tr';
  const INTERACTIVE_CLICK_SELECTOR =
    'a, button, input, textarea, select, option, summary, label, [role="button"], [role="link"], [contenteditable="true"], [data-ag-zh-ui="1"]';

  let enabled = isEnabled !== false;
  let lang = typeof getLang === 'function' ? getLang() : 'zh';
  const QUOTE_MODE_STORAGE_KEY = 'agZhAnnotQuoteMode';
  let mounted = false;
  let panelOpen = false;
  let quoteMenuOpen = false;
  let quoteMode = 'none'; // 'none'(默认仅发批注) | 'anchor'(精简定位) | 'full'(完整原文)
  let editingId = null;
  let hoveredBlockEl = null;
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
  let maintenanceTimer = null;
  let renderRaf = null;
  let lastDockRenderKey = '';
  let lastInjectedPayload = '';
  let lastInjectedConvId = null;
  let lastInjectedSnapshot = null;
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
  const noteAttachments = new Map(); // noteId -> Array<{ attId, file, name, isImage, previewUrl }>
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
      const label = `${btn.getAttribute?.('aria-label') || ''} ${btn.getAttribute?.('title') || ''}`;
      if (/(?:voice|mic|microphone|attach|upload|model|permission|mode|语音|麦克风|附件|模型|权限|模式)/i.test(label)) {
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
          fileInput.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        } catch {}
      }
      if (inputEl) {
        const pasteEv = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(pasteEv, 'clipboardData', { value: dt });
        inputEl.dispatchEvent(pasteEv);
        return true;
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
    for (const list of stashedUndoAttachments.values()) {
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
        stashedUndoAttachments.set(id, list);
        noteAttachments.delete(id);
      }
    }
  }

  function restoreStashedUndoAttachments() {
    for (const [id, list] of stashedUndoAttachments.entries()) {
      if (!noteAttachments.has(id)) {
        noteAttachments.set(id, list);
      } else {
        revokeAttachmentList(list);
      }
    }
    stashedUndoAttachments.clear();
  }

  function releaseNoteAttachments(noteId) {
    const list = noteAttachments.get(noteId);
    if (!list) return;
    revokeAttachmentList(list);
    noteAttachments.delete(noteId);
  }

  function releaseAllAttachments() {
    for (const noteId of Array.from(noteAttachments.keys())) {
      releaseNoteAttachments(noteId);
    }
    releaseStashedUndoAttachments();
  }

  function addFilesToNote(noteId, fileList) {
    if (!store || !noteId || !fileList || fileList.length === 0) return 0;
    const list = noteAttachments.get(noteId) || [];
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
      list.push({
        attId: `att-${attSeq}`,
        file,
        name: file.name || (isImage ? `image-${attSeq}.png` : `file-${attSeq}`),
        isImage,
        previewUrl,
      });
      added += 1;
    }
    if (added > 0) {
      noteAttachments.set(noteId, list);
      store.setAttachmentNames?.(
        noteId,
        list.map((a) => a.name)
      );
    }
    return added;
  }

  function removeAttachmentFromNote(noteId, attId) {
    const list = noteAttachments.get(noteId);
    if (!list) return false;
    const idx = list.findIndex((a) => a.attId === attId);
    if (idx < 0) return false;
    const [removed] = list.splice(idx, 1);
    if (removed?.previewUrl) {
      try {
        URL.revokeObjectURL(removed.previewUrl);
      } catch {}
    }
    if (list.length === 0) noteAttachments.delete(noteId);
    else noteAttachments.set(noteId, list);
    store?.setAttachmentNames?.(
      noteId,
      list.map((a) => a.name)
    );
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

  function findAnnotatableBlockFromTarget(node) {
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
    return elToBlockMeta.has(container) ? container : null;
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
        animation: agAnnotPopIn 0.18s cubic-bezier(0.22, 1, 0.36, 1);
        transition: border-color 0.15s ease, box-shadow 0.15s ease !important;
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
        from { opacity: 0; transform: translateX(14px) scale(0.99); }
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
        if (hoveredBlockEl) {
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
    if (hoveredBlockEl) {
      try {
        hoveredBlockEl.removeAttribute('data-ag-annot-hover');
      } catch {}
      hoveredBlockEl = null;
    }
    const hoverBtn = overlayShadow?.querySelector('.hover-btn');
    if (hoverBtn) hoverBtn.classList.remove('is-open');
  }

  function scheduleClearHover() {
    if (hoverLeaveTimer) clearTimeout(hoverLeaveTimer);
    hoverLeaveTimer = setTimeout(() => {
      if (!hoveringHoverBtn) clearHoveredBlock();
    }, 180);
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
      return;
    }
    hoverBtn.textContent = lang === 'zh' ? '＋ 批注' : '+ Note';
    const btnW = lang === 'zh' ? 72 : 68;
    const btnH = 26;
    // 贴在蓝框右下角外沿，并严格限定在对话区右边界以内，避免被右侧浏览器/预览面板遮挡
    const maxLeft = Math.max(paneRect.left + 8, paneRect.right - btnW - 8);
    let left = Math.min(maxLeft, rect.right - btnW + 2);
    if (left < paneRect.left + 8) left = paneRect.left + 8;
    let top = rect.bottom + 2;
    if (top + btnH > window.innerHeight - 10) {
      top = Math.max(8, rect.bottom - btnH - 2);
    }
    hoverBtn.style.left = `${Math.round(left)}px`;
    hoverBtn.style.top = `${Math.round(top)}px`;
    hoverBtn.classList.add('is-open');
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

  function finishCurrentEditing() {
    if (!editingId || !store) return;
    const prevId = editingId;
    editingId = null;
    editorRenderedId = null;
    editorAnchorBlockKey = null;
    clearEditUndoTimer(prevId);
    store.finalizeEdit(prevId);
    if (editorHost) {
      editorHost.classList.remove('is-open');
      editorHost.innerHTML = '';
    }
    clearPaneReserve();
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
    if (list.length === 0) return '';
    return list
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
    attContainer.querySelectorAll('[data-action="remove-att"]').forEach((btn) => {
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (removeAttachmentFromNote(noteId, btn.getAttribute('data-att-id'))) {
          refreshEditorAttachmentsUI(noteId);
          const deleteBtn = editorHost.querySelector('[data-action="delete-note"]');
          const curNote = store?.getById?.(noteId);
          const hasContent =
            Boolean(curNote?.comment?.trim()) ||
            (Array.isArray(curNote?.attachmentNames) && curNote.attachmentNames.length > 0);
          if (deleteBtn) deleteBtn.disabled = !hasContent;
          renderDock();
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
      <select class="${className}${quotedCls}" data-ag-zh-ui="1" data-action="note-quote-mode" data-note-id="${escapeHtml(note.id)}" title="${isZh ? '单独设置这条批注的发送方式（默认仅发批注）' : 'Per-note send format'}">
        <option value="none"${eff === 'none' ? ' selected' : ''}>${isZh ? '仅发批注' : 'Note only'}</option>
        <option value="anchor"${eff === 'anchor' ? ' selected' : ''}>${isZh ? '精简定位' : 'Short anchor'}</option>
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
    const fileInput = editorHost.querySelector('.ag-annot-file-input');
    const modeSelect = editorHost.querySelector('[data-action="note-quote-mode"]');

    if (modeSelect) {
      modeSelect.addEventListener('change', (e) => {
        e.stopPropagation();
        const nextMode = modeSelect.value;
        store.setNoteQuoteMode?.(noteId, nextMode);
        modeSelect.classList.toggle('is-quoted', nextMode !== 'none');
        lastInjectedPayload = '';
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
      finishCurrentEditing();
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
    editingId = note.id;
    clearHoveredBlock();
    renderInlineSlots();
    renderEditorPopover(true);
    renderDock();
  }

  function openSelectionEditor(target) {
    if (!enabled || !store || !target || !target.quote) return;
    syncConversation();
    if (editingId) finishCurrentEditing();
    const note = store.createDraft({
      blockKey: target.blockKey,
      orderTuple: [target.respIdx, target.blockIdx, target.selectionOffset || 0],
      quote: target.quote,
      isSelection: true,
      comment: '',
    });
    if (!note) return;
    cancelBulkUndoWindow();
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
    if (editingId && editingId !== noteId) finishCurrentEditing();
    cancelBulkUndoWindow();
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
      return;
    }

    const isZh = lang === 'zh';
    const inputEl = findComposerEditableInput();
    const hasDraft = ready.length > 0 ? Boolean(readComposerDraftText(inputEl)) : false;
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
          id: 'none',
          label: isZh ? '仅发批注' : 'Notes only',
          desc: isZh ? '只发你的批注，自动分段不带原文' : 'Send your notes cleanly without quotes',
        },
        {
          id: 'anchor',
          label: isZh ? '精简定位' : 'Short anchor',
          desc: isZh ? '带极短首尾坐标，省上下文又精准' : 'Short start/end anchor for exact targeting',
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
        lastInjectedConvId = null;
        lastInjectedSnapshot = null;
        renderAll();
      });
    });
    dockBar.querySelector('[data-action="clear-all"]')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (editingId) finishCurrentEditing();
      const res = store.clearAll();
      panelOpen = false;
      quoteMenuOpen = false;
      if (res.canUndoBulk) {
        stashAttachmentsForBulkUndo();
        scheduleBulkUndoWindow();
      } else {
        releaseAllAttachments();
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
    finishCurrentEditing();

    const expectedConvId = extractConversationId();
    if (store.getConversationId() !== expectedConvId) {
      syncConversation();
      return false;
    }

    const ready = store.getReadyAnnotations();
    if (ready.length === 0) return false;

    const inputEl = findComposerEditableInput();
    if (!inputEl || !inputEl.isConnected) return false;
    const extraText = readComposerDraftText(inputEl);
    const currentSnapshot = ready.map((n) => ({ id: n.id, updatedAt: n.updatedAt }));
    const isRetryingInjected =
      Boolean(lastInjectedPayload) &&
      lastInjectedConvId === expectedConvId &&
      extraText === lastInjectedPayload.trim();

    const payload = isRetryingInjected
      ? lastInjectedPayload
      : store.buildSendPayload(extraText, lang, { quoteMode });
    const sentSnapshot =
      isRetryingInjected && Array.isArray(lastInjectedSnapshot) ? lastInjectedSnapshot : currentSnapshot;
    if (!payload) return false;

    sendingLock = true;
    if (sendingLockTimer) clearTimeout(sendingLockTimer);
    sendingLockTimer = setTimeout(() => {
      sendingLock = false;
    }, 900);

    // 收集本次待发批注挂着的所有真实图片/文件，一并挂载到原生对话框
    const filesToAttach = [];
    for (const n of ready) {
      const attList = noteAttachments.get(n.id);
      if (attList && attList.length > 0) {
        for (const item of attList) {
          if (item.file) filesToAttach.push(item.file);
        }
      }
    }

    if (submitRetryTimer) {
      clearTimeout(submitRetryTimer);
      submitRetryTimer = null;
    }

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

      const sendBtn = findComposerSendButton();
      if (sendBtn && !sendBtn.disabled && sendBtn.getAttribute?.('aria-disabled') !== 'true') {
        sendBtn.click();
        for (const item of sentSnapshot) {
          const cur = store.getById(item.id);
          if (cur && cur.updatedAt === item.updatedAt) {
            releaseNoteAttachments(item.id);
          }
        }
        store.markSentAndClear(sentSnapshot);
        lastInjectedPayload = '';
        lastInjectedConvId = null;
        lastInjectedSnapshot = null;
        panelOpen = false;
        quoteMenuOpen = false;
        lastDockRenderKey = '';
        renderAll();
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
        attachFilesToComposer(filesToAttach, inputEl);
      }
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
      // 当主输入框已有草稿且为 Lexical 富文本时，先全选并让选区变更同步 1 帧再覆盖粘贴，
      // 彻底避免 Lexical 把合并内容追加到旧草稿后面造成顺序颠倒和重复
      if (isRichEditable && extraText.length > 0) {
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
    const target = e.target;
    if (target?.closest?.('[data-ag-zh-ui="1"]')) return;
    const blockEl = findAnnotatableBlockFromTarget(target);
    if (blockEl === hoveredBlockEl) {
      if (blockEl) positionHoverButtonForBlock(blockEl);
      return;
    }
    if (hoverLeaveTimer) clearTimeout(hoverLeaveTimer);
    if (hoveredBlockEl) {
      try {
        hoveredBlockEl.removeAttribute('data-ag-annot-hover');
      } catch {}
    }
    hoveredBlockEl = blockEl;
    if (hoveredBlockEl) {
      hoveredBlockEl.setAttribute('data-ag-annot-hover', '1');
      positionHoverButtonForBlock(hoveredBlockEl);
    } else {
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
        const maxLeft = Math.max(paneRect.left + 8, paneRect.right - btnW - 8);
        const left = Math.max(paneRect.left + 8, Math.min(maxLeft, rect.left + rect.width / 2 - btnW / 2));
        let top = rect.top - 34;
        if (top < 8) top = Math.min(window.innerHeight - 36, rect.bottom + 8);
        selBtn.style.left = `${Math.round(left)}px`;
        selBtn.style.top = `${Math.round(top)}px`;
        selBtn.classList.add('is-open');
      }
    }, 10);
  }

  function onDocClick(e) {
    if (!enabled || !store) return;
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

    const selText = String(window.getSelection?.()?.toString() || '').trim();
    if (selText.length >= 2) return;

    if (target?.closest?.(INTERACTIVE_CLICK_SELECTOR)) return;

    if (isStreamingActive()) return;
    const blockEl = findAnnotatableBlockFromTarget(target);
    if (!blockEl) return;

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
    // 只有点击编辑浮窗外部时才自动保存并收起；点击浮窗内部任意位置绝不关掉
    if (editingId && editorHost && !path.includes(editorHost) && !editorHost.contains?.(e.target)) {
      // 若点击的是另一个可批注段落或槽位，由对应的 click 处理接棒切换，避免先关后闪
      if (e.target?.closest?.(`[${SLOT_ATTR}="1"]`)) return;
      finishCurrentEditing();
      renderAll();
    }
  }

  function onDocKeyDown(e) {
    if (!enabled || !store || sendingLock) return;
    // 如果焦点在我们的批注编辑器里，绝不干预
    if (editorHost && (e.target === editorHost || editorHost.contains?.(e.target))) return;
    if (e.key !== 'Enter' || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    const inputEl = findComposerEditableInput();
    if (!inputEl) return;
    const target = e.target;
    if (target !== inputEl && !inputEl.contains?.(target)) return;
    syncConversation();
    if (store.getReadyAnnotations().length === 0) return;

    e.preventDefault();
    e.stopPropagation();
    triggerSendWithAnnotations();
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
      if (editingId) {
        finishCurrentEditing();
      }
      cancelBulkUndoWindow();
      releaseAllAttachments();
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
  }

  function isOwnUiNode(node) {
    if (!node || node.nodeType !== 1) return false;
    return node.getAttribute?.('data-ag-zh-ui') === '1' || Boolean(node.closest?.('[data-ag-zh-ui="1"]'));
  }

  function onDomMutations(mutations) {
    if (!mounted || !enabled || !store || !Array.isArray(mutations)) return;
    let aiTouched = false;
    for (const m of mutations) {
      const target = m.target?.nodeType === 1 ? m.target : m.target?.parentElement;
      if (!target || target.closest?.('[data-ag-zh-ui="1"]')) continue;
      if (m.type === 'childList') {
        const changedNodes = [...(m.addedNodes || []), ...(m.removedNodes || [])];
        if (changedNodes.length > 0 && changedNodes.every((n) => isOwnUiNode(n))) {
          continue;
        }
      }
      if (target.closest?.(AI_RESPONSE_SELECTOR) || target.querySelector?.(AI_RESPONSE_SELECTOR)) {
        aiTouched = true;
        break;
      }
    }
    if (aiTouched) {
      lastAiMutationAt = Date.now();
      if (store.getAllAnnotations().length > 0) {
        scheduleRender();
      }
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
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    window.addEventListener('storage', onStorageUpdate);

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
        }
      }, 1200);
    }
  }

  function setEnabled(next) {
    enabled = Boolean(next);
    if (!enabled) {
      finishCurrentEditing();
      panelOpen = false;
      clearHoveredBlock();
      hideSelButton();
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
    finishCurrentEditing();
    clearPaneReserve();
    clearHoveredBlock();
    hideSelButton();
    if (hoverLeaveTimer) clearTimeout(hoverLeaveTimer);
    if (sendingLockTimer) clearTimeout(sendingLockTimer);
    if (bulkUndoHideTimer) clearTimeout(bulkUndoHideTimer);
    if (toastTimer) clearTimeout(toastTimer);
    if (flashTimer) clearTimeout(flashTimer);
    if (submitRetryTimer) clearTimeout(submitRetryTimer);
    if (maintenanceTimer) clearInterval(maintenanceTimer);
    lastDockRenderKey = '';
    lastInjectedPayload = '';
    lastInjectedConvId = null;
    lastInjectedSnapshot = null;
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
    window.removeEventListener('resize', onViewportChange);
    window.removeEventListener('scroll', onViewportChange, true);
    window.removeEventListener('storage', onStorageUpdate);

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
      lastInjectedConvId = null;
      lastInjectedSnapshot = null;
      renderAll();
    },
  };
}
