import assert from 'node:assert/strict';
import test from 'node:test';
import { createAnnotationStore } from '../src/runtime/annotator-core.js';
import { createDesktopAnnotatorController } from '../src/runtime/annotator.js';

function createAnnotatorDomEnv({ convId = 'conv-annot-1' } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const storageMap = new Map();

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
      this.listeners = new Map();
      this._textContent = '';
      this._innerHTML = '';
      this.value = '';
      this.disabled = false;
      this.type = '';
      this.scrolledIntoView = false;
      this.clickedCount = 0;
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

    get textContent() {
      if (this.children.length > 0 && !this._textContent) {
        return this.children.map((c) => c.textContent).join('');
      }
      return this._textContent;
    }

    set textContent(v) {
      this._textContent = String(v ?? '');
    }

    get innerText() {
      return this.textContent;
    }

    setAttribute(k, v) {
      this.attrs.set(k, String(v));
    }

    getAttribute(k) {
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }

    removeAttribute(k) {
      this.attrs.delete(k);
    }

    appendChild(child) {
      if (child.parentElement) child.remove();
      child.parentElement = this;
      child.isConnected = true;
      this.children.push(child);
      return child;
    }

    after(node) {
      if (!this.parentElement) return;
      if (node.parentElement) node.remove();
      const idx = this.parentElement.children.indexOf(this);
      node.parentElement = this.parentElement;
      node.isConnected = true;
      this.parentElement.children.splice(idx + 1, 0, node);
    }

    get nextSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx >= 0 ? this.parentElement.children[idx + 1] || null : null;
    }

    get lastElementChild() {
      return this.children[this.children.length - 1] || null;
    }

    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
      }
      this.parentElement = null;
      this.isConnected = false;
    }

    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }

    matches(sel) {
      return sel.split(',').some((part) => {
        const s = part.trim();
        if (!s) return false;
        if (s.includes(' ')) {
          const parts = s.split(/\s+/);
          const leaf = parts[parts.length - 1];
          if (!this.matches(leaf)) return false;
          let anc = this.parentElement;
          const parentSel = parts.slice(0, -1).join(' ');
          while (anc) {
            if (anc.matches(parentSel)) return true;
            anc = anc.parentElement;
          }
          return false;
        }
        if (s === '.agy-composer-footer') return this.classList.contains('agy-composer-footer');
        if (s.startsWith('[') && s.endsWith(']')) {
          const inner = s.slice(1, -1);
          const eq = inner.indexOf('=');
          if (eq === -1) return this.attrs.has(inner);
          const key = inner.slice(0, eq).trim();
          const val = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
          return this.getAttribute(key) === val;
        }
        if (s.includes('[data-testid="conversation-view"]')) {
          return this.getAttribute('data-testid') === 'conversation-view' && this.attrs.has('data-cascade-id');
        }
        if (/^[a-z0-9]+$/i.test(s)) return this.tagName === s.toUpperCase();
        if (s === 'textarea:not([disabled])') return this.tagName === 'TEXTAREA' && !this.disabled;
        if (s.startsWith('.')) return this.classList.contains(s.slice(1));
        return false;
      });
    }

    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }

    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (child.matches(sel)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }

    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }

    getBoundingClientRect() {
      return { left: 120, right: 620, top: 200, bottom: 260, width: 500, height: 60 };
    }

    scrollIntoView() {
      this.scrolledIntoView = true;
    }

    focus() {
      this.focused = true;
    }

    setSelectionRange() {}

    click() {
      this.clickedCount += 1;
      this.dispatchEvent({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} });
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }

    removeEventListener(type, fn) {
      const arr = this.listeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    }

    dispatchEvent(evt) {
      const arr = this.listeners.get(evt?.type) || [];
      for (const fn of [...arr]) fn(evt);
      return true;
    }

    attachShadow() {
      const sr = new FakeEl('shadow-root');
      sr.host = this;
      Object.defineProperty(sr, 'innerHTML', {
        get: () => sr._innerHTML,
        set: (val) => {
          sr._innerHTML = String(val);
          sr._nodes = {};
          if (val.includes('class="ov-root"')) {
            const ovRoot = new FakeEl('div');
            ovRoot.classList.add('ov-root');
            const hoverBtn = new FakeEl('button');
            hoverBtn.classList.add('hover-btn');
            const selBtn = new FakeEl('button');
            selBtn.classList.add('sel-btn');
            const dockWrap = new FakeEl('div');
            dockWrap.classList.add('dock-wrap');
            const panelCard = new FakeEl('div');
            panelCard.classList.add('panel-card');
            const dockBar = new FakeEl('div');
            dockBar.classList.add('dock-bar');
            sr._nodes['.ov-root'] = ovRoot;
            sr._nodes['.hover-btn'] = hoverBtn;
            sr._nodes['.sel-btn'] = selBtn;
            sr._nodes['.dock-wrap'] = dockWrap;
            sr._nodes['.panel-card'] = panelCard;
            sr._nodes['.dock-bar'] = dockBar;
          }
          if (val.includes('class="slot-root"')) {
            const slotRoot = new FakeEl('div');
            slotRoot.classList.add('slot-root');
            sr._nodes['.slot-root'] = slotRoot;
          }
        },
      });
      sr.querySelector = (s) => sr._nodes?.[s] || null;
      this.shadowRoot = sr;
      return sr;
    }
  }

  const head = new FakeEl('head');
  const body = new FakeEl('body');
  const htmlEl = new FakeEl('html');
  htmlEl.appendChild(head);
  htmlEl.appendChild(body);

  const convView = new FakeEl('div');
  convView.setAttribute('data-testid', 'conversation-view');
  convView.setAttribute('data-cascade-id', convId);
  body.appendChild(convView);

  const resp = new FakeEl('div');
  resp.setAttribute('data-testid', 'planner-response-text');
  const p1 = new FakeEl('p');
  p1.textContent = '第一段：这是需要完整保留的长说明内容，包含所有关键细节。';
  const p2 = new FakeEl('p');
  p2.textContent = '第二段：关于发布节奏与灰度范围的具体建议。';
  resp.appendChild(p1);
  resp.appendChild(p2);
  convView.appendChild(resp);

  const composerWrap = new FakeEl('div');
  const textarea = new FakeEl('textarea');
  const footer = new FakeEl('div');
  footer.classList.add('agy-composer-footer');
  const rightGroup = new FakeEl('div');
  const sendBtn = new FakeEl('button');
  sendBtn.setAttribute('aria-label', 'Send message');
  sendBtn.disabled = true;
  rightGroup.appendChild(sendBtn);
  footer.appendChild(rightGroup);
  composerWrap.appendChild(textarea);
  composerWrap.appendChild(footer);
  convView.appendChild(composerWrap);

  // 当写入文本时模拟真实应用激活发送按钮
  textarea.addEventListener('input', () => {
    sendBtn.disabled = !textarea.value.trim();
  });

  const fakeDocument = {
    head,
    body,
    documentElement: htmlEl,
    createElement: (tag) => new FakeEl(tag),
    querySelectorAll: (sel) => htmlEl.querySelectorAll(sel),
    querySelector: (sel) => htmlEl.querySelector(sel),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const arr = docListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    dispatchEvent: (evt) => {
      for (const fn of [...(docListeners.get(evt.type) || [])]) fn(evt);
    },
  };

  const fakeWindow = {
    location: { protocol: 'http:', hostname: '127.0.0.1', pathname: `/c/${convId}` },
    innerWidth: 1200,
    innerHeight: 800,
    localStorage: {
      getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
      setItem: (k, v) => storageMap.set(k, String(v)),
      removeItem: (k) => storageMap.delete(k),
    },
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const arr = winListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    getSelection: () => ({ isCollapsed: true, toString: () => '' }),
  };
  fakeWindow.top = fakeWindow;
  fakeWindow.self = fakeWindow;

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    InputEvent: globalThis.InputEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };

  globalThis.window = fakeWindow;
  globalThis.document = fakeDocument;
  globalThis.location = fakeWindow.location;
  globalThis.InputEvent = class FakeInputEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  globalThis.KeyboardEvent = class FakeKeyboardEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  globalThis.HTMLTextAreaElement = { prototype: {} };
  globalThis.HTMLInputElement = { prototype: {} };
  globalThis.requestAnimationFrame = (cb) => {
    cb();
    return 1;
  };
  globalThis.cancelAnimationFrame = () => {};

  const restore = () => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  };

  return {
    convView,
    p1,
    p2,
    resp,
    textarea,
    sendBtn,
    body,
    head,
    fakeDocument,
    fakeWindow,
    FakeEl,
    storageMap,
    restore,
  };
}

test('点击段落原地挂载零遮挡槽位，自动保存且空输入框可直接发送', () => {
  const env = createAnnotatorDomEnv();
  let ctrl = null;
  try {
    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: () =>
        createAnnotationStore({
          readStorage: (k) => env.storageMap.get(k) ?? null,
          writeStorage: (k, v) => env.storageMap.set(k, v),
          removeStorage: (k) => env.storageMap.delete(k),
        }),
    });
    ctrl.start();

    // 1. 打开第一段批注：段落亮起蓝框 + 独立 Light DOM 液态磨砂浮窗打开
    ctrl.openBlockEditor(env.p1);
    assert.equal(env.p1.getAttribute('data-ag-annot-marked'), '1');
    assert.equal(env.p1.getAttribute('data-ag-annot-active'), '1');
    const editorPop = env.body.querySelector('[data-ag-annot-editor="1"]');
    assert.ok(editorPop && editorPop.classList.contains('is-open'));

    // 2. 模拟实时自动保存（不点保存按钮）并检查段落下方挂出零遮挡精致微条
    const store = ctrl.getStore();
    const draft = store.getAllAnnotations()[0];
    assert.ok(draft);
    store.updateComment(draft.id, '这里请补充一个具体时间节点', { recordUndo: true });
    assert.equal(store.getReadyAnnotations().length, 1);

    // 3. 主输入框留空，触发发送 -> 默认按「仅发批注」直接写入并点击原版发送按钮
    assert.equal(env.textarea.value, '');
    assert.equal(env.sendBtn.disabled, true);
    const sent = ctrl.triggerSendWithAnnotations();
    assert.equal(sent, true);
    assert.equal(env.sendBtn.clickedCount, 1);
    assert.equal(env.textarea.value, '这里请补充一个具体时间节点');

    // 4. 发送后清空待发队列与编辑弹框，原段落下方保留「已发」历史留痕微条
    assert.equal(store.getReadyAnnotations().length, 0);
    assert.equal(store.getSentAnnotations().length, 1);
    assert.equal(env.p1.nextSibling?.getAttribute?.('data-ag-annot-slot'), '1');
    assert.match(env.p1.nextSibling?.shadowRoot?.querySelector('.slot-root')?.innerHTML || '', /note-strip is-sent/);
    assert.equal(editorPop.classList.contains('is-open'), false);
  } finally {
    ctrl?.cleanup();
    env.restore();
  }
});

test('主输入框有额外观点时，按 Enter 自动把批注与观点合并发送', () => {
  const env = createAnnotatorDomEnv();
  let ctrl = null;
  try {
    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => true,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: () =>
        createAnnotationStore({
          readStorage: (k) => env.storageMap.get(k) ?? null,
          writeStorage: (k, v) => env.storageMap.set(k, v),
          removeStorage: (k) => env.storageMap.delete(k),
        }),
    });
    ctrl.start();

    ctrl.openBlockEditor(env.p2);
    const store = ctrl.getStore();
    const note = store.getAllAnnotations()[0];
    store.updateComment(note.id, '灰度先放 10% 用户');

    env.textarea.value = '整体方向没问题，按这两点改完就能发版。';
    let prevented = false;
    env.fakeDocument.dispatchEvent({
      type: 'keydown',
      key: 'Enter',
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      isComposing: false,
      target: env.textarea,
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {},
    });

    assert.equal(prevented, true);
    assert.equal(env.sendBtn.clickedCount, 1);
    assert.equal(
      env.textarea.value,
      '灰度先放 10% 用户\n\n整体方向没问题，按这两点改完就能发版。',
      '批注必须排在底部输入框额外文字之前'
    );
  } finally {
    ctrl?.cleanup();
    env.restore();
  }
});

test('定位原文、关闭功能开关与 cleanup 均无残留 DOM 节点', () => {
  const env = createAnnotatorDomEnv();
  let ctrl = null;
  try {
    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: () =>
        createAnnotationStore({
          readStorage: (k) => env.storageMap.get(k) ?? null,
          writeStorage: (k, v) => env.storageMap.set(k, v),
          removeStorage: (k) => env.storageMap.delete(k),
        }),
    });
    ctrl.start();

    ctrl.openBlockEditor(env.p1);
    const note = ctrl.getStore().getAllAnnotations()[0];
    ctrl.getStore().updateComment(note.id, '记一条测试批注');

    assert.equal(ctrl.locateBlock(note.blockKey), true);
    assert.equal(env.p1.scrolledIntoView, true);

    // 关闭开关后隐藏行内槽位和高亮
    ctrl.setEnabled(false);
    assert.equal(env.p1.getAttribute('data-ag-annot-marked'), null);
    assert.equal(env.body.querySelectorAll('[data-ag-annot-slot="1"]').length, 0);

    // cleanup 后彻底移除 style、overlay 与 Light DOM 编辑浮窗
    ctrl.cleanup();
    assert.equal(env.head.querySelectorAll('[data-ag-annot-style="1"]').length, 0);
    assert.equal(env.body.querySelectorAll('[data-ag-annot-overlay="1"]').length, 0);
    assert.equal(env.body.querySelectorAll('[data-ag-annot-editor="1"]').length, 0);
  } finally {
    ctrl?.cleanup();
    env.restore();
  }
});

test('守卫：点击磨砂批注浮窗内部绝不会误关批注，按键事件不冒泡抢焦点', () => {
  const env = createAnnotatorDomEnv({ convId: 'conv-focus-guard' });
  let ctrl = null;
  try {
    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: () =>
        createAnnotationStore({
          readStorage: (k) => env.storageMap.get(k) ?? null,
          writeStorage: (k, v) => env.storageMap.set(k, v),
          removeStorage: (k) => env.storageMap.delete(k),
        }),
    });
    ctrl.start();

    ctrl.openBlockEditor(env.p1);
    const editorPop = env.body.querySelector('[data-ag-annot-editor="1"]');
    assert.ok(editorPop && editorPop.classList.contains('is-open'));

    // 模拟用户在磨砂浮窗内部点击（pointerdown），浮窗必须保持打开且草稿未被销毁
    env.fakeDocument.dispatchEvent({
      type: 'pointerdown',
      button: 0,
      target: editorPop,
      composedPath: () => [editorPop, env.body],
      preventDefault() {},
      stopPropagation() {},
    });
    assert.equal(editorPop.classList.contains('is-open'), true, '点击浮窗内部绝不能关闭批注');
    assert.equal(ctrl.getStore().getAllAnnotations().length, 1);

    // 验证 editorPop 自身对 keydown 调用 stopPropagation，阻止事件冒泡到宿主页面被抢焦点
    let stopped = false;
    editorPop.dispatchEvent({
      type: 'keydown',
      key: 'a',
      target: editorPop,
      stopPropagation() {
        stopped = true;
      },
    });
    assert.equal(stopped, true, '批注浮窗内的键盘事件必须阻止冒泡到宿主');
  } finally {
    ctrl?.cleanup();
    env.restore();
  }
});

test('守卫：兼容标准 agent-response + data-markdown-root 容器并自动去重嵌套', () => {
  const env = createAnnotatorDomEnv({ convId: 'conv-agent-resp' });
  let ctrl = null;
  try {
    const agentResp = new env.FakeEl('div');
    agentResp.setAttribute('data-testid', 'agent-response');
    const mdRoot = new env.FakeEl('div');
    mdRoot.setAttribute('data-markdown-root', '');
    const pNew = new env.FakeEl('p');
    pNew.textContent = '这是标准 Agent 对话正文里的段落';
    mdRoot.appendChild(pNew);
    agentResp.appendChild(mdRoot);
    env.convView.appendChild(agentResp);

    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: () =>
        createAnnotationStore({
          readStorage: (k) => env.storageMap.get(k) ?? null,
          writeStorage: (k, v) => env.storageMap.set(k, v),
          removeStorage: (k) => env.storageMap.delete(k),
        }),
    });
    ctrl.start();

    ctrl.openBlockEditor(pNew);
    assert.equal(pNew.getAttribute('data-ag-annot-marked'), '1');
    const draft = ctrl.getStore().getAllAnnotations()[0];
    assert.ok(draft);
    assert.equal(draft.quote, '这是标准 Agent 对话正文里的段落');
  } finally {
    ctrl?.cleanup();
    env.restore();
  }
});

test('守卫：刚切换会话立即按 Enter 绝不把旧会话批注串发到新会话', () => {
  const env = createAnnotatorDomEnv({ convId: 'conv-a' });
  let ctrl = null;
  try {
    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: () =>
        createAnnotationStore({
          readStorage: (k) => env.storageMap.get(k) ?? null,
          writeStorage: (k, v) => env.storageMap.set(k, v),
          removeStorage: (k) => env.storageMap.delete(k),
        }),
    });
    ctrl.start();

    ctrl.openBlockEditor(env.p1);
    const noteA = ctrl.getStore().getAllAnnotations()[0];
    ctrl.getStore().updateComment(noteA.id, '这是会话 A 的批注');

    // 模拟用户瞬间切换到会话 B（尚未触发 1.2s 定时器）并在 B 中输入文字按 Enter
    env.convView.setAttribute('data-cascade-id', 'conv-b');
    env.fakeWindow.location.pathname = '/c/conv-b';
    env.textarea.value = '会话 B 自己的正常消息';

    let prevented = false;
    env.fakeDocument.dispatchEvent({
      type: 'keydown',
      key: 'Enter',
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      isComposing: false,
      target: env.textarea,
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {},
    });

    assert.equal(prevented, false, '会话 B 无批注，应直接放行原版 Enter');
    assert.equal(env.sendBtn.clickedCount, 0);
    assert.equal(env.textarea.value, '会话 B 自己的正常消息');

    // 会话 A 的持久化批注必须完整保留未被误清
    const savedA = JSON.parse(env.storageMap.get('agZhAnnotations:conv-a') || '[]');
    assert.equal(savedA.length, 1);
    assert.equal(savedA[0].comment, '这是会话 A 的批注');
  } finally {
    ctrl?.cleanup();
    env.restore();
  }
});

test('守卫：原版发送按钮持续禁用（发送失败）时绝不清空批注与持久化草稿', async () => {
  const env = createAnnotatorDomEnv({ convId: 'conv-fail-send' });
  let ctrl = null;
  try {
    // 强制发送按钮一直保持禁用，模拟框架拒绝提交
    Object.defineProperty(env.sendBtn, 'disabled', {
      get: () => true,
      set: () => {},
      configurable: true,
    });

    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: () =>
        createAnnotationStore({
          readStorage: (k) => env.storageMap.get(k) ?? null,
          writeStorage: (k, v) => env.storageMap.set(k, v),
          removeStorage: (k) => env.storageMap.delete(k),
        }),
    });
    ctrl.start();

    ctrl.openBlockEditor(env.p1);
    const note = ctrl.getStore().getAllAnnotations()[0];
    ctrl.getStore().updateComment(note.id, '这条批注绝不能在发送失败时丢失');

    ctrl.triggerSendWithAnnotations();
    // 等待 6 次 35ms 重试结束
    await new Promise((r) => setTimeout(r, 320));

    assert.equal(env.sendBtn.clickedCount, 0);
    assert.equal(ctrl.getStore().getReadyAnnotations().length, 1);
    const persisted = JSON.parse(env.storageMap.get('agZhAnnotations:conv-fail-send') || '[]');
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].comment, '这条批注绝不能在发送失败时丢失');
  } finally {
    ctrl?.cleanup();
    env.restore();
  }
});

test('守卫：在禁用发送按钮区域按右键或中键绝不误触发发送', () => {
  const env = createAnnotatorDomEnv({ convId: 'conv-right-click' });
  let ctrl = null;
  try {
    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: () =>
        createAnnotationStore({
          readStorage: (k) => env.storageMap.get(k) ?? null,
          writeStorage: (k, v) => env.storageMap.set(k, v),
          removeStorage: (k) => env.storageMap.delete(k),
        }),
    });
    ctrl.start();

    ctrl.openBlockEditor(env.p1);
    const note = ctrl.getStore().getAllAnnotations()[0];
    ctrl.getStore().updateComment(note.id, '右键按下不能发出去');

    for (const button of [1, 2]) {
      env.fakeDocument.dispatchEvent({
        type: 'pointerdown',
        button,
        isPrimary: true,
        clientX: 200,
        clientY: 220,
        target: env.sendBtn,
        composedPath: () => [env.sendBtn],
        preventDefault() {},
        stopPropagation() {},
      });
    }

    assert.equal(env.sendBtn.clickedCount, 0);
    assert.equal(ctrl.getStore().getReadyAnnotations().length, 1);
  } finally {
    ctrl?.cleanup();
    env.restore();
  }
});

test('守卫：同一表格多行批注槽位稳定排列，不会互相重排或触发 onDomMutations 死循环', () => {
  const env = createAnnotatorDomEnv({ convId: 'conv-table-rows' });
  let ctrl = null;
  try {
    const table = new env.FakeEl('table');
    const tbody = new env.FakeEl('tbody');
    const tr1 = new env.FakeEl('tr');
    tr1.textContent = '表格第一行数据';
    const tr2 = new env.FakeEl('tr');
    tr2.textContent = '表格第二行数据';
    tbody.appendChild(tr1);
    tbody.appendChild(tr2);
    table.appendChild(tbody);
    env.resp.appendChild(table);

    let afterMoves = 0;
    const origAfter = table.after.bind(table);
    table.after = (node) => {
      afterMoves += 1;
      return origAfter(node);
    };

    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: () =>
        createAnnotationStore({
          readStorage: (k) => env.storageMap.get(k) ?? null,
          writeStorage: (k, v) => env.storageMap.set(k, v),
          removeStorage: (k) => env.storageMap.delete(k),
        }),
    });
    ctrl.start();

    ctrl.openBlockEditor(tr1);
    const n1 = ctrl.getStore().getAllAnnotations()[0];
    ctrl.getStore().updateComment(n1.id, '第一行意见');

    ctrl.openBlockEditor(tr2);
    const n2 = ctrl.getStore().getAllAnnotations().find((n) => n.id !== n1.id);
    ctrl.getStore().updateComment(n2.id, '第二行意见');
    // 模拟点击浮窗外部收起，触发两行批注微条全部渲染挂载
    env.fakeDocument.dispatchEvent({
      type: 'pointerdown',
      button: 0,
      target: env.body,
      composedPath: () => [env.body],
      preventDefault() {},
      stopPropagation() {},
    });

    const movesAfterInit = afterMoves;
    const slots = env.resp.children.filter((c) => c.getAttribute('data-ag-annot-slot') === '1');
    assert.equal(slots.length, 2, '两行批注槽应稳定挂在表格之后');

    // 模拟自身槽位插入引发的 childList mutation，绝不能再次引发重排或 scheduleRender
    ctrl.onDomMutations([
      {
        type: 'childList',
        target: env.resp,
        addedNodes: slots,
        removedNodes: [],
      },
    ]);
    assert.equal(afterMoves, movesAfterInit, '不应再次移动表格后的批注槽');
  } finally {
    ctrl?.cleanup();
    env.restore();
  }
});

test('守卫：发送按钮先禁用后恢复再重试，绝不重复拼接同一批注', async () => {
  const env = createAnnotatorDomEnv({ convId: 'conv-retry-dedup' });
  let ctrl = null;
  let forceDisabled = true;
  try {
    Object.defineProperty(env.sendBtn, 'disabled', {
      get: () => forceDisabled,
      set: () => {},
      configurable: true,
    });

    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: () =>
        createAnnotationStore({
          readStorage: (k) => env.storageMap.get(k) ?? null,
          writeStorage: (k, v) => env.storageMap.set(k, v),
          removeStorage: (k) => env.storageMap.delete(k),
        }),
    });
    ctrl.start();

    ctrl.openBlockEditor(env.p1);
    const note = ctrl.getStore().getAllAnnotations()[0];
    ctrl.getStore().updateComment(note.id, '只应出现一次的批注');

    ctrl.triggerSendWithAnnotations();
    await new Promise((r) => setTimeout(r, 320));
    assert.equal(env.sendBtn.clickedCount, 0);

    // 发送按钮恢复可用后再次重试发送
    forceDisabled = false;
    ctrl.triggerSendWithAnnotations();
    assert.equal(env.sendBtn.clickedCount, 1);
    const occurrences = env.textarea.value.match(/只应出现一次的批注/g) || [];
    assert.equal(occurrences.length, 1, '重试发送不得把批注重复拼成两份');
    assert.equal(ctrl.getStore().getReadyAnnotations().length, 0);
  } finally {
    ctrl?.cleanup();
    env.restore();
  }
});

test('守卫：异步提交帧期间新增的批注不会被旧提交快照误删', () => {
  const env = createAnnotatorDomEnv({ convId: 'conv-async-edit' });
  let ctrl = null;
  const queuedFrames = [];
  try {
    globalThis.requestAnimationFrame = (cb) => {
      queuedFrames.push(cb);
      return queuedFrames.length;
    };

    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: () =>
        createAnnotationStore({
          readStorage: (k) => env.storageMap.get(k) ?? null,
          writeStorage: (k, v) => env.storageMap.set(k, v),
          removeStorage: (k) => env.storageMap.delete(k),
        }),
    });
    ctrl.start();

    ctrl.openBlockEditor(env.p1);
    const note1 = ctrl.getStore().getAllAnnotations()[0];
    ctrl.getStore().updateComment(note1.id, '第一条旧批注');

    // 触发发送（挂在下一帧）
    queuedFrames.length = 0;
    ctrl.triggerSendWithAnnotations();

    // 在真正点击发送前，用户又给第二段新写了一条批注
    const note2 = ctrl.getStore().createDraft({
      blockKey: 'r0:b1:new',
      orderTuple: [0, 1, 0],
      quote: env.p2.textContent,
      comment: '发送间隙新加的批注必须保留',
    });

    // 执行发送帧
    while (queuedFrames.length) queuedFrames.shift()();

    assert.equal(env.sendBtn.clickedCount, 1);
    const remaining = ctrl.getStore().getReadyAnnotations();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].id, note2.id);
    assert.equal(remaining[0].comment, '发送间隙新加的批注必须保留');
  } finally {
    ctrl?.cleanup();
    env.restore();
  }
});

test('守卫：悬停批注按钮贴段落右下角，编辑中打字不插入行内微条不跳位置，关闭浮窗不弹撤销', () => {
  const env = createAnnotatorDomEnv({ convId: 'conv-ux-polish' });
  let ctrl = null;
  try {
    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: () =>
        createAnnotationStore({
          readStorage: (k) => env.storageMap.get(k) ?? null,
          writeStorage: (k, v) => env.storageMap.set(k, v),
          removeStorage: (k) => env.storageMap.delete(k),
        }),
    });
    ctrl.start();

    // 1. 悬停段落时「+ 批注」按钮应定位在段落右下角（top >= rect.bottom）
    env.fakeDocument.dispatchEvent({ type: 'mousemove', target: env.p1 });
    const ovHost = env.body.querySelector('[data-ag-annot-overlay="1"]');
    const hoverBtn = ovHost.shadowRoot.querySelector('.hover-btn');
    assert.equal(hoverBtn.classList.contains('is-open'), true);
    const p1Rect = env.p1.getBoundingClientRect();
    assert.ok(
      parseInt(hoverBtn.style.top, 10) >= p1Rect.bottom,
      `悬停批注按钮应位于段落右下角，实际 top=${hoverBtn.style.top}, rect.bottom=${p1Rect.bottom}`
    );

    // 2. 先制造一条已删批注的旧 bulkUndo，再打开新段落编辑并直接关闭，绝不能在底栏冒出撤销条
    ctrl.openBlockEditor(env.p1);
    const oldNote = ctrl.getStore().getAllAnnotations()[0];
    ctrl.getStore().updateComment(oldNote.id, '旧消息批注');
    ctrl.getStore().removeAnnotation(oldNote.id);

    ctrl.openBlockEditor(env.p2);
    const editorPop = env.body.querySelector('[data-ag-annot-editor="1"]');
    const initialTop = editorPop.style.top;
    assert.ok(initialTop, '打开批注浮窗时应确定锚定位置');

    // 3. 在浮窗编辑中写入首字时，不为正在编辑的条目插入行内微条（防止段落和浮窗跳动）
    const activeNote = ctrl.getStore().getAllAnnotations()[0];
    ctrl.getStore().updateComment(activeNote.id, '第一字输入测试');
    env.fakeDocument.dispatchEvent({
      type: 'pointerdown',
      button: 0,
      target: editorPop,
      composedPath: () => [editorPop, env.body],
      preventDefault() {},
      stopPropagation() {},
    });
    assert.equal(Boolean(env.p2.nextSibling?.getAttribute?.('data-ag-annot-slot')), false, '编辑中不应在段落下方插入微条');
    assert.equal(editorPop.style.top, initialTop, '打字与编辑过程中浮窗纵向位置不得跳动');

    // 4. 点外部收起后，微条才自然挂载到段落下方，且底栏不出现撤销旧消息的按钮
    env.fakeDocument.dispatchEvent({
      type: 'pointerdown',
      button: 0,
      target: env.body,
      composedPath: () => [env.body],
      preventDefault() {},
      stopPropagation() {},
    });
    assert.equal(editorPop.classList.contains('is-open'), false);
    assert.equal(env.p2.nextSibling?.getAttribute?.('data-ag-annot-slot'), '1');
    const dockBar = ovHost.shadowRoot.querySelector('.dock-bar');
    assert.equal(dockBar.innerHTML.includes('undo-bulk'), false, '关闭批注框不应弹出撤销旧批注条');
  } finally {
    ctrl?.cleanup();
    env.restore();
  }
});

test('守卫：Lexical 异步接管 paste 并调用 preventDefault 时，绝不回退 execCommand 导致发送内容重复两份', () => {
  const env = createAnnotatorDomEnv({ convId: 'conv-lexical-paste-once' });
  let ctrl = null;
  const prevDT = globalThis.DataTransfer;
  const prevExec = env.fakeDocument.execCommand;
  try {
    // 把主输入框替换成模拟 Lexical 的 contenteditable div
    const lexicalDiv = new env.FakeEl('div');
    lexicalDiv.isContentEditable = true;
    lexicalDiv.setAttribute('data-lexical-editor', 'true');
    lexicalDiv.setAttribute('contenteditable', 'true');
    const composerWrap = env.textarea.parentElement;
    env.textarea.remove();
    composerWrap.children.unshift(lexicalDiv);
    lexicalDiv.parentElement = composerWrap;

    let pasteCalls = 0;
    let execCalls = 0;
    let pastedText = '';
    lexicalDiv.addEventListener('paste', (e) => {
      pasteCalls += 1;
      e.preventDefault();
      // 模拟 Lexical：同步 preventDefault，异步微任务才刷新 DOM（因此同步读取 textContent 仍为空）
      pastedText = e.clipboardData?.getData('text/plain') || '';
      env.sendBtn.disabled = false;
    });

    globalThis.DataTransfer = class FakeDT {
      constructor() {
        this._map = new Map();
      }
      setData(k, v) {
        this._map.set(k, String(v));
      }
      getData(k) {
        return this._map.get(k) || '';
      }
    };
    env.fakeDocument.execCommand = (cmd) => {
      if (cmd === 'insertText') execCalls += 1;
      return true;
    };

    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: () =>
        createAnnotationStore({
          readStorage: (k) => env.storageMap.get(k) ?? null,
          writeStorage: (k, v) => env.storageMap.set(k, v),
          removeStorage: (k) => env.storageMap.delete(k),
        }),
    });
    ctrl.start();

    ctrl.openBlockEditor(env.p1);
    const note = ctrl.getStore().getAllAnnotations()[0];
    ctrl.getStore().updateComment(note.id, '只发一次，绝不重复');

    const ok = ctrl.triggerSendWithAnnotations();
    assert.equal(ok, true);
    assert.equal(pasteCalls, 1, '应通过 paste 写入一次');
    assert.equal(execCalls, 0, 'paste 已被 Lexical preventDefault 接管，绝不可再调 execCommand');
    assert.equal(env.sendBtn.clickedCount, 1);
    assert.equal((pastedText.match(/只发一次，绝不重复/g) || []).length, 1);
  } finally {
    if (prevDT === undefined) delete globalThis.DataTransfer;
    else globalThis.DataTransfer = prevDT;
    env.fakeDocument.execCommand = prevExec;
    ctrl?.cleanup();
    env.restore();
  }
});

test('右侧栏停靠 + 底栏默认仅发批注 + 单条独立切定位 + Lexical 合并发送顺序与去重守卫', () => {
  const runCase = (mode, checkFn) => {
    const env = createAnnotatorDomEnv({ convId: `conv-mode-${mode}` });
    let ctrl = null;
    try {
      env.p1.textContent = '这是一段很长的原文内容，用来验证平时默认只发批注，也能单独给某条切精简定位或完整原文。';
      ctrl = createDesktopAnnotatorController({
        detectDarkTheme: () => false,
        getLang: () => 'zh',
        isEnabled: true,
        storeFactory: () =>
          createAnnotationStore({
            readStorage: (k) => env.storageMap.get(k) ?? null,
            writeStorage: (k, v) => env.storageMap.set(k, v),
            removeStorage: (k) => env.storageMap.delete(k),
          }),
      });
      ctrl.start();

      // 模拟右侧打开浏览器面板时 conversation-view 宽度缩窄为 [300..1100]（窗口总宽 1200）
      env.convView.getBoundingClientRect = () => ({
        left: 300,
        right: 1100,
        top: 48,
        bottom: 780,
        width: 800,
        height: 732,
      });

      ctrl.openBlockEditor(env.p1);
      const editorPop = env.body.querySelector('[data-ag-annot-editor="1"]');
      const popLeft = parseInt(editorPop.style.left, 10);
      const popWidth = parseInt(editorPop.style.width, 10);
      assert.equal(env.convView.getAttribute('data-ag-annot-pane-shifted'), '1', '打开批注面板时必须为正文右侧让出专属留白，做到完全不挡文字');
      assert.ok(popLeft >= 300 && popLeft + popWidth <= 1100, `批注面板必须严守对话区右边界以内，不被右侧浏览器面板遮挡 (left=${popLeft}, width=${popWidth})`);

      const note = ctrl.getStore().getAllAnnotations()[0];
      ctrl.getStore().updateComment(note.id, '突然想到一个新功能方向');
      ctrl.setQuoteMode(mode);

      const ovHost = env.body.querySelector('[data-ag-annot-overlay="1"]');
      const dockBar = ovHost.shadowRoot.querySelector('.dock-bar');
      checkFn({ ctrl, env, dockBar });
    } finally {
      ctrl?.cleanup();
      env.restore();
    }
  };

  // 1. 默认「仅发批注」，带下拉箭头且列表中「仅发批注」排第一
  runCase('none', ({ ctrl, env, dockBar }) => {
    const html = String(dockBar.innerHTML);
    assert.ok(html.includes('仅发批注'));
    assert.ok(html.includes('▾'), '模式切换按钮必须带下拉指示箭头');
    const idxNone = html.indexOf('data-quote-mode="none"');
    const idxAnchor = html.indexOf('data-quote-mode="anchor"');
    const idxFull = html.indexOf('data-quote-mode="full"');
    assert.ok(idxNone > 0 && idxNone < idxAnchor && idxAnchor < idxFull, '三档顺序应为：仅发批注 > 精简定位 > 完整原文');
    ctrl.triggerSendWithAnnotations();
    assert.equal(env.textarea.value, '突然想到一个新功能方向');
  });

  // 2. 切到「精简定位」
  runCase('anchor', ({ ctrl, env, dockBar }) => {
    assert.ok(String(dockBar.innerHTML).includes('精简定位'));
    ctrl.triggerSendWithAnnotations();
    assert.match(env.textarea.value, /定位「这是一段很长的原文内容，…精简定位或完整原文。」/);
    assert.match(env.textarea.value, /批注：突然想到一个新功能方向/);
  });

  // 3. 切到「完整原文」
  runCase('full', ({ ctrl, env, dockBar }) => {
    assert.ok(String(dockBar.innerHTML).includes('完整原文'));
    ctrl.triggerSendWithAnnotations();
    assert.match(env.textarea.value, /> 这是一段很长的原文内容，用来验证平时默认只发批注，也能单独给某条切精简定位或完整原文。/);
    assert.match(env.textarea.value, /批注：突然想到一个新功能方向/);
  });

  // 4. Lexical 主输入框已有草稿时合并发送：先同步 selectionchange 再覆盖粘贴，批注在前、草稿在后且绝不重复
  const env = createAnnotatorDomEnv({ convId: 'conv-lexical-merge-order' });
  let ctrl = null;
  const prevDT = globalThis.DataTransfer;
  try {
    const lexicalDiv = new env.FakeEl('div');
    lexicalDiv.isContentEditable = true;
    lexicalDiv.setAttribute('data-lexical-editor', 'true');
    lexicalDiv.setAttribute('contenteditable', 'true');
    lexicalDiv.textContent = '这是底部主输入框的补充文字';
    const composerWrap = env.textarea.parentElement;
    env.textarea.remove();
    composerWrap.children.unshift(lexicalDiv);
    lexicalDiv.parentElement = composerWrap;

    let selectionSynced = false;
    env.fakeDocument.addEventListener('selectionchange', () => {
      selectionSynced = true;
    });
    lexicalDiv.addEventListener('paste', (e) => {
      e.preventDefault();
      const pasted = e.clipboardData?.getData('text/plain') || '';
      // 模拟真实 Lexical：只有先收到 selectionchange 才会替换旧草稿，否则会追加到旧草稿后面
      lexicalDiv.textContent = selectionSynced ? pasted : `${lexicalDiv.textContent}${pasted}`;
      env.sendBtn.disabled = false;
    });

    globalThis.DataTransfer = class FakeDT {
      constructor() {
        this._map = new Map();
      }
      setData(k, v) {
        this._map.set(k, String(v));
      }
      getData(k) {
        return this._map.get(k) || '';
      }
    };

    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: () =>
        createAnnotationStore({
          readStorage: (k) => env.storageMap.get(k) ?? null,
          writeStorage: (k, v) => env.storageMap.set(k, v),
          removeStorage: (k) => env.storageMap.delete(k),
        }),
    });
    ctrl.start();

    ctrl.openBlockEditor(env.p1);
    const n1 = ctrl.getStore().getAllAnnotations()[0];
    ctrl.getStore().updateComment(n1.id, '第一条批注');
    ctrl.openBlockEditor(env.p2);
    const n2 = ctrl.getStore().getAllAnnotations().find((n) => n.id !== n1.id);
    ctrl.getStore().updateComment(n2.id, '第二条批注');

    ctrl.triggerSendWithAnnotations();
    assert.equal(env.sendBtn.clickedCount, 1);
    assert.equal(
      lexicalDiv.textContent,
      '1. 第一条批注\n\n2. 第二条批注\n\n这是底部主输入框的补充文字',
      '批注必须排在底部输入框文字之前，且底部文字绝不可重复出现'
    );
  } finally {
    if (prevDT === undefined) delete globalThis.DataTransfer;
    else globalThis.DataTransfer = prevDT;
    ctrl?.cleanup();
    env.restore();
  }
});

test('守卫：行内微条内容未变时不重复重建 DOM（防止下拉菜单被定时冲掉），且 paste 未接管时合并发送正确回退写入', () => {
  const env = createAnnotatorDomEnv({ convId: 'conv-dsh-guards' });
  let ctrl = null;
  const prevDT = globalThis.DataTransfer;
  const prevExec = env.fakeDocument.execCommand;
  try {
    const lexicalDiv = new env.FakeEl('div');
    lexicalDiv.isContentEditable = true;
    lexicalDiv.setAttribute('data-lexical-editor', 'true');
    lexicalDiv.setAttribute('contenteditable', 'true');
    lexicalDiv.textContent = '旧草稿内容';
    const composerWrap = env.textarea.parentElement;
    env.textarea.remove();
    composerWrap.children.unshift(lexicalDiv);
    lexicalDiv.parentElement = composerWrap;

    let execInsertPayload = '';
    globalThis.DataTransfer = class FakeDT {
      setData() {}
    };
    // 故意不注册 paste listener（模拟 paste 未被接管、defaultPrevented=false 且文本未变），验证必须回退 execCommand('insertText')
    env.fakeDocument.execCommand = (cmd, _ui, val) => {
      if (cmd === 'insertText') {
        execInsertPayload = String(val || '');
        lexicalDiv.textContent = execInsertPayload;
        env.sendBtn.disabled = false;
      }
      return true;
    };

    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: () =>
        createAnnotationStore({
          readStorage: (k) => env.storageMap.get(k) ?? null,
          writeStorage: (k, v) => env.storageMap.set(k, v),
          removeStorage: (k) => env.storageMap.delete(k),
        }),
    });
    ctrl.start();

    // 1. 写入批注并收起，挂载行内微条
    ctrl.openBlockEditor(env.p1);
    const note = ctrl.getStore().getAllAnnotations()[0];
    ctrl.getStore().updateComment(note.id, '微条稳定性验证');
    env.fakeDocument.dispatchEvent({
      type: 'pointerdown',
      button: 0,
      target: env.body,
      composedPath: () => [env.body],
      preventDefault() {},
      stopPropagation() {},
    });

    const slotHost = env.p1.nextSibling;
    assert.equal(slotHost?.getAttribute?.('data-ag-annot-slot'), '1');
    const slotRoot = slotHost.shadowRoot.querySelector('.slot-root');
    let innerHtmlWrites = 0;
    let curHtml = slotRoot.innerHTML;
    Object.defineProperty(slotRoot, 'innerHTML', {
      get: () => curHtml,
      set: (v) => {
        innerHtmlWrites += 1;
        curHtml = String(v);
      },
      configurable: true,
    });

    // 模拟 1.2s 定时器触发 renderAll -> renderInlineSlots，内容未变时绝不可重写 slotRoot.innerHTML
    ctrl.setEnabled(true);
    assert.equal(innerHtmlWrites, 0, '批注内容未变化时不得销毁重建行内微条 DOM');

    // 2. 合并发送：paste 未接管且输入框已有旧草稿时，不得把旧草稿误判为写入成功，必须回退 execCommand 写入合并内容
    ctrl.triggerSendWithAnnotations();
    assert.equal(execInsertPayload, '微条稳定性验证\n\n旧草稿内容');
    assert.equal(env.sendBtn.clickedCount, 1);
  } finally {
    if (prevDT === undefined) delete globalThis.DataTransfer;
    else globalThis.DataTransfer = prevDT;
    env.fakeDocument.execCommand = prevExec;
    ctrl?.cleanup();
    env.restore();
  }
});

test('守卫：收起后已批注原文不套整段蓝框底色，批注卡片使用独立暖砂色块与暗灰字色区分原文', () => {
  const env = createAnnotatorDomEnv({ convId: 'conv-visual-separation' });
  let ctrl = null;
  try {
    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: () =>
        createAnnotationStore({
          readStorage: (k) => env.storageMap.get(k) ?? null,
          writeStorage: (k, v) => env.storageMap.set(k, v),
          removeStorage: (k) => env.storageMap.delete(k),
        }),
    });
    ctrl.start();

    const styleEl = env.head.querySelector('[data-ag-annot-style="1"]');
    assert.ok(styleEl, '应注入批注主样式');
    const hostCss = styleEl.textContent || '';
    // 收起后的 [data-ag-annot-marked="1"] 单独选择器不得再套整段底色和四边蓝框（仅 hover/active 才亮提示）
    assert.equal(
      /\[data-ag-annot-marked="1"\]\s*\{/.test(hostCss),
      false,
      '已批注段落收起态不得整体框成蓝色底块，避免与列表内批注条混在同一个色块'
    );
    // 批注输入框使用暖砂底色与柔和暗灰字色，与原文引用区明显区分
    assert.match(hostCss, /--ag-p-note-fg:\s*#57534e/);
    assert.match(hostCss, /--ag-p-input-bg:\s*rgba\(253,\s*247,\s*236/);

    ctrl.openBlockEditor(env.p1);
    const note = ctrl.getStore().getAllAnnotations()[0];
    ctrl.getStore().updateComment(note.id, '这条批注应独立呈暖砂便签色');
    env.fakeDocument.dispatchEvent({
      type: 'pointerdown',
      button: 0,
      target: env.body,
      composedPath: () => [env.body],
      preventDefault() {},
      stopPropagation() {},
    });

    const slotHost = env.p1.nextSibling;
    const slotCss = slotHost?.shadowRoot?.innerHTML || '';
    assert.match(slotCss, /--chip-bg:\s*rgba\(253,\s*246,\s*233/);
    assert.match(slotCss, /--fg:\s*#57534e/);
  } finally {
    ctrl?.cleanup();
    env.restore();
  }
});

test('守卫：多条批注与带子节点的列表项插入槽位后 blockKey 绝不漂移，彻底根治反复闪现折叠', () => {
  const env = createAnnotatorDomEnv({ convId: 'conv-no-flicker' });
  let ctrl = null;
  try {
    // 构造一个带 <p> 子节点的 <li>，并故意让 innerText 与 textContent 存在换行差异，复现旧版每 1.2s 乒乓闪烁场景
    const ol = new env.FakeEl('ol');
    const li1 = new env.FakeEl('li');
    const li1p = new env.FakeEl('p');
    li1p.textContent = '第一条列表建议内容';
    li1.appendChild(li1p);
    Object.defineProperty(li1, 'innerText', { get: () => '第一条列表建议内容\n', configurable: true });

    const li2 = new env.FakeEl('li');
    const li2p1 = new env.FakeEl('p');
    li2p1.textContent = '第二条列表首行';
    const li2p2 = new env.FakeEl('p');
    li2p2.textContent = '第二条列表次行';
    li2.appendChild(li2p1);
    li2.appendChild(li2p2);
    // 模拟浏览器 innerText 含单个换行而 clone.textContent 直接拼接无换行的差异
    Object.defineProperty(li2, 'innerText', { get: () => '第二条列表首行\n第二条列表次行', configurable: true });
    ol.appendChild(li1);
    ol.appendChild(li2);
    env.p1.parentElement.appendChild(ol);

    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: () =>
        createAnnotationStore({
          readStorage: (k) => env.storageMap.get(k) ?? null,
          writeStorage: (k, v) => env.storageMap.set(k, v),
          removeStorage: (k) => env.storageMap.delete(k),
        }),
    });
    ctrl.start();

    // 批注第 1 条列表项并收起
    ctrl.openBlockEditor(li1);
    const n1 = ctrl.getStore().getAllAnnotations()[0];
    ctrl.getStore().updateComment(n1.id, '第一条同意');
    // 批注第 2 条列表项并收起
    ctrl.openBlockEditor(li2);
    const n2 = ctrl.getStore().getAllAnnotations().find((n) => n.id !== n1.id);
    ctrl.getStore().updateComment(n2.id, '第二条需要展开讲讲');
    env.fakeDocument.dispatchEvent({
      type: 'pointerdown',
      button: 0,
      target: env.body,
      composedPath: () => [env.body],
      preventDefault() {},
      stopPropagation() {},
    });

    const slot2 = li2.children.find((c) => c.getAttribute?.('data-ag-annot-slot') === '1');
    assert.ok(slot2, '第 2 条列表项应挂载行内批注微条');
    const keyBefore = ctrl.getStore().getById(n2.id).blockKey;

    // 连续多次触发维护刷新，验证 slot2 绝不被移除或反复重建
    for (let i = 0; i < 6; i += 1) {
      ctrl.setEnabled(true);
      const currentSlot2 = li2.children.find((c) => c.getAttribute?.('data-ag-annot-slot') === '1');
      assert.equal(currentSlot2, slot2, `第 ${i + 1} 次刷新后第 2 条批注槽位必须保持同一节点不闪烁`);
      assert.equal(ctrl.getStore().getById(n2.id).blockKey, keyBefore, '插入槽位后 blockKey 绝不可漂移');
    }
  } finally {
    ctrl?.cleanup();
    env.restore();
  }
});

test('守卫：已发送的批注跨多轮与重新加载后一直保留在原段落下方，且不重复发送、不被清空误删', () => {
  const env = createAnnotatorDomEnv({ convId: 'conv-persist-sent' });
  let ctrl = null;
  let ctrl2 = null;
  try {
    const makeStore = () =>
      createAnnotationStore({
        readStorage: (k) => env.storageMap.get(k) ?? null,
        writeStorage: (k, v) => env.storageMap.set(k, v),
        removeStorage: (k) => env.storageMap.delete(k),
      });

    ctrl = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: makeStore,
    });
    ctrl.start();

    // 第 1 轮给 p1 打批注并发送
    ctrl.openBlockEditor(env.p1);
    const n1 = ctrl.getStore().getAllAnnotations()[0];
    ctrl.getStore().updateComment(n1.id, '第一轮保留的历史意见');
    ctrl.triggerSendWithAnnotations();

    assert.equal(env.sendBtn.clickedCount, 1);
    assert.equal(ctrl.getStore().getReadyAnnotations().length, 0, '发送后待发队列必须清空，绝不重复发送');
    assert.equal(ctrl.getStore().getSentAnnotations().length, 1, '已发送批注应归档留痕');
    assert.equal(ctrl.getStore().getSentAnnotations()[0].status, 'sent');

    // 原段落 p1 下方依然保留已发送批注微条（带 is-sent 与 已发 标记）
    const slotAfterSend = env.p1.nextSibling;
    assert.equal(slotAfterSend?.getAttribute?.('data-ag-annot-slot'), '1');
    const slotHtml = slotAfterSend.shadowRoot.querySelector('.slot-root')?.innerHTML || '';
    assert.match(slotHtml, /note-strip is-sent/);
    assert.match(slotHtml, /已发/);
    assert.match(slotHtml, /第一轮保留的历史意见/);

    // 模拟对话又翻了 2 轮（追加多条新的 AI 回复）
    const resp2 = new env.FakeEl('div');
    resp2.setAttribute('data-testid', 'planner-response-text');
    const p3 = new env.FakeEl('p');
    p3.textContent = '第二轮 AI 回复的新段落。';
    resp2.appendChild(p3);
    env.convView.appendChild(resp2);

    const resp3 = new env.FakeEl('div');
    resp3.setAttribute('data-testid', 'planner-response-text');
    const p4 = new env.FakeEl('p');
    p4.textContent = '第三轮 AI 回复的新段落。';
    resp3.appendChild(p4);
    env.convView.appendChild(resp3);

    // 模拟重新加载页面（销毁旧实例并挂载新控制器）
    ctrl.cleanup();
    ctrl = null;

    ctrl2 = createDesktopAnnotatorController({
      detectDarkTheme: () => false,
      getLang: () => 'zh',
      isEnabled: true,
      storeFactory: makeStore,
    });
    ctrl2.start();

    // 翻过多轮且重载后，第 1 轮原段落 p1 下方的已发送批注仍在
    const restoredSlot = env.p1.nextSibling;
    assert.equal(restoredSlot?.getAttribute?.('data-ag-annot-slot'), '1');
    assert.match(restoredSlot.shadowRoot.querySelector('.slot-root')?.innerHTML || '', /第一轮保留的历史意见/);

    // 同一段落 p1 可以继续新建一条全新待发送批注，互不覆盖；清空本轮待发送绝不删掉历史已发批注
    ctrl2.openBlockEditor(env.p1);
    const n2 = ctrl2.getStore().getAllAnnotations().find((n) => n.status !== 'sent');
    assert.ok(n2 && n2.id !== n1.id, '对已有历史批注的段落应新建待发送批注，不篡改历史记录');
    ctrl2.getStore().updateComment(n2.id, '新一轮补充意见');
    ctrl2.getStore().clearAll();
    assert.equal(ctrl2.getStore().getReadyAnnotations().length, 0);
    assert.equal(ctrl2.getStore().getSentAnnotations().length, 1, '清空本轮待发送绝不可删掉已发送的历史批注');
  } finally {
    ctrl?.cleanup();
    ctrl2?.cleanup();
    env.restore();
  }
});
