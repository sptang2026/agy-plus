import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  compareAnnotationOrder,
  createAnnotationStore,
  formatAnnotationsPayload,
  parseFormattedAnnotationMessage,
} from '../src/runtime/annotator-core.js';

function createStorage() {
  const data = new Map();
  return {
    data,
    open(options = {}) {
      let time = 100;
      return createAnnotationStore({
        readStorage: (key) => data.get(key) ?? null,
        writeStorage: (key, value) => data.set(key, value),
        removeStorage: (key) => data.delete(key),
        now: () => time++,
        ...options,
      });
    },
  };
}

function createNote(store, fields = {}) {
  return store.createDraft({ blockKey: 'block', orderTuple: [0, 0, 0], quote: '原文', ...fields });
}

test('每次输入立即保存，重新打开后完整恢复当前会话', () => {
  const { data, open } = createStorage();
  const store = open({ storagePrefix: 'draft:' });
  store.switchConversation('conv');
  const quote = '  原文第一行\r\n第二行\n  ';
  const note = createNote(store, { quote, isSelection: true, orderTuple: [1, 3, 8] });

  assert.equal(data.has('draft:conv'), false);
  const firstEdit = store.updateComment(note.id, '第');
  assert.deepEqual(JSON.parse(data.get('draft:conv')), [firstEdit]);
  const lastEdit = store.updateComment(note.id, '  第一行批注\n第二行批注  ');
  assert.equal(lastEdit.updatedAt, 102);
  assert.equal(lastEdit.quote, quote);
  assert.deepEqual(JSON.parse(data.get('draft:conv')), [lastEdit]);

  const reopened = open({ storagePrefix: 'draft:' });
  assert.deepEqual(reopened.switchConversation('conv'), [lastEdit]);
  assert.deepEqual(reopened.getById(note.id), lastEdit);
  assert.equal(reopened.canUndoComment(note.id), false);
});

test('创建非空批注立即保存，空原文和超限创建返回 null', () => {
  const { data, open } = createStorage();
  const store = open({ maxNotesPerConv: 2 });
  assert.equal(store.getConversationId(), '__default__');
  assert.equal(createNote(store, { quote: ' \r\n\t' }), null);

  const saved = createNote(store, { comment: '初始批注' });
  const blank = createNote(store, { quote: '另一个段落', comment: '   ' });
  assert.equal(createNote(store), null);
  assert.deepEqual(JSON.parse(data.get('agZhAnnotations:__default__')), [saved]);
  assert.deepEqual(store.getAllAnnotations(), [saved, blank]);
  assert.deepEqual(store.getReadyAnnotations(), [saved]);
});

test('finalizeEdit 清理空草稿并保留非空批注', () => {
  const { data, open } = createStorage();
  const store = open();
  const blank = createNote(store);
  const spaces = createNote(store, { comment: '\n\t ' });
  const saved = createNote(store, { comment: '保留这条' });

  for (const note of [blank, spaces]) {
    assert.deepEqual(store.finalizeEdit(note.id), { kept: false, removed: true });
    assert.equal(store.getById(note.id), null);
  }
  assert.deepEqual(store.finalizeEdit(blank.id), { kept: false, removed: false });
  assert.deepEqual(store.finalizeEdit(saved.id), { kept: true, removed: false, note: saved });
  assert.deepEqual(store.getAllAnnotations(), [saved]);
  assert.deepEqual(JSON.parse(data.get('agZhAnnotations:__default__')), [saved]);
});

test('清空保留编辑对象，连续撤销精确恢复并同步存储', () => {
  const { data, open } = createStorage();
  const store = open();
  const key = 'agZhAnnotations:__default__';
  const firstText = '  第一版\n保留空白  ';
  const { id } = createNote(store, { comment: firstText });
  assert.equal(store.canUndoComment(id), false);
  store.updateComment(id, '第二版', { recordUndo: true });
  assert.deepEqual(store.clearComment(id), { cleared: true, previous: '第二版' });
  assert.deepEqual(store.clearComment(id), { cleared: false, previous: '' });
  assert.equal(store.getById(id).comment, '');
  assert.equal(store.getAllAnnotations().length, 1);
  assert.deepEqual(store.getReadyAnnotations(), []);
  assert.equal(data.has(key), false);
  assert.equal(store.canUndoComment(id), true);

  store.updateComment(id, '清空后继续输入');
  assert.deepEqual(store.undoComment(id), { restored: true, comment: '第二版' });
  assert.equal(JSON.parse(data.get(key))[0].comment, '第二版');
  assert.equal(store.canUndoComment(id), true);
  assert.deepEqual(store.undoComment(id), { restored: true, comment: firstText });
  assert.equal(JSON.parse(data.get(key))[0].comment, firstText);
  assert.equal(store.canUndoComment(id), false);
  assert.deepEqual(store.undoComment(id), { restored: false, comment: firstText });
});

test('单条撤销跳过重复快照并在达到上限后丢弃最旧一步', () => {
  const store = createAnnotationStore({ maxUndoPerNote: 2 });
  const { id } = createNote(store, { comment: 'A' });
  store.updateComment(id, 'B', { recordUndo: true });
  store.updateComment(id, 'A');
  store.updateComment(id, 'B', { recordUndo: true });
  store.updateComment(id, 'B', { recordUndo: true });
  assert.deepEqual(store.undoComment(id), { restored: true, comment: 'A' });
  assert.equal(store.canUndoComment(id), false);

  for (const comment of ['B', 'C', 'D']) store.updateComment(id, comment, { recordUndo: true });
  assert.deepEqual(store.undoComment(id), { restored: true, comment: 'C' });
  assert.deepEqual(store.undoComment(id), { restored: true, comment: 'B' });
  assert.equal(store.canUndoComment(id), false);
  assert.equal(store.updateComment(id, null).comment, '');
});

test('clearAll 可一次恢复清空前的有效批注，并恢复存储', () => {
  const { data, open } = createStorage();
  const store = open();
  const first = createNote(store, { comment: '第一条' });
  const second = createNote(store, { comment: '第二条' });
  createNote(store);

  assert.deepEqual(store.clearAll(), { clearedCount: 3, canUndoBulk: true });
  assert.deepEqual(store.getAllAnnotations(), []);
  assert.equal(data.has('agZhAnnotations:__default__'), false);
  assert.equal(store.canUndoBulk(), true);
  assert.deepEqual(store.undoBulk(), { restoredCount: 2 });
  assert.deepEqual(store.getAllAnnotations(), [first, second]);
  assert.deepEqual(open().getReadyAnnotations(), [first, second]);
  assert.equal(store.canUndoBulk(), false);
  assert.deepEqual(store.undoBulk(), { restoredCount: 0 });
});

test('removeAnnotation 可恢复误删，空草稿不会生成整批撤销记录', () => {
  const { open } = createStorage();
  const store = open();
  const first = createNote(store, { comment: '保留' });
  const second = createNote(store, { comment: '误删' });
  const blank = createNote(store);

  assert.deepEqual(store.removeAnnotation(blank.id), { removed: true, canUndoBulk: false });
  assert.deepEqual(store.removeAnnotation(second.id), { removed: true, canUndoBulk: true });
  assert.deepEqual(store.removeAnnotation(second.id), { removed: false, canUndoBulk: true });
  assert.deepEqual(open().getReadyAnnotations(), [first]);
  assert.deepEqual(store.undoBulk(), { restoredCount: 2 });
  assert.deepEqual(open().getReadyAnnotations(), [first, second]);
  assert.equal(store.canUndoBulk(), false);
});

test('读取与发送按回复、段落和选区偏移排序', () => {
  const store = createAnnotationStore();
  const entries = [
    createNote(store, { orderTuple: [1, 0, 0], quote: '下一条回复', comment: 'D' }),
    createNote(store, { orderTuple: [0, 1, 0], quote: '下一段', comment: 'C' }),
    createNote(store, { orderTuple: [0, 0, 12], quote: '同一段后半', comment: 'B' }),
    createNote(store, { orderTuple: [0, 0, 2], quote: '同一段前半', comment: 'A' }),
  ];
  const ordered = entries.slice().reverse();
  assert.deepEqual(store.getAllAnnotations(), ordered);
  assert.deepEqual(store.getReadyAnnotations(), ordered);
  assert.deepEqual(store.buildSendPayload().match(/^批注：.+$/gm), ['批注：A', '批注：B', '批注：C', '批注：D']);
  assert.deepEqual(
    formatAnnotationsPayload(entries, '', 'zh', { quoteMode: 'none' }).match(/^\d+\. .+$/gm),
    ['1. A', '2. B', '3. C', '4. D']
  );
  assert.deepEqual(entries.map((note) => note.comment), ['D', 'C', 'B', 'A']);
});

test('排序归一化缺失位置和非有限值，再按创建时间和 id 字典序比较', () => {
  const items = [
    { id: 'a2', orderTuple: [0, '0', 0], createdAt: 5 },
    { id: 'last', orderTuple: ['10', 0, 0] },
    { id: 'a10', orderTuple: ['0', NaN, Infinity], createdAt: 5 },
    { id: 'earliest', createdAt: 4 },
    { id: 'second-response', orderTuple: ['2', 0, 0] },
  ];
  assert.deepEqual(items.sort(compareAnnotationOrder).map((note) => note.id), [
    'earliest', 'a10', 'a2', 'second-response', 'last',
  ]);
  assert.equal(compareAnnotationOrder({ id: 'same' }, { id: 'same', orderTuple: [] }), 0);
});

test('默认精简定位，支持单条独立切换仅发批注或完整原文（2500 字逐字保留不截断）', () => {
  const chars = ['甲乙丙丁'.repeat(225), '戊己庚辛'.repeat(200), '壬癸子丑'.repeat(200)];
  assert.equal(chars.join('').length, 2500);
  const lines = [chars[0], '', '  ' + chars[1] + '  ', chars[2]];
  const quote = ' \r\n' + lines.join('\r\n') + '\r\n\t';
  const { open } = createStorage();
  const store = open();
  const note = createNote(store, { quote, comment: '  请逐段检查  ' });
  assert.equal(open().getById(note.id).quote, quote);

  // 默认「精简定位」模式：极短首尾坐标，零上下文干扰
  const anchorResult = formatAnnotationsPayload([note]);
  assert.match(anchorResult, /^1\. 定位「甲乙丙丁甲乙丙丁甲乙丙丁…子丑壬癸子丑壬癸子丑」$/m);
  assert.ok(anchorResult.length < 120, '精简定位模式不应塞入整段长原文');
  assert.equal(open().buildSendPayload(), anchorResult);

  // 切到「仅发批注」模式：只发批注内容，完全不带原文
  assert.equal(formatAnnotationsPayload([note], '', 'zh', { quoteMode: 'none' }), '请逐段检查');
  assert.equal(open().buildSendPayload('', 'zh', { quoteMode: 'none' }), '请逐段检查');

  // 切回完整原文模式：2500 字多行引用逐字完整保留
  const expectedFull = [
    '针对你上面的回复，我的逐条批注如下：',
    '',
    '1. 原文：',
    '> ' + chars[0],
    '> ',
    '>   ' + chars[1] + '  ',
    '> ' + chars[2],
    '批注：请逐段检查',
  ].join('\n');
  const fullResult = formatAnnotationsPayload([note], '', 'zh', { quoteMode: 'full' });
  assert.equal(fullResult, expectedFull);
  assert.equal(fullResult.includes('...'), false);
  assert.equal(fullResult.includes('…'), false);
  assert.equal(open().buildSendPayload('', 'zh', { quoteMode: 'full' }), expectedFull);
});

test('中英文发送文案支持默认精简定位、单条混排（部分仅发批注+部分精简定位）、完整原文与主输入框排在最后', () => {
  const store = createAnnotationStore();
  const n1 = createNote(store, { orderTuple: [0, 0, 0], quote: '引用\n第二行', comment: '  重写\n  保持语气  ' });
  createNote(store, { quote: '不应发送', comment: '  \n' });

  // 默认精简定位
  const zhAnchor = '针对你上面的回复，我的逐条批注如下：\n\n1. 定位「引用 第二行」\n批注：重写\n  保持语气';
  const enAnchor = 'Here are my inline annotations on your response above:\n\n1. Target: "引用 第二行"\nNote: 重写\n  保持语气';
  assert.equal(store.buildSendPayload(' \n\t '), zhAnchor);
  assert.equal(store.buildSendPayload('', 'en'), enAnchor);
  assert.equal(store.buildSendPayload('  补充观点\n下一行  '), zhAnchor + '\n\n补充说明：\n补充观点\n下一行');
  assert.equal(store.buildSendPayload('  Additional text  ', 'en'), enAnchor + '\n\nAdditional note:\nAdditional text');

  // 仅发批注
  assert.equal(store.buildSendPayload(' \n\t ', 'zh', { quoteMode: 'none' }), '重写\n  保持语气');
  assert.equal(store.buildSendPayload('补充观点', 'zh', { quoteMode: 'none' }), '重写\n  保持语气\n\n补充观点');

  const zhFull = '针对你上面的回复，我的逐条批注如下：\n\n1. 原文：\n> 引用\n> 第二行\n批注：重写\n  保持语气';
  const enFull = 'Here are my inline annotations on your response above:\n\n1. Quote:\n> 引用\n> 第二行\nNote: 重写\n  保持语气';
  assert.equal(store.buildSendPayload('', 'zh', { quoteMode: 'full' }), zhFull);
  assert.equal(store.buildSendPayload('', 'en', { quoteMode: 'full' }), enFull);

  // 单条混排：全局默认精简定位，仅第 1 条单独设为「仅发批注」，且底部文本框额外文字排在最后
  const n2 = createNote(store, { orderTuple: [0, 1, 0], quote: '第二段非常关键需要单独定位的原文内容', comment: '这一段改短一点' });
  store.setNoteQuoteMode(n1.id, 'none');
  const mixed = store.buildSendPayload('最后这是底部文本框的补充总结');
  assert.equal(
    mixed,
    [
      '针对你上面的回复，我的逐条批注如下：',
      '',
      '1. 重写\n  保持语气',
      '',
      '2. 定位「第二段非常关键需要单独定位的原文内容」\n批注：这一段改短一点',
      '',
      '补充说明：\n最后这是底部文本框的补充总结',
    ].join('\n')
  );
  // 清除单条覆盖后全部回归默认精简定位
  store.clearAllNoteQuoteModes();
  assert.equal(store.getById(n1.id).quoteMode, null);
  assert.equal(store.getById(n2.id).quoteMode, null);
  assert.equal(
    store.buildSendPayload('最后这是底部文本框的补充总结'),
    [
      '针对你上面的回复，我的逐条批注如下：',
      '',
      '1. 定位「引用 第二行」\n批注：重写\n  保持语气',
      '',
      '2. 定位「第二段非常关键需要单独定位的原文内容」\n批注：这一段改短一点',
      '',
      '补充说明：\n最后这是底部文本框的补充总结',
    ].join('\n')
  );

  store.clearAll();
  assert.equal(store.buildSendPayload('  仅有主输入框  '), '仅有主输入框');
  assert.equal(store.buildSendPayload('  Main input only  ', 'en'), 'Main input only');
  assert.equal(store.buildSendPayload('  \n '), '');
});

test('parseFormattedAnnotationMessage 精准解析中英文精简定位/完整原文/混排/附件与补充说明，绝不误伤普通消息', () => {
  const store = createAnnotationStore();
  const n1 = createNote(store, { orderTuple: [0, 0, 0], quote: '第一段原文内容', comment: '这里改成两句' });
  store.setAttachmentNames(n1.id, ['ref.png', 'spec.md']);
  const n2 = createNote(store, { orderTuple: [0, 1, 0], quote: '第二段\n多行原文', comment: '保留这段' });
  store.setNoteQuoteMode(n2.id, 'full');

  const zhPayload = store.buildSendPayload('整体很棒', 'zh', { quoteMode: 'anchor' });
  const parsedZh = parseFormattedAnnotationMessage(zhPayload);
  assert.deepEqual(parsedZh, {
    lang: 'zh',
    items: [
      { index: 1, mode: 'anchor', quote: '第一段原文内容', comment: '这里改成两句', attachments: ['ref.png', 'spec.md'] },
      { index: 2, mode: 'full', quote: '第二段\n多行原文', comment: '保留这段', attachments: [] },
    ],
    extra: '整体很棒',
  });

  const enPayload = store.buildSendPayload('Ship it', 'en', { quoteMode: 'anchor' });
  const parsedEn = parseFormattedAnnotationMessage(enPayload);
  assert.equal(parsedEn.lang, 'en');
  assert.equal(parsedEn.items.length, 2);
  assert.equal(parsedEn.items[0].mode, 'anchor');
  assert.equal(parsedEn.items[1].mode, 'full');
  assert.equal(parsedEn.extra, 'Ship it');

  assert.equal(parseFormattedAnnotationMessage('普通的聊天消息\n1. 第一点'), null);
  assert.equal(parseFormattedAnnotationMessage(''), null);
});

test('查找区分整段和选区，锚点同步后读取和持久化反映新位置', () => {
  const { open } = createStorage();
  const store = open();
  const tuple = [0, 0, 2];
  const first = createNote(store, { comment: '整段' });
  const selected = createNote(store, { orderTuple: tuple, isSelection: true, comment: '选区' });
  tuple[2] = 90;
  assert.deepEqual(store.findByBlockKey('block'), first);
  assert.deepEqual(store.findByBlockKey('block', { isSelection: true }), selected);
  assert.equal(store.findByBlockKey('missing'), null);

  const updated = store.syncBlockAnchor(first.id, { blockKey: 'other', orderTuple: [0, 1, 0] });
  assert.equal(updated.quote, first.quote);
  assert.equal(updated.comment, first.comment);
  assert.equal(store.findByBlockKey('block'), null);
  assert.deepEqual(store.findByBlockKey('other'), updated);
  assert.deepEqual(open().getAllAnnotations(), [selected, updated]);

  const exposed = store.getById(selected.id);
  exposed.comment = '外部修改';
  exposed.orderTuple[2] = 100;
  assert.deepEqual(store.getReadyAnnotations(), [selected, updated]);
});

test('会话隔离，重复切换保留内存草稿，发送清理只影响当前会话', () => {
  const { data, open } = createStorage();
  const store = open();
  assert.deepEqual(store.switchConversation('conv-a'), []);
  const a = createNote(store, { comment: '会话 A 的批注' });
  const blank = createNote(store);
  assert.deepEqual(store.switchConversation('conv-a'), [a, blank]);
  assert.deepEqual(store.switchConversation('conv-b'), []);
  const b = createNote(store, { comment: '会话 B 的批注' });
  assert.deepEqual(store.switchConversation('conv-a'), [a]);
  assert.deepEqual(store.switchConversation('conv-b'), [b]);
  assert.equal(store.getConversationId(), 'conv-b');

  store.updateComment(b.id, '会话 B 已编辑', { recordUndo: true });
  const deleted = createNote(store, { comment: '会话 B 的另一条批注' });
  store.removeAnnotation(deleted.id);
  assert.equal(store.canUndoComment(b.id), true);
  assert.equal(store.canUndoBulk(), true);
  store.markSentAndClear();
  assert.equal(store.getConversationId(), 'conv-b');
  assert.deepEqual(store.getReadyAnnotations(), []);
  assert.equal(store.getSentAnnotations().length, 1);
  assert.equal(store.getSentAnnotations()[0].id, b.id);
  assert.equal(store.getSentAnnotations()[0].status, 'sent');
  assert.equal(store.canUndoBulk(), false);
  assert.equal(store.canUndoComment(b.id), false);
  assert.equal(data.has('agZhAnnotations:conv-b'), true);
  assert.deepEqual(store.switchConversation('conv-a'), [a]);
  assert.deepEqual(store.switchConversation('  \t'), []);
  assert.equal(store.getConversationId(), '__default__');
  assert.deepEqual(open().switchConversation('conv-a'), [a]);
  assert.equal(open().switchConversation('conv-b')[0]?.status, 'sent');
});

test('整批撤销只在当前会话有效', () => {
  const { open } = createStorage();
  const store = open();
  store.switchConversation('conv-a');
  createNote(store, { comment: 'A' });
  store.clearAll();
  assert.equal(store.canUndoBulk(), true);
  store.switchConversation('conv-b');
  const b = createNote(store, { comment: 'B' });
  assert.equal(store.canUndoBulk(), false);
  assert.deepEqual(store.undoBulk(), { restoredCount: 0 });
  assert.deepEqual(store.getReadyAnnotations(), [b]);
  assert.deepEqual(store.switchConversation('conv-a'), []);
});

test('损坏 JSON 安全回退，混合数据只加载字段合法且 id 唯一的批注', () => {
  const { data, open } = createStorage();
  data.set('agZhAnnotations:broken', '[{ "quote":');
  data.set('agZhAnnotations:object', '{"quote":"非数组"}');
  const store = open();
  assert.deepEqual(store.switchConversation('broken'), []);
  assert.deepEqual(store.switchConversation('object'), []);
  const valid = createNote(store, { comment: '合法记录' });
  const stored = [
    null,
    {},
    { ...valid, id: 'few-offsets', orderTuple: [0, 0] },
    { ...valid, id: 'invalid-offset', orderTuple: [0, null, 0] },
    { ...valid, id: 'blank-quote', quote: ' ' },
    { ...valid, id: 'blank-comment', comment: '\n ' },
    { ...valid, id: 'bad-boolean', isSelection: 'false' },
    { ...valid, id: 'bad-date', createdAt: '100' },
    valid,
    { ...valid, comment: '重复记录' },
  ];
  data.set('agZhAnnotations:mixed', JSON.stringify(stored));
  assert.deepEqual(store.switchConversation('mixed'), [valid]);
});

test('去除导出关键字后可在 IIFE 中运行，浏览器存储不可用时仍可编辑', () => {
  const source = readFileSync(new URL('../src/runtime/annotator-core.js', import.meta.url), 'utf8');
  const body = source.replace(/^export\s+(?=function|const|let|var)/gm, '').trim();
  const data = new Map();
  const window = {
    localStorage: {
      getItem: (key) => data.get(key) ?? null,
      setItem: (key, value) => data.set(key, value),
      removeItem: (key) => data.delete(key),
    },
  };
  const evaluate = (globals) => runInNewContext('(() => {\n' + body + '\nreturn createAnnotationStore;\n})()', globals);
  const store = evaluate({ window })();
  const { id } = createNote(store, { comment: '浏览器保存' });
  assert.equal(JSON.parse(data.get('agZhAnnotations:__default__'))[0].comment, '浏览器保存');
  store.markSentAndClear();
  assert.equal(store.getReadyAnnotations().length, 0);
  assert.equal(JSON.parse(data.get('agZhAnnotations:__default__'))[0].status, 'sent');

  Object.defineProperty(window, 'localStorage', {
    get() { throw new Error('Storage disabled'); },
  });
  for (const globals of [{}, { window }]) {
    const fallback = evaluate(globals)();
    const draft = createNote(fallback);
    assert.equal(fallback.updateComment(draft.id, '仍可继续编辑').comment, '仍可继续编辑');
    assert.equal(fallback.buildSendPayload().includes('仍可继续编辑'), true);
    assert.doesNotThrow(() => fallback.markSentAndClear());
  }
  assert.equal(store.getById(id)?.status, 'sent');
});

test('守卫：同源双窗口打开同一会话时，未编辑窗口切走不会覆盖或删除另一窗口的草稿', () => {
  const { data, open } = createStorage();
  const winA = open();
  const winB = open();

  winA.switchConversation('shared-conv');
  winB.switchConversation('shared-conv');

  // 窗口 A 写入批注
  const saved = createNote(winA, { comment: '窗口 A 刚刚写下的重要批注' });
  assert.equal(JSON.parse(data.get('agZhAnnotations:shared-conv')).length, 1);

  // 窗口 B 未编辑，直接切去另一个会话
  winB.switchConversation('other-conv');

  // 共享存储中窗口 A 的批注必须完好无损
  const persisted = JSON.parse(data.get('agZhAnnotations:shared-conv') || '[]');
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].id, saved.id);
  assert.equal(persisted[0].comment, '窗口 A 刚刚写下的重要批注');
});

test('守卫：双窗口并发各自给同一会话新增批注时自动合并保留，互不覆盖', () => {
  const { data, open } = createStorage();
  const winA = open();
  const winB = open();

  winA.switchConversation('concurrent-conv');
  winB.switchConversation('concurrent-conv');

  const noteA = createNote(winA, { blockKey: 'b1', orderTuple: [0, 0, 0], quote: '段落一', comment: '来自窗口 A' });
  const noteB = createNote(winB, { blockKey: 'b2', orderTuple: [0, 1, 0], quote: '段落二', comment: '来自窗口 B' });

  const persisted = JSON.parse(data.get('agZhAnnotations:concurrent-conv') || '[]');
  assert.equal(persisted.length, 2);
  assert.deepEqual(
    persisted.map((n) => n.id).sort(),
    [noteA.id, noteB.id].sort()
  );
});

test('支持仅附带图片或文件作为有效批注，并在发送文案中清晰列出附件名', () => {
  const { open } = createStorage();
  const store = open();
  const draft = store.createDraft({
    blockKey: 'b-att',
    orderTuple: [0, 0, 0],
    quote: '请参考这个页面布局',
    comment: '',
  });
  store.setAttachmentNames(draft.id, ['reference.png', 'spec.pdf']);
  assert.equal(store.finalizeEdit(draft.id).kept, true);
  assert.equal(store.getReadyAnnotations().length, 1);

  const payload = store.buildSendPayload('', 'zh');
  assert.match(payload, /附件：reference\.png、spec\.pdf/);
  const anchorPayload = store.buildSendPayload('', 'zh', { quoteMode: 'anchor' });
  assert.match(anchorPayload, /定位「请参考这个页面布局」/);
  const fullPayload = store.buildSendPayload('', 'zh', { quoteMode: 'full' });
  assert.match(fullPayload, /> 请参考这个页面布局/);
});

test('守卫：删除空草稿绝不误触旧整批撤销，新建有效批注后自动清空历史撤销快照', () => {
  const { open } = createStorage();
  const store = open();

  const oldNote = createNote(store, { blockKey: 'old-msg', comment: '上上条消息的旧批注' });
  const delOld = store.removeAnnotation(oldNote.id);
  assert.equal(delOld.canUndoBulk, true);

  // 打开新段落但未输入内容，此时删除/关闭空草稿绝不能返回 canUndoBulk: true
  const emptyDraft = createNote(store, { blockKey: 'new-msg', comment: '' });
  const delEmpty = store.removeAnnotation(emptyDraft.id);
  assert.equal(delEmpty.removed, true);
  assert.equal(delEmpty.canUndoBulk, false);

  // 新建并写入有效批注后，历史旧撤销快照应被清空，避免误恢复到旧消息
  const freshDraft = createNote(store, { blockKey: 'fresh-msg', comment: '' });
  store.updateComment(freshDraft.id, '当前这一条的新批注');
  assert.equal(store.canUndoBulk(), false);
});

test('守卫：双窗口编辑同一条批注时按最新 updatedAt 合并，旧窗口写入不覆盖新窗口修改', () => {
  const { data, open } = createStorage();
  let clock = 1000;
  const openTimed = () =>
    createAnnotationStore({
      readStorage: (key) => data.get(key) ?? null,
      writeStorage: (key, value) => data.set(key, value),
      removeStorage: (key) => data.delete(key),
      now: () => (clock += 10),
    });

  const winA = openTimed();
  winA.switchConversation('shared-edit');
  const note = createNote(winA, { blockKey: 'b1', orderTuple: [0, 0, 0], quote: '段落一', comment: '初始内容' });

  const winB = openTimed();
  winB.switchConversation('shared-edit');
  assert.equal(winB.getById(note.id).comment, '初始内容');

  // 窗口 A 在更晚时间更新了同一条批注
  winA.updateComment(note.id, '窗口 A 最新修订版');

  // 窗口 B 在未刷新前给另一段新增批注（触发 persist 合并外部存储），绝不能把窗口 A 的新修订覆盖回旧文本
  createNote(winB, { blockKey: 'b2', orderTuple: [0, 1, 0], quote: '段落二', comment: '窗口 B 新增' });
  assert.equal(winB.getById(note.id).comment, '窗口 A 最新修订版');

  const reloaded = open();
  reloaded.switchConversation('shared-edit');
  assert.equal(reloaded.getById(note.id).comment, '窗口 A 最新修订版');
  assert.equal(reloaded.getReadyAnnotations().length, 2);
});

test('守卫：双窗口并发时，A 窗口未收到同步事件即点击 clearAll 只删除 A 明确清空的草稿，绝不覆盖 B 窗口新草稿', () => {
  const { open } = createStorage();
  const winA = open();
  winA.switchConversation('shared-clear');
  const noteA = createNote(winA, { blockKey: 'b1', orderTuple: [0, 0, 0], quote: '段落一', comment: '窗口 A 草稿' });

  const winB = open();
  winB.switchConversation('shared-clear');
  // 窗口 B 新增一条草稿并落盘，窗口 A 尚未收到 storage 同步事件
  const noteB = createNote(winB, { blockKey: 'b2', orderTuple: [0, 1, 0], quote: '段落二', comment: '窗口 B 新草稿' });

  // 窗口 A 执行 clearAll，只应删除 noteA，绝不可用 A 的旧内存覆盖掉存储里 B 的 noteB
  const cleared = winA.clearAll();
  assert.equal(cleared.clearedCount, 1);
  assert.equal(cleared.canUndoBulk, true);

  const reloadedAfterClear = open();
  reloadedAfterClear.switchConversation('shared-clear');
  assert.equal(reloadedAfterClear.getById(noteA.id), null, '窗口 A 明确删除的 noteA 应被移除');
  assert.equal(reloadedAfterClear.getById(noteB.id)?.comment, '窗口 B 新草稿', '窗口 B 刚保存的 noteB 必须完整保留');

  // 窗口 A 撤销清空后，两条草稿都应完整保留
  const undone = winA.undoBulk();
  assert.equal(undone.restoredCount, 1);
  const reloadedAfterUndo = open();
  reloadedAfterUndo.switchConversation('shared-clear');
  assert.equal(reloadedAfterUndo.getById(noteA.id)?.comment, '窗口 A 草稿');
  assert.equal(reloadedAfterUndo.getById(noteB.id)?.comment, '窗口 B 新草稿');
});

test('守卫：双窗口同步时 A 窗口清空的批注在 B 窗口 reloadFromStorage 或新增批注时绝不复活', () => {
  const { open } = createStorage();
  const winA = open();
  winA.switchConversation('shared-no-resurrect');
  const noteOld = createNote(winA, { blockKey: 'b1', orderTuple: [0, 0, 0], quote: '旧段落', comment: '准备清空的旧批注' });

  const winB = open();
  winB.switchConversation('shared-no-resurrect');
  assert.equal(winB.getById(noteOld.id)?.comment, '准备清空的旧批注');

  // 窗口 A 清空旧批注，窗口 B 收到 storage 同步事件并再新增一条新批注
  winA.clearAll();
  winB.reloadFromStorage();
  assert.equal(winB.getById(noteOld.id), null, 'reloadFromStorage 必须同步移除另一窗口已清空的旧批注');

  const noteNew = createNote(winB, { blockKey: 'b2', orderTuple: [0, 1, 0], quote: '新段落', comment: '窗口 B 新批注' });
  const reloaded = open();
  reloaded.switchConversation('shared-no-resurrect');
  assert.equal(reloaded.getById(noteOld.id), null, '窗口 B 新增批注后绝不可把窗口 A 已清空的旧批注写回复活');
  assert.equal(reloaded.getById(noteNew.id)?.comment, '窗口 B 新批注');

  // 如果窗口 A 撤销清空，窗口 B 再次同步时应能正常恢复
  winA.undoBulk();
  winB.reloadFromStorage();
  assert.equal(winB.getById(noteOld.id)?.comment, '准备清空的旧批注');
  assert.equal(winB.getById(noteNew.id)?.comment, '窗口 B 新批注');
});
