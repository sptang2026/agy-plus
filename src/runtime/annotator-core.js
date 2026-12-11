function annotationOrderNumber(value) {
  try {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
  } catch {
    return 0;
  }
}

function annotationOrderTuple(tuple) {
  if (!Array.isArray(tuple)) return [0, 0, 0];
  return [0, 1, 2].map((index) => annotationOrderNumber(tuple[index]));
}

function normalizeAttachmentNames(names) {
  if (!Array.isArray(names)) return [];
  return names
    .map((n) => String(n ?? '').trim())
    .filter((n) => n.length > 0);
}

function normalizeNoteQuoteMode(mode) {
  return mode === 'none' || mode === 'anchor' || mode === 'full' ? mode : null;
}

function normalizeNoteStatus(status) {
  return status === 'sent' ? 'sent' : 'draft';
}

function hasAnnotationContent(note) {
  const hasComment = typeof note?.comment === 'string' && note.comment.trim().length > 0;
  const hasFiles = Array.isArray(note?.attachmentNames) && note.attachmentNames.length > 0;
  return hasComment || hasFiles;
}

function isReadyAnnotation(note) {
  return normalizeNoteStatus(note?.status) !== 'sent' && hasAnnotationContent(note);
}

function isSentAnnotation(note) {
  return normalizeNoteStatus(note?.status) === 'sent' && hasAnnotationContent(note);
}

function isPersistableAnnotation(note) {
  return hasAnnotationContent(note);
}

export function compareAnnotationOrder(a, b) {
  const aOrder = annotationOrderTuple(a.orderTuple);
  const bOrder = annotationOrderTuple(b.orderTuple);
  for (let index = 0; index < aOrder.length; index += 1) {
    const difference = aOrder[index] - bOrder[index];
    if (difference) return difference;
  }

  const timeDifference = annotationOrderNumber(a.createdAt) - annotationOrderNumber(b.createdAt);
  if (timeDifference) return timeDifference;

  const aId = String(a.id ?? '');
  const bId = String(b.id ?? '');
  if (aId < bId) return -1;
  if (aId > bId) return 1;
  return 0;
}

export function formatQuoteAnchor(rawQuote) {
  const cleaned = String(rawQuote ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const chars = Array.from(cleaned);
  let asciiCount = 0;
  for (const ch of chars) {
    if (ch.charCodeAt(0) <= 0x7f) asciiCount += 1;
  }
  const isAsciiHeavy = asciiCount / chars.length > 0.6;
  const maxFullLen = isAsciiHeavy ? 44 : 26;
  if (chars.length <= maxFullLen) return cleaned;
  const headLen = isAsciiHeavy ? 20 : 12;
  const tailLen = isAsciiHeavy ? 16 : 10;
  const head = chars.slice(0, headLen).join('').trimEnd();
  const tail = chars.slice(-tailLen).join('').trimStart();
  return `${head}…${tail}`;
}

export function formatAnnotationsPayload(
  annotations,
  extraUserText = '',
  lang = 'zh',
  { quoteMode = 'anchor' } = {}
) {
  const extra = String(extraUserText).trim();
  const ready = annotations.filter(isReadyAnnotation).sort(compareAnnotationOrder);
  if (!ready.length) return extra;

  const defaultMode = normalizeNoteQuoteMode(quoteMode) ?? 'anchor';
  const labels = lang === 'en'
    ? {
        intro: 'Here are my inline annotations on your response above:',
        quote: 'Quote:',
        anchorPrefix: 'Target: "',
        anchorSuffix: '"',
        note: 'Note: ',
        attachments: 'Attachments: ',
        onlyAttachments: '(See attached files)',
        extra: 'Additional note:',
      }
    : {
        intro: '针对你上面的回复，我的逐条批注如下：',
        quote: '原文：',
        anchorPrefix: '定位「',
        anchorSuffix: '」',
        note: '批注：',
        attachments: '附件：',
        onlyAttachments: '（请查看本条附带的图片/文件）',
        extra: '补充说明：',
      };

  const resolvedModes = ready.map((note) => normalizeNoteQuoteMode(note.quoteMode) ?? defaultMode);
  const anyWithQuote = resolvedModes.some((m) => m !== 'none');

  // 全部为「仅发批注」：完全不带原文与定位，多条自动编号分段，主输入框额外文字排在最后
  if (!anyWithQuote) {
    const useNumbering = ready.length > 1;
    const sections = ready.map((note, index) => {
      const commentText = typeof note.comment === 'string' ? note.comment.trim() : '';
      const files = normalizeAttachmentNames(note.attachmentNames);
      const body = commentText || labels.onlyAttachments;
      const lines = [useNumbering ? `${index + 1}. ${body}` : body];
      if (files.length > 0) {
        lines.push(`${labels.attachments}${files.join('、')}`);
      }
      return lines.join('\n');
    });
    if (extra) sections.push(extra);
    return sections.join('\n\n');
  }

  // 含至少一条「精简定位」或「完整原文」：支持单条混排（各自按自己的模式输出），主输入框额外文字排在最后
  const sections = ready.map((note, index) => {
    const effMode = resolvedModes[index];
    const commentText = typeof note.comment === 'string' ? note.comment.trim() : '';
    const files = normalizeAttachmentNames(note.attachmentNames);
    const body = commentText || labels.onlyAttachments;
    let lines;
    if (effMode === 'none') {
      lines = [`${index + 1}. ${body}`];
    } else if (effMode === 'full') {
      const quote = note.quote.replace(/\r\n/g, '\n').trim();
      lines = [
        `${index + 1}. ${labels.quote}`,
        quote.split('\n').map((line) => '> ' + line).join('\n'),
        `${labels.note}${body}`,
      ];
    } else {
      const quote = note.quote.replace(/\r\n/g, '\n').trim();
      lines = [
        `${index + 1}. ${labels.anchorPrefix}${formatQuoteAnchor(quote)}${labels.anchorSuffix}`,
        `${labels.note}${body}`,
      ];
    }
    if (files.length > 0) {
      lines.push(`${labels.attachments}${files.join('、')}`);
    }
    return lines.join('\n');
  });
  if (extra) sections.push(`${labels.extra}\n${extra}`);
  return [labels.intro, ...sections].join('\n\n');
}

export function parseFormattedAnnotationMessage(rawText) {
  const normalized = String(rawText ?? '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return null;

  const zhIntro = '针对你上面的回复，我的逐条批注如下：';
  const enIntro = 'Here are my inline annotations on your response above:';
  let lang = null;
  let rest = '';
  if (normalized.startsWith(`${zhIntro}\n\n`)) {
    lang = 'zh';
    rest = normalized.slice(zhIntro.length + 2).trim();
  } else if (normalized.startsWith(`${enIntro}\n\n`)) {
    lang = 'en';
    rest = normalized.slice(enIntro.length + 2).trim();
  } else {
    return null;
  }
  if (!rest) return null;

  const extraHeader = lang === 'zh' ? '补充说明：\n' : 'Additional note:\n';
  const attPrefix = lang === 'zh' ? '附件：' : 'Attachments: ';
  const chunks = rest.split(/\n\n(?=\d+\.\s|补充说明：\n|Additional note:\n)/);
  const items = [];
  let extra = '';

  for (const rawChunk of chunks) {
    const chunk = rawChunk.trim();
    if (!chunk) continue;
    if (chunk.startsWith(extraHeader)) {
      extra = chunk.slice(extraHeader.length).trim();
      continue;
    }

    const numMatch = chunk.match(/^(\d+)\.\s+([\s\S]+)$/);
    if (!numMatch) return null;
    const index = Number(numMatch[1]);
    let body = numMatch[2];
    let attachments = [];

    const bodyLines = body.split('\n');
    const lastLine = bodyLines[bodyLines.length - 1] || '';
    if (lastLine.startsWith(attPrefix)) {
      attachments = lastLine
        .slice(attPrefix.length)
        .split('、')
        .map((s) => s.trim())
        .filter(Boolean);
      bodyLines.pop();
      body = bodyLines.join('\n');
    }

    const anchorMatch =
      lang === 'zh'
        ? body.match(/^定位「([^\n]+)」\n批注：([\s\S]*)$/)
        : body.match(/^Target: "([^\n]+)"\nNote: ([\s\S]*)$/);
    if (anchorMatch) {
      items.push({
        index,
        mode: 'anchor',
        quote: anchorMatch[1].trim(),
        comment: anchorMatch[2].trim(),
        attachments,
      });
      continue;
    }

    const fullMatch =
      lang === 'zh'
        ? body.match(/^原文：\n((?:>[^\n]*(?:\n|$))+?)批注：([\s\S]*)$/)
        : body.match(/^Quote:\n((?:>[^\n]*(?:\n|$))+?)Note: ([\s\S]*)$/);
    if (fullMatch) {
      const quote = fullMatch[1]
        .replace(/\n$/, '')
        .split('\n')
        .map((line) => line.replace(/^>\s?/, ''))
        .join('\n')
        .trim();
      items.push({
        index,
        mode: 'full',
        quote,
        comment: fullMatch[2].trim(),
        attachments,
      });
      continue;
    }

    items.push({
      index,
      mode: 'none',
      quote: '',
      comment: body.trim(),
      attachments,
    });
  }

  if (items.length === 0) return null;
  return { lang, items, extra };
}

function copyAnnotation({ undoStack, ...note }) {
  return {
    ...note,
    orderTuple: [...note.orderTuple],
    attachmentNames: normalizeAttachmentNames(note.attachmentNames),
    quoteMode: normalizeNoteQuoteMode(note.quoteMode),
    status: normalizeNoteStatus(note.status),
    sentAt: Number.isFinite(note.sentAt) ? note.sentAt : null,
  };
}

function isStoredAnnotation(note) {
  return isPersistableAnnotation(note)
    && typeof note.id === 'string' && note.id.trim().length > 0
    && typeof note.blockKey === 'string'
    && Array.isArray(note.orderTuple) && note.orderTuple.length === 3
    && note.orderTuple.every(Number.isFinite)
    && typeof note.quote === 'string' && note.quote.trim().length > 0
    && typeof note.isSelection === 'boolean'
    && Number.isFinite(note.createdAt)
    && Number.isFinite(note.updatedAt);
}

export function createAnnotationStore({
  storagePrefix = 'agZhAnnotations:',
  readStorage = (key) => globalThis.window?.localStorage?.getItem(key) ?? null,
  writeStorage = (key, value) => globalThis.window?.localStorage?.setItem(key, value),
  removeStorage = (key) => globalThis.window?.localStorage?.removeItem(key),
  maxUndoPerNote = 20,
  maxNotesPerConv = 200,
  now = () => Date.now(),
} = {}) {
  const defaultConversationId = '__default__';
  let conversationId = defaultConversationId;
  let notes;
  let dirty = false;
  let deletedIds = new Set();
  let syncedVersions = new Map();
  let bulkUndo = null;
  const instanceTag = Math.random().toString(36).slice(2, 6);
  let idSequence = 0;

  function loadNotes() {
    const loaded = new Map();
    try {
      const stored = JSON.parse(readStorage(storagePrefix + conversationId));
      if (!Array.isArray(stored)) return loaded;
      for (const note of stored) {
        if (!isStoredAnnotation(note) || loaded.has(note.id)) continue;
        const { id, blockKey, orderTuple, quote, isSelection, comment, createdAt, updatedAt } = note;
        loaded.set(id, {
          id,
          blockKey,
          orderTuple,
          quote,
          isSelection,
          comment,
          attachmentNames: normalizeAttachmentNames(note.attachmentNames),
          quoteMode: normalizeNoteQuoteMode(note.quoteMode),
          status: normalizeNoteStatus(note.status),
          sentAt: Number.isFinite(note.sentAt) ? note.sentAt : null,
          createdAt,
          updatedAt,
          undoStack: [],
        });
      }
    } catch {
      // Invalid JSON or unavailable storage leaves the conversation usable in memory.
    }
    return loaded;
  }

  function currentNotes() {
    if (!notes) {
      notes = loadNotes();
      syncedVersions = new Map([...notes.values()].map((n) => [n.id, n.updatedAt]));
    }
    return notes;
  }

  function readyNotes() {
    return [...currentNotes().values()].filter(isReadyAnnotation);
  }

  function sentNotes() {
    return [...currentNotes().values()].filter(isSentAnnotation);
  }

  function persistableNotes() {
    return [...currentNotes().values()].filter(isPersistableAnnotation);
  }

  function reconcileExternalNotes(external) {
    if (!notes) {
      notes = external;
      syncedVersions = new Map([...external.values()].map((n) => [n.id, n.updatedAt]));
      return;
    }
    // 同步外部窗口已删除/清空的条目：仅移除此前已同步过且本窗口未修改过的条目，绝不误删本窗口新建或刚改过的草稿
    for (const [localId, localNote] of Array.from(notes.entries())) {
      if (!external.has(localId) && syncedVersions.has(localId) && syncedVersions.get(localId) === localNote.updatedAt) {
        notes.delete(localId);
        syncedVersions.delete(localId);
      }
    }
    for (const [extId, extNote] of external.entries()) {
      if (deletedIds.has(extId)) continue;
      const local = notes.get(extId);
      if (!local || extNote.updatedAt > local.updatedAt) {
        notes.set(extId, extNote);
        syncedVersions.set(extId, extNote.updatedAt);
      }
    }
  }

  function persist({ mergeExternal = true } = {}) {
    dirty = false;
    const key = storagePrefix + conversationId;
    if (mergeExternal && notes) {
      reconcileExternalNotes(loadNotes());
    }
    const list = persistableNotes();
    try {
      if (list.length) {
        const serialized = JSON.stringify(list.map(copyAnnotation));
        writeStorage(key, serialized);
        // 仅在底层存储真实持久化成功（能读回）时记录已同步版本，避免无存储环境（如沙盒/禁用 localStorage）误把内存条目当外部删除
        if (readStorage(key) === serialized) {
          syncedVersions = new Map(list.map((n) => [n.id, n.updatedAt]));
        }
      } else {
        removeStorage(key);
        if (readStorage(key) === null) {
          syncedVersions = new Map();
        }
      }
    } catch {
      // Storage can be disabled or full. Keep the current edits in memory.
    }
  }

  function recordCommentUndo(note) {
    const stack = note.undoStack;
    if (maxUndoPerNote <= 0 || stack.at(-1) === note.comment) return;
    stack.push(note.comment);
    if (stack.length > maxUndoPerNote) stack.splice(0, stack.length - maxUndoPerNote);
  }

  function saveComment(note, comment) {
    note.comment = comment;
    note.updatedAt = now();
    persist();
  }

  function rememberBulkUndo() {
    const list = persistableNotes();
    if (list.length) {
      bulkUndo = list.map((note) => ({ ...copyAnnotation(note), undoStack: [...note.undoStack] }));
    }
  }

  function getAllAnnotations() {
    return [...currentNotes().values()].sort(compareAnnotationOrder).map(copyAnnotation);
  }

  function getReadyAnnotations() {
    return readyNotes().sort(compareAnnotationOrder).map(copyAnnotation);
  }

  function getSentAnnotations() {
    return sentNotes().sort(compareAnnotationOrder).map(copyAnnotation);
  }

  return {
    getConversationId() {
      return conversationId;
    },

    switchConversation(convId) {
      const nextId = String(convId ?? '').trim() || defaultConversationId;
      if (nextId !== conversationId) {
        if (notes && dirty) persist();
        bulkUndo = null;
        deletedIds = new Set();
        syncedVersions = new Map();
        conversationId = nextId;
        notes = undefined;
        dirty = false;
      }
      return getAllAnnotations();
    },

    reloadFromStorage() {
      reconcileExternalNotes(loadNotes());
      return getAllAnnotations();
    },

    createDraft({ blockKey, orderTuple, quote, isSelection = false, comment = '' }) {
      const rawQuote = String(quote ?? '');
      const active = currentNotes();
      if (!rawQuote.trim()) return null;
      if (active.size >= maxNotesPerConv) {
        // 优先温和淘汰最早一条已发送历史记录，确保新批注不受历史记录数量影响
        const oldestSent = sentNotes().sort(
          (a, b) => annotationOrderNumber(a.sentAt || a.createdAt) - annotationOrderNumber(b.sentAt || b.createdAt)
        )[0];
        if (oldestSent) {
          active.delete(oldestSent.id);
          deletedIds.add(oldestSent.id);
        } else {
          return null;
        }
      }

      const timestamp = now();
      let id;
      do {
        idSequence += 1;
        id = `${timestamp}-${instanceTag}-${idSequence}`;
      } while (active.has(id) || bulkUndo?.some((note) => note.id === id));
      const note = {
        id,
        blockKey: String(blockKey ?? ''),
        orderTuple: annotationOrderTuple(orderTuple),
        quote: rawQuote,
        isSelection: Boolean(isSelection),
        comment: String(comment ?? ''),
        attachmentNames: [],
        quoteMode: null,
        status: 'draft',
        sentAt: null,
        createdAt: timestamp,
        updatedAt: timestamp,
        undoStack: [],
      };
      active.set(id, note);
      if (isReadyAnnotation(note)) persist();
      return copyAnnotation(note);
    },

    findByBlockKey(blockKey, { isSelection = false, includeSent = false } = {}) {
      for (const note of currentNotes().values()) {
        if (!includeSent && normalizeNoteStatus(note.status) === 'sent') continue;
        if (note.blockKey === blockKey && note.isSelection === isSelection) return copyAnnotation(note);
      }
      return null;
    },

    getById(id) {
      const note = currentNotes().get(id);
      return note ? copyAnnotation(note) : null;
    },

    updateComment(id, nextText, { recordUndo = false } = {}) {
      const note = currentNotes().get(id);
      if (!note) return null;

      const comment = String(nextText ?? '');
      if (comment.trim().length > 0) bulkUndo = null;
      if (recordUndo && note.comment !== comment) recordCommentUndo(note);
      saveComment(note, comment);
      return copyAnnotation(note);
    },

    setAttachmentNames(id, names) {
      const note = currentNotes().get(id);
      if (!note) return null;
      note.attachmentNames = normalizeAttachmentNames(names);
      if (note.attachmentNames.length > 0) bulkUndo = null;
      note.updatedAt = now();
      persist();
      return copyAnnotation(note);
    },

    setNoteQuoteMode(id, mode) {
      const note = currentNotes().get(id);
      if (!note) return null;
      note.quoteMode = normalizeNoteQuoteMode(mode);
      note.updatedAt = now();
      if (isReadyAnnotation(note)) persist();
      return copyAnnotation(note);
    },

    clearAllNoteQuoteModes() {
      const active = currentNotes();
      let changed = false;
      for (const note of active.values()) {
        if (normalizeNoteStatus(note.status) === 'sent') continue;
        if (note.quoteMode !== null) {
          note.quoteMode = null;
          note.updatedAt = now();
          changed = true;
        }
      }
      if (changed) persist();
      return changed;
    },

    clearComment(id) {
      const note = currentNotes().get(id);
      if (!note?.comment) return { cleared: false, previous: '' };

      const previous = note.comment;
      recordCommentUndo(note);
      saveComment(note, '');
      return { cleared: true, previous };
    },

    undoComment(id) {
      const note = currentNotes().get(id);
      if (!note?.undoStack.length) return { restored: false, comment: note?.comment ?? '' };

      const comment = note.undoStack.pop();
      saveComment(note, comment);
      return { restored: true, comment };
    },

    canUndoComment(id) {
      return Boolean(currentNotes().get(id)?.undoStack.length);
    },

    finalizeEdit(id) {
      const active = currentNotes();
      const note = active.get(id);
      if (!note) return { kept: false, removed: false };
      if (!isReadyAnnotation(note)) {
        active.delete(id);
        return { kept: false, removed: true };
      }

      persist();
      return { kept: true, removed: false, note: copyAnnotation(note) };
    },

    syncBlockAnchor(id, { blockKey, orderTuple }) {
      const note = currentNotes().get(id);
      if (!note) return null;

      const nextBlockKey = String(blockKey ?? note.blockKey);
      const nextOrder = orderTuple === undefined ? note.orderTuple : annotationOrderTuple(orderTuple);
      if (nextBlockKey !== note.blockKey || nextOrder.some((value, index) => value !== note.orderTuple[index])) {
        note.blockKey = nextBlockKey;
        note.orderTuple = nextOrder;
        note.updatedAt = now();
        persist();
      }
      return copyAnnotation(note);
    },

    removeAnnotation(id) {
      const active = currentNotes();
      const note = active.get(id);
      if (!note) return { removed: false, canUndoBulk: bulkUndo !== null };
      const wasPersistable = isPersistableAnnotation(note);
      if (wasPersistable) rememberBulkUndo();
      active.delete(id);
      deletedIds.add(id);
      persist();
      return { removed: true, canUndoBulk: wasPersistable && bulkUndo !== null };
    },

    clearAll() {
      const active = currentNotes();
      const drafts = [...active.values()].filter((n) => normalizeNoteStatus(n.status) !== 'sent');
      const clearedCount = drafts.length;
      if (clearedCount === 0) {
        return { clearedCount: 0, canUndoBulk: bulkUndo !== null };
      }
      rememberBulkUndo();
      for (const n of drafts) {
        active.delete(n.id);
        deletedIds.add(n.id);
      }
      // 只提交本次明确删除的草稿 ID，仍合并外部存储，避免覆盖另一窗口尚未同步的新草稿
      persist();
      return { clearedCount, canUndoBulk: bulkUndo !== null };
    },

    canUndoBulk() {
      return bulkUndo !== null;
    },

    undoBulk() {
      if (!bulkUndo) return { restoredCount: 0 };

      const restoredCount = bulkUndo.length;
      const active = currentNotes();
      for (const note of bulkUndo) {
        deletedIds.delete(note.id);
        active.set(note.id, note);
      }
      bulkUndo = null;
      persist();
      return { restoredCount };
    },

    getAllAnnotations,
    getReadyAnnotations,
    getSentAnnotations,

    buildSendPayload(extraUserText = '', lang = 'zh', options = {}) {
      return formatAnnotationsPayload(getReadyAnnotations(), extraUserText, lang, options);
    },

    parseFormattedMessage: parseFormattedAnnotationMessage,

    markSentAndClear(sentSnapshot = null) {
      const active = currentNotes();
      const ts = now();
      if (Array.isArray(sentSnapshot) && sentSnapshot.length > 0) {
        for (const item of sentSnapshot) {
          const cur = active.get(item.id);
          if (cur && cur.updatedAt === item.updatedAt && isReadyAnnotation(cur)) {
            cur.status = 'sent';
            cur.sentAt = ts;
            cur.updatedAt = ts;
            cur.undoStack = [];
          }
        }
        bulkUndo = null;
        persist();
        return;
      }
      for (const [id, note] of Array.from(active.entries())) {
        if (normalizeNoteStatus(note.status) === 'sent') continue;
        if (isReadyAnnotation(note)) {
          note.status = 'sent';
          note.sentAt = ts;
          note.updatedAt = ts;
          note.undoStack = [];
        } else {
          active.delete(id);
          deletedIds.add(id);
        }
      }
      bulkUndo = null;
      persist();
    },
  };
}
