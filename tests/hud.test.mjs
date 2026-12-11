import assert from 'node:assert/strict';
import test from 'node:test';
import { createDesktopHudController } from '../src/runtime/hud.js';

function createHudTestEnv({ protocol = 'http:', pathname = '/c/conv-abc-123' } = {}) {
  const listeners = new Map();
  class FakeEl {
    constructor(tag = 'div') {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.attrs = new Map();
      this.style = {};
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
      this.classListSet = new Set();
      this._innerHTML = '';
      this.textContent = '';
      this.value = '';
      this.listeners = new Map();
      this.classList = {
        add: (...cls) => cls.forEach((c) => this.classListSet.add(c)),
        remove: (...cls) => cls.forEach((c) => this.classListSet.delete(c)),
        toggle: (c, force) => {
          const on = force === undefined ? !this.classListSet.has(c) : Boolean(force);
          if (on) this.classListSet.add(c);
          else this.classListSet.delete(c);
          return on;
        },
        contains: (c) => this.classListSet.has(c),
      };
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    }
    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }
    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child, ref) {
      child.parentElement = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
      }
      this.parentElement = null;
      this.isConnected = false;
    }
    get firstChild() {
      return this.children[0] || null;
    }
    get lastElementChild() {
      return this.children[this.children.length - 1] || null;
    }
    getBoundingClientRect() {
      return { left: 400, right: 560, top: 680, bottom: 707, width: 160, height: 27 };
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    }
    dispatchEvent(evt) {
      const list = this.listeners.get(evt?.type) || [];
      for (const fn of list) fn(evt);
      return true;
    }
    focus() {
      this.focused = true;
    }
    setSelectionRange() {}
    closest(sel) {
      let cur = this;
      while (cur) {
        if (sel.includes('conversation-view') && cur.getAttribute('data-testid') === 'conversation-view') return cur;
        if (sel.includes('side-panel-composer') && cur.getAttribute('data-side-panel-composer') !== null) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    attachShadow() {
      const shadow = new FakeEl('shadow-root');
      shadow.host = this;
      // 模拟最小 Shadow DOM 查询
      Object.defineProperty(shadow, 'innerHTML', {
        get: () => shadow._innerHTML,
        set: (val) => {
          shadow._innerHTML = String(val);
          shadow._nodes = {};
          if (val.includes('class="pill"')) {
            const root = new FakeEl('div');
            const pill = new FakeEl('button');
            shadow._nodes['.root'] = root;
            shadow._nodes['.pill'] = pill;
          }
          if (val.includes('class="overlay-box popover"')) {
            const root = new FakeEl('div');
            const pop = new FakeEl('div');
            pop.classList.add('popover');
            pop.offsetWidth = 456;
            pop.offsetHeight = 240;
            pop._controls = [];
            Object.defineProperty(pop, 'innerHTML', {
              get: () => pop._innerHTML,
              set: (html) => {
                pop._innerHTML = String(html);
                pop._controls = [];
                for (const action of ['budget-edit', 'budget-save', 'budget-cancel', 'budget-clear', 'scope-month', 'scope-today']) {
                  if (html.includes(`data-action="${action}"`)) {
                    const btn = new FakeEl('button');
                    btn.setAttribute('data-action', action);
                    pop._controls.push(btn);
                  }
                }
                for (const field of ['limit', 'baseline']) {
                  const re = new RegExp(`data-field="${field}"[^>]*value="([^"]*)"`);
                  const m = html.match(re);
                  if (m) {
                    const inp = new FakeEl('input');
                    inp.setAttribute('data-field', field);
                    inp.value = m[1];
                    pop._controls.push(inp);
                  }
                }
              },
            });
            pop.querySelector = (s) =>
              pop._controls.find(
                (el) =>
                  (el.getAttribute('data-action') && s.includes(`data-action="${el.getAttribute('data-action')}"`)) ||
                  (el.getAttribute('data-field') && s.includes(`data-field="${el.getAttribute('data-field')}"`))
              ) || null;
            const toast = new FakeEl('div');
            toast._buttons = [];
            Object.defineProperty(toast, 'innerHTML', {
              get: () => toast._innerHTML,
              set: (html) => {
                toast._innerHTML = String(html);
                toast._buttons = [];
                if (html.includes('data-action="fill"')) {
                  const fillBtn = new FakeEl('button');
                  fillBtn.setAttribute('data-action', 'fill');
                  toast._buttons.push(fillBtn);
                }
                if (html.includes('data-action="dismiss"')) {
                  const dismissBtn = new FakeEl('button');
                  dismissBtn.setAttribute('data-action', 'dismiss');
                  toast._buttons.push(dismissBtn);
                }
              },
            });
            toast.querySelector = (s) =>
              toast._buttons.find((b) => s.includes(b.getAttribute('data-action'))) || null;
            toast.querySelectorAll = (s) =>
              toast._buttons.filter((b) => s.includes(b.getAttribute('data-action')));
            shadow._nodes['.root'] = root;
            shadow._nodes['.popover'] = pop;
            shadow._nodes['.toast'] = toast;
          }
        },
      });
      shadow.querySelector = (sel) => {
        if (!shadow._nodes) return null;
        if (sel === '.popover.is-open') return shadow._nodes['.popover']?.classList.contains('is-open') ? shadow._nodes['.popover'] : null;
        if (sel === '.toast.is-open') return shadow._nodes['.toast']?.classList.contains('is-open') ? shadow._nodes['.toast'] : null;
        return shadow._nodes[sel] || null;
      };
      this.shadowRoot = shadow;
      return shadow;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const c of n.children) {
          if (sel === '.agy-composer-footer' && c.classList.contains('agy-composer-footer')) out.push(c);
          if (sel === 'button' && c.tagName === 'BUTTON') out.push(c);
          if (sel.includes('data-ag-hud-host') && c.getAttribute('data-ag-hud-host') === '1') out.push(c);
          if (sel.includes('data-ag-hud-overlay') && c.getAttribute('data-ag-hud-overlay') === '1') out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      if (sel.includes('textarea')) {
        const findTa = (n) => {
          for (const c of n.children) {
            if (c.tagName === 'TEXTAREA') return c;
            const hit = findTa(c);
            if (hit) return hit;
          }
          return null;
        };
        return findTa(this);
      }
      return this.querySelectorAll(sel)[0] || null;
    }
  }

  const body = new FakeEl('body');
  const convView = new FakeEl('div');
  convView.setAttribute('data-testid', 'conversation-view');
  convView.setAttribute('data-cascade-id', 'conv-abc-123');

  const composerWrap = new FakeEl('div');
  const textarea = new FakeEl('textarea');
  const footer = new FakeEl('div');
  footer.classList.add('agy-composer-footer');
  const leftGroup = new FakeEl('div');
  const modelBtn = new FakeEl('button');
  modelBtn.setAttribute('aria-label', 'Select model, current: Gemini 4 Neon High');
  leftGroup.appendChild(modelBtn);
  const rightGroup = new FakeEl('div');
  const sendBtn = new FakeEl('button');
  rightGroup.appendChild(sendBtn);
  footer.appendChild(leftGroup);
  footer.appendChild(rightGroup);
  composerWrap.appendChild(textarea);
  composerWrap.appendChild(footer);
  convView.appendChild(composerWrap);
  body.appendChild(convView);

  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener(t, fn) {
      if (!listeners.has(t)) listeners.set(t, []);
      listeners.get(t).push(fn);
    },
    removeEventListener(t, fn) {
      const list = listeners.get(t);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
  };
  win.top = win;
  win.self = win;

  const doc = {
    body,
    createElement: (tag) => new FakeEl(tag),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    querySelector: (sel) => body.querySelector(sel),
    addEventListener: win.addEventListener,
    removeEventListener: win.removeEventListener,
  };

  return { win, doc, location: { protocol, hostname: '127.0.0.1', pathname }, textarea, rightGroup, body, convView };
}

test('样稿 C 液态玻璃极简岛：挂载、读取会话上下文、75%/90% 压缩提醒、一键填入 /compact 与完整清理', () => {
  const env = createHudTestEnv();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocation = globalThis.location;
  const prevInputEvent = globalThis.InputEvent;
  const prevHTMLTextArea = globalThis.HTMLTextAreaElement;

  globalThis.window = env.win;
  globalThis.document = env.doc;
  globalThis.location = env.location;
  globalThis.InputEvent = class FakeInputEvent {
    constructor(type, init) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  globalThis.HTMLTextAreaElement = { prototype: {} };

  let hud = null;
  try {
    hud = createDesktopHudController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
    });
    hud.start();

    // 1. 挂载到输入框底栏右侧按钮组最前面
    assert.equal(env.rightGroup.children.length, 2);
    const hostEl = env.rightGroup.children[0];
    assert.equal(hostEl.getAttribute('data-ag-hud-host'), '1');

    // 2. 读取页面上下文（会话 ID + 模型名）
    const ctx = hud.readPageContext();
    assert.equal(ctx.conversationId, 'conv-abc-123');
    assert.equal(ctx.activeModelName, 'Gemini 4 Neon High');
    assert.equal(ctx.hasComposer, true);

    // 3. 推送 81% 上下文数据 → 自动展示温和压缩提醒
    hud.update({
      version: 1,
      updatedAtMs: Date.now(),
      conversationId: 'conv-abc-123',
      isGenerating: false,
      context: {
        status: 'ready',
        usedTokens: 162400,
        maxTokens: 200000,
        usagePct: 81,
        modelName: 'Gemini 4 Neon',
        tokens: { uncachedIn: 18600, cachedIn: 139200, output: 3400, thinking: 1200 },
        cacheHitRatePct: 88,
        lastActivityMs: Date.now() - 60000,
        justCompacted: false,
        compactAdvice: { level: 'warn', shouldNotify: true },
      },
      quota: {
        status: 'ready',
        stale: false,
        updatedAtMs: Date.now(),
        headlinePct: 84,
        activePoolId: 'gemini',
        pools: [
          {
            id: 'gemini',
            title: 'Gemini',
            active: true,
            fiveHour: { pct: 84, resetAtMs: Date.now() + 3600000, resetText: '1h 0m' },
            weekly: { pct: 92, resetAtMs: Date.now() + 86400000, resetText: '1d 0h' },
          },
        ],
      },
    });

    const overlayHost = env.doc.querySelectorAll('[data-ag-hud-overlay="1"]')[0];
    assert.ok(overlayHost);
    const toast = overlayHost.shadowRoot.querySelector('.toast');
    assert.equal(toast.classList.contains('is-open'), true);
    assert.match(toast.innerHTML, /建议压缩上下文/);

    // 4. 点击「一键填入 /compact」写入输入框且不触发发送
    const fillBtn = toast.querySelector('[data-action="fill"]');
    assert.ok(fillBtn);
    fillBtn.onclick({ stopPropagation() {} });
    assert.equal(env.textarea.value, '/compact');
    assert.equal(env.textarea.focused, true);

    // 5. 点掉 warn 提醒后不再重复弹窗，但升至 94% critical 会再次弹出紧急提醒
    const dismissBtn = toast.querySelector('[data-action="dismiss"]');
    dismissBtn.onclick({ stopPropagation() {} });
    assert.equal(toast.classList.contains('is-open'), false);

    hud.update({
      version: 1,
      updatedAtMs: Date.now(),
      conversationId: 'conv-abc-123',
      isGenerating: false,
      context: {
        status: 'ready',
        usedTokens: 188000,
        maxTokens: 200000,
        usagePct: 94,
        modelName: 'Gemini 4 Neon',
        tokens: { uncachedIn: 46000, cachedIn: 135800, output: 4200, thinking: 2100 },
        cacheHitRatePct: 75,
        lastActivityMs: Date.now() - 10000,
        justCompacted: false,
        compactAdvice: { level: 'critical', shouldNotify: true },
      },
      quota: { status: 'ready', stale: false, updatedAtMs: Date.now(), headlinePct: 12, activePoolId: 'gemini', pools: [] },
    });
    assert.equal(toast.classList.contains('is-open'), true);
    assert.match(toast.innerHTML, /建议立即压缩/);

    // 6. 关闭开关立刻隐藏，cleanup 彻底移除 DOM
    hud.setEnabled(false);
    assert.equal(hostEl.style.display, 'none');
    assert.equal(toast.classList.contains('is-open'), false);

    hud.cleanup();
    assert.equal(env.rightGroup.children.length, 1);
    assert.equal(env.doc.querySelectorAll('[data-ag-hud-overlay="1"]').length, 0);
  } finally {
    hud?.cleanup();
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.location = prevLocation;
    globalThis.InputEvent = prevInputEvent;
    globalThis.HTMLTextAreaElement = prevHTMLTextArea;
  }
});

test('样稿 C 守卫：有草稿绝不覆盖、跨会话旧快照不串扰、错误 docToken 拒收、非回环域名绝不挂载', () => {
  const env = createHudTestEnv();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocation = globalThis.location;
  const prevInputEvent = globalThis.InputEvent;
  const prevHTMLTextArea = globalThis.HTMLTextAreaElement;

  globalThis.window = env.win;
  globalThis.document = env.doc;
  globalThis.location = env.location;
  globalThis.InputEvent = class FakeInputEvent {
    constructor(type, init) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  globalThis.HTMLTextAreaElement = { prototype: {} };

  let hud = null;
  try {
    hud = createDesktopHudController({ detectDarkTheme: () => false, getLang: () => 'zh', isEnabled: true });
    hud.start();
    const { docToken } = hud.readPageContext();
    assert.ok(docToken && docToken.startsWith('hud-'));

    const warnSnap = {
      version: 1,
      updatedAtMs: Date.now(),
      conversationId: 'conv-abc-123',
      isGenerating: false,
      context: {
        status: 'ready',
        usedTokens: 162400,
        maxTokens: 200000,
        usagePct: 81,
        modelName: 'Gemini 4 Neon',
        tokens: { uncachedIn: 18600, cachedIn: 139200, output: 3400, thinking: 1200 },
        cacheHitRatePct: 88,
        lastActivityMs: Date.now(),
        justCompacted: false,
        compactAdvice: { level: 'warn', shouldNotify: true },
      },
      quota: { status: 'ready', stale: false, updatedAtMs: Date.now(), headlinePct: 84, activePoolId: 'gemini', pools: [] },
    };

    // 1. 错误 docToken 必须拒收
    assert.equal(hud.update(warnSnap, 'wrong-token'), false);
    const overlayHost = env.doc.querySelectorAll('[data-ag-hud-overlay="1"]')[0];
    const toast = overlayHost.shadowRoot.querySelector('.toast');
    assert.equal(toast.classList.contains('is-open'), false);

    // 2. 正确 docToken 接收，但输入框已有未发送草稿时绝不覆盖草稿
    assert.equal(hud.update(warnSnap, docToken), true);
    assert.equal(toast.classList.contains('is-open'), true);
    env.textarea.value = '正在写一半的重要需求草稿';
    toast.querySelector('[data-action="fill"]').onclick({ stopPropagation() {} });
    assert.equal(env.textarea.value, '正在写一半的重要需求草稿');

    // 3. 切换到会话 B 后，再收到会话 A 的旧快照不得显示 A 的压缩提醒
    env.convView.setAttribute('data-cascade-id', 'conv-new-999');
    env.location.pathname = '/c/conv-new-999';
    hud.update(warnSnap, docToken);
    assert.equal(toast.classList.contains('is-open'), false);
    hud.cleanup();

    // 4. 非回环外部域名绝不挂载
    globalThis.location = { protocol: 'https:', hostname: 'evil.example', pathname: '/c/conv-abc-123' };
    const extHud = createDesktopHudController({ detectDarkTheme: () => false, getLang: () => 'zh', isEnabled: true });
    extHud.start();
    assert.equal(env.rightGroup.children.length, 1);
    extHud.cleanup();
  } finally {
    hud?.cleanup();
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.location = prevLocation;
    globalThis.InputEvent = prevInputEvent;
    globalThis.HTMLTextAreaElement = prevHTMLTextArea;
  }
});

test('AppWatcher 守卫：桌面目标导航到白名单外时立即撤回 mainTargets 推送资格，并校验来源进程归属', async () => {
  const { AppWatcher, isTrustedDesktopUiOrigin } = await import('../src/daemon/cdp-client.mjs');
  const { APP_DESKTOP } = await import('../src/daemon/apps.mjs');
  const watcher = new AppWatcher(APP_DESKTOP, { mainFingerprint: 'fp', swarmFingerprint: 'sfp' }, () => ({ entries: [], hash: 'h' }));
  watcher.activePort = 9222;
  watcher.injectedFingerprints.set('t-1', 'fp:h');
  watcher.mainTargets.set('t-1', { wsUrl: 'ws://127.0.0.1:9222/devtools/page/t-1', url: 'https://127.0.0.1:54534/' });

  await watcher.handleTarget({ id: 't-1', type: 'page', url: 'https://evil.example/phish' });
  assert.equal(watcher.mainTargets.has('t-1'), false);
  assert.equal(watcher.injectedFingerprints.has('t-1'), false);

  const procTable = [
    { pid: 100, ppid: 1, command: '/Applications/Antigravity.app/Contents/MacOS/Antigravity' },
    { pid: 101, ppid: 100, command: '/Applications/Antigravity.app/Contents/Resources/language_server' },
    { pid: 999, ppid: 1, command: 'python3 -m http.server 3000' },
  ];
  assert.equal(
    isTrustedDesktopUiOrigin('https://127.0.0.1:54534/c/abc', 100, { listeningPids: [101], processTable: procTable }),
    true
  );
  assert.equal(
    isTrustedDesktopUiOrigin('http://127.0.0.1:3000/', 100, { listeningPids: [999], processTable: procTable }),
    false
  );
});

test('磁吸锚点与预览光圈：HUD 挂载/隐藏/卸载时准确触发 onAnchorChange，并切换 is-snap-target', () => {
  const env = createHudTestEnv();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocation = globalThis.location;
  globalThis.window = env.win;
  globalThis.document = env.doc;
  globalThis.location = env.location;

  const anchorEvents = [];
  let hud = null;
  try {
    hud = createDesktopHudController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      onAnchorChange: (el) => anchorEvents.push(el),
    });
    hud.start();
    const hostEl = hud.getHostElement();
    assert.ok(hostEl);
    assert.equal(anchorEvents.at(-1), hostEl);

    // 磁吸接近时点亮预览光圈，离开时关闭
    hud.setSnapPreview(true);
    assert.equal(hostEl.shadowRoot.querySelector('.pill').classList.contains('is-snap-target'), true);
    hud.setSnapPreview(false);
    assert.equal(hostEl.shadowRoot.querySelector('.pill').classList.contains('is-snap-target'), false);

    // 隐藏 HUD 时通知锚点变为 null（让停靠中的中英胶囊安全退回右下角悬浮），并告知后台跳过无谓轮询
    hud.setEnabled(false);
    assert.equal(hud.getHostElement(), null);
    assert.equal(anchorEvents.at(-1), null);
    assert.equal(hud.readPageContext().hudEnabled, false);

    hud.setEnabled(true);
    assert.equal(hud.getHostElement(), hostEl);
    assert.equal(anchorEvents.at(-1), hostEl);
    assert.equal(hud.readPageContext().hudEnabled, true);

    // 底栏虽留在 DOM 但被隐藏（宽高为 0）时，锚点同样回退为 null，避免停靠按钮随底栏隐身
    const footerEl = env.doc.querySelector('.agy-composer-footer');
    const origRect = footerEl.getBoundingClientRect;
    footerEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 });
    assert.equal(hud.getHostElement(), null);
    footerEl.getBoundingClientRect = origRect;
    assert.equal(hud.getHostElement(), hostEl);
  } finally {
    hud?.cleanup();
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.location = prevLocation;
  }
});

test('API Key 模式看板与纯点击零晃动交互：悬停不弹出、点击直接定位展示、右环显示今日花费、预算编辑不被刷新覆盖', () => {
  const env = createHudTestEnv();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevLocation = globalThis.location;
  globalThis.window = env.win;
  globalThis.document = env.doc;
  globalThis.location = env.location;

  let hud = null;
  try {
    hud = createDesktopHudController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
    });
    hud.start();

    const hostEl = hud.getHostElement();
    const pillBtn = hostEl.shadowRoot.querySelector('.pill');
    const overlayHost = env.doc.querySelectorAll('[data-ag-hud-overlay="1"]')[0];
    const pop = overlayHost.shadowRoot.querySelector('.popover');
    // 样式中不得包含会触发宽度重算晃动的 scale(0.975)
    assert.ok(!overlayHost.shadowRoot.innerHTML.includes('scale(0.975)'));

    const apiSnap = {
      version: 1,
      updatedAtMs: Date.now(),
      conversationId: 'conv-abc-123',
      isGenerating: false,
      context: {
        status: 'ready',
        usedTokens: 80000,
        maxTokens: 256000,
        usagePct: 31.25,
        modelName: 'Gemini 4 Neon',
        tokens: { uncachedIn: 4000, cachedIn: 76000, output: 1200, thinking: 300 },
        cacheHitRatePct: 95,
        lastActivityMs: Date.now() - 5000,
        justCompacted: false,
        compactAdvice: { level: 'none', shouldNotify: false },
      },
      quota: {
        status: 'ready',
        stale: false,
        updatedAtMs: Date.now(),
        usingLocalApiKey: true,
        headlinePct: 0,
        activePoolId: 'gemini',
        pools: [
          {
            id: 'gemini',
            title: 'Gemini',
            active: true,
            fiveHour: { pct: 100, resetAtMs: Date.now() + 3600000, resetText: '4h 59m' },
            weekly: { pct: 0, resetAtMs: Date.now() + 86400000, resetText: '1d 19h' },
          },
        ],
      },
      apiUsage: {
        status: 'ready',
        active: true,
        updatedAtMs: Date.now(),
        current: { requests: 12, conversations: 1, uncachedIn: 200000, cachedIn: 800000, output: 12000, thinking: 4000, totalOut: 16000, totalTokens: 1016000, costUsd: 0.96, unpricedRequests: 0, cacheHitRatePct: 80 },
        today: {
          requests: 666, conversations: 3, uncachedIn: 4450000, cachedIn: 94690000, output: 568000, thinking: 388000, totalOut: 956000, totalTokens: 100096000, costUsd: 41.89, unpricedRequests: 0, cacheHitRatePct: 95.5,
          byModel: [{ model: 'Gemini 4 Neon', requests: 666, costUsd: 41.89 }],
        },
        month: { requests: 666, conversations: 3, uncachedIn: 4450000, cachedIn: 94690000, output: 568000, thinking: 388000, totalOut: 956000, totalTokens: 100096000, costUsd: 41.89, unpricedRequests: 0, cacheHitRatePct: 95.5 },
        budget: { limitUsd: null, baselineSpentUsd: 0, scope: 'month', sinceMs: null, spentUsd: 41.89, remainingUsd: null, remainingPct: null, updatedAtMs: 0, appliedRev: 0 },
      },
    };

    hud.update(apiSnap);

    // 1. API Key 模式下胶囊右环显示今日预估花费，不再显示订阅百分比
    assert.match(pillBtn.innerHTML, /\$41\.89/);
    assert.doesNotMatch(pillBtn.innerHTML, />0%</);

    // 2. 鼠标悬停不再触发弹窗（彻底告别悬停误触与左晃）
    pillBtn.dispatchEvent({ type: 'mouseenter' });
    assert.equal(pop.classList.contains('is-open'), false);

    // 3. 单击胶囊立即精准定位并展示 Google AI Studio API 面板
    pillBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(pop.classList.contains('is-open'), true);
    assert.equal(pop.style.left, `${560 - 456}px`);
    assert.match(pop.innerHTML, /Google AI Studio/);
    assert.match(pop.innerHTML, /API Key/);
    assert.match(pop.innerHTML, /https:\/\/aistudio\.google\.com\/spend/);
    assert.match(pop.innerHTML, /\$41\.89/);
    assert.match(pop.innerHTML, /谷歌订阅额度/);

    // 4. 点击设置预算展开表单；编辑期间即使后台推新快照也不得重建表单冲掉输入
    const editBtn = pop.querySelector('[data-action="budget-edit"]');
    assert.ok(editBtn);
    editBtn.onclick({ stopPropagation() {} });
    const limitInput = pop.querySelector('[data-field="limit"]');
    const baseInput = pop.querySelector('[data-field="baseline"]');
    assert.ok(limitInput && baseInput);
    limitInput.value = '100';
    baseInput.value = '8.11';

    // 后台刷新到来，输入框值必须纹丝不动
    hud.update({ ...apiSnap, updatedAtMs: Date.now() + 2000 });
    assert.equal(pop.querySelector('[data-field="limit"]').value, '100');

    // 5. 点击保存后立刻反映剩余预算 $50.00 / $100.00，并通过唯一 requestId 透传给守护进程持久化
    pop.querySelector('[data-action="budget-save"]').onclick({ stopPropagation() {} });
    assert.match(pop.innerHTML, /\$50\.00 \/ \$100\.00/);
    const pageCtx = hud.readPageContext();
    const reqId = pageCtx.budgetUpdate?.requestId;
    assert.ok(typeof reqId === 'string' && reqId.startsWith('hud-') && reqId.endsWith('-1'));
    assert.equal(pageCtx.budgetUpdate.limitUsd, 100);
    assert.equal(pageCtx.budgetUpdate.baselineSpentUsd, 8.11);
    assert.equal(pageCtx.budgetUpdate.scope, 'month');

    // 守护进程回执 appliedRequestId 后清空 pendingBudgetUpdate
    hud.update({
      ...apiSnap,
      apiUsage: {
        ...apiSnap.apiUsage,
        budget: { limitUsd: 100, baselineSpentUsd: 8.11, scope: 'month', sinceMs: null, spentUsd: 50, remainingUsd: 50, remainingPct: 50, updatedAtMs: Date.now(), appliedRequestId: reqId, failedRequestId: '', saveError: null },
      },
    });
    assert.equal(hud.readPageContext().budgetUpdate, undefined);

    // 5b. 写盘失败回执必须撤销本地乐观覆盖并明确提示保存失败
    pop.querySelector('[data-action="budget-edit"]').onclick({ stopPropagation() {} });
    pop.querySelector('[data-field="limit"]').value = '60';
    pop.querySelector('[data-action="budget-save"]').onclick({ stopPropagation() {} });
    const failReqId = hud.readPageContext().budgetUpdate?.requestId;
    assert.ok(failReqId && failReqId !== reqId);
    hud.update({
      ...apiSnap,
      apiUsage: {
        ...apiSnap.apiUsage,
        budget: { limitUsd: 100, baselineSpentUsd: 8.11, scope: 'month', sinceMs: null, spentUsd: 50, remainingUsd: 50, remainingPct: 50, updatedAtMs: Date.now(), appliedRequestId: reqId, failedRequestId: failReqId, saveError: 'write_failed' },
      },
    });
    assert.equal(hud.readPageContext().budgetUpdate, undefined);
    assert.match(pop.innerHTML, /保存失败/);
    assert.match(pop.innerHTML, /\$50\.00 \/ \$100\.00/);

    // 5b2. 客户端输入负数或坏数字（badInput 且 value 为空）时当场拦下并保留原预算与表单，不向守护进程发清空请求
    pop.querySelector('[data-action="budget-edit"]').onclick({ stopPropagation() {} });
    pop.querySelector('[data-field="limit"]').value = '-1';
    pop.querySelector('[data-action="budget-save"]').onclick({ stopPropagation() {} });
    assert.equal(hud.readPageContext().budgetUpdate, undefined);
    assert.equal(pop.querySelector('[data-field="limit"]')?.value, '-1');
    assert.match(pop.innerHTML, /有效的预算上限/);
    const badLimitInput = pop.querySelector('[data-field="limit"]');
    badLimitInput.value = '';
    badLimitInput.validity = { badInput: true };
    pop.querySelector('[data-action="budget-save"]').onclick({ stopPropagation() {} });
    assert.equal(hud.readPageContext().budgetUpdate, undefined);
    assert.match(pop.innerHTML, /有效的预算上限/);
    pop.querySelector('[data-action="budget-cancel"]').onclick({ stopPropagation() {} });
    assert.match(pop.innerHTML, /\$50\.00 \/ \$100\.00/);

    // 5b3. 存在未读出库或未定价模型时展示「部分统计」提醒
    hud.update({
      ...apiSnap,
      apiUsage: {
        ...apiSnap.apiUsage,
        incomplete: true,
        readFailures: 2,
      },
    });
    assert.match(pop.innerHTML, /部分统计/);
    assert.match(pop.innerHTML, /2 个对话库暂未读出/);

    // 5b4. 剩余预算低于 15% 时胶囊边框变红（is-budget-crit）且卡片内亮出醒目红色预警条
    hud.update({
      ...apiSnap,
      apiUsage: {
        ...apiSnap.apiUsage,
        budget: { limitUsd: 50, baselineSpentUsd: 0, scope: 'month', sinceMs: null, spentUsd: 45, remainingUsd: 5, remainingPct: 10, updatedAtMs: Date.now(), appliedRequestId: '', failedRequestId: '', saveError: null },
      },
    });
    assert.equal(pillBtn.classList.contains('is-budget-crit'), true);
    assert.match(pop.innerHTML, /api-card is-crit/);
    assert.match(pop.innerHTML, /接近预算上限/);

    // 5c. 切换会话后，迟到的旧会话快照绝不得把 A 的「本对话 $0.96」串显示到 B
    env.convView.setAttribute('data-cascade-id', 'conv-new-b');
    env.location.pathname = '/c/conv-new-b';
    hud.update(apiSnap);
    assert.doesNotMatch(pop.innerHTML, /\$0\.96/);
    assert.match(pop.innerHTML, /本对话<\/span><span class="val">\$0\.00/);

    // 5d. SQLite 不可用时，右环显示 API -- 且看板绝不误报 $0.00
    hud.update({
      ...apiSnap,
      conversationId: 'conv-new-b',
      apiUsage: {
        ...apiSnap.apiUsage,
        status: 'unavailable',
        current: { ...apiSnap.apiUsage.current, costUsd: null },
        today: { ...apiSnap.apiUsage.today, costUsd: null },
        month: { ...apiSnap.apiUsage.month, costUsd: null },
        budget: { ...apiSnap.apiUsage.budget, spentUsd: null, remainingUsd: null, remainingPct: null },
      },
    });
    assert.match(pillBtn.innerHTML, /API --/);
    assert.match(pop.innerHTML, /统计暂不可用/);
    assert.doesNotMatch(pop.innerHTML, /\$0\.00/);

    // 5e. 切回谷歌订阅额度（apiUsage.active === false）时，即使今日曾用过 API，胶囊与总览卡均自动恢复原订阅额度视图
    hud.update({
      ...apiSnap,
      conversationId: 'conv-new-b',
      quota: { ...apiSnap.quota, usingLocalApiKey: false, headlinePct: 66 },
      apiUsage: { ...apiSnap.apiUsage, active: false },
    });
    assert.match(pillBtn.innerHTML, /66%/);
    assert.match(pop.innerHTML, /谷歌剩余额度/);
    assert.doesNotMatch(pop.innerHTML, /Google AI Studio/);

    // 6. 再次点击胶囊关闭面板
    pillBtn.dispatchEvent({ type: 'click', stopPropagation() {} });
    assert.equal(pop.classList.contains('is-open'), false);
  } finally {
    hud?.cleanup();
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.location = prevLocation;
  }
});
