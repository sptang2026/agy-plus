/**
 * Google AI Studio 本地 API Key (BYOK) 用量与费用离线估算模块
 * - 零外部依赖，仅只读解析本机 ~/.gemini/antigravity/conversations/*.db
 * - 通过 Gemini Developer API 响应特征（usage metadata 含 responseId）精准区分付费 API Key 与谷歌订阅调用
 * - 绝不读取、接触或落盘任何 API Key 密钥
 */
import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isValidConversationId, parseProtoFields } from './telemetry-context.mjs';

const require = createRequire(import.meta.url);
let cachedDatabaseSync;
function getDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    cachedDatabaseSync = require('node:sqlite')?.DatabaseSync ?? null;
  } catch {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

const UTF8 = new TextDecoder('utf-8', { fatal: false });
const ONE_MILLION = 1_000_000;
const CARBON_STANDARD_START_MS = Date.UTC(2026, 11, 1);
const FLASH_STANDARD_START_MS = Date.UTC(2027, 0, 1);
const MAX_TRACKED_REQUEST_IDS = 64;

/**
 * Google AI Studio / Gemini Developer API 公开单价（美元 / 百万 Token）
 * - output 含深度思考（thinking）Token
 * - Gemini 4 隐式缓存读取享 95% 折扣（输入价 × 0.05）
 * - Gemini 3.x / 2.5 缓存读取享 90% 折扣（输入价 × 0.10）
 */
export function resolveGeminiModelRates(modelName, timestampMs = Date.now(), promptTokens = 0) {
  const norm = String(modelName ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, ' ')
    .trim();
  if (!norm) return null;

  // Gemini 4 Carbon / Argon（2026-12-01 前优惠价 $2/$10，2026-12-01 起标准价 $4/$20）
  if (/\bgemini\s*4\s*(?:carbon|argon)\b/.test(norm)) {
    const isStandard = !Number.isFinite(timestampMs) || timestampMs >= CARBON_STANDARD_START_MS;
    return {
      label: norm.includes('argon') ? 'Gemini 4 Argon' : 'Gemini 4 Carbon',
      input: isStandard ? 4.0 : 2.0,
      cachedInput: isStandard ? 0.2 : 0.1,
      output: isStandard ? 20.0 : 10.0,
    };
  }
  if (/\bgemini\s*4\s*neon\b/.test(norm)) {
    return { label: 'Gemini 4 Neon', input: 3.0, cachedInput: 0.15, output: 15.0 };
  }
  if (/\bgemini\s*4\s*hydrogen\b/.test(norm)) {
    return { label: 'Gemini 4 Hydrogen', input: 1.5, cachedInput: 0.075, output: 7.5 };
  }

  // Gemini 3.1 Pro（按上下文长度 200K 分档）
  if (/\bgemini\s*3(?:\.1)?\s*pro\b/.test(norm)) {
    const longPrompt = Number.isFinite(promptTokens) && promptTokens > 200_000;
    return {
      label: 'Gemini 3.1 Pro',
      input: longPrompt ? 4.0 : 2.0,
      cachedInput: longPrompt ? 0.4 : 0.2,
      output: longPrompt ? 18.0 : 12.0,
    };
  }

  // Gemini 3.6 / 3.7 / 3.8 Flash（2026-12-31 前优惠价，2027-01-01 起标准价）
  if (/\bgemini\s*3\.[678]\s*flash\b/.test(norm)) {
    const isStandard = Number.isFinite(timestampMs) && timestampMs >= FLASH_STANDARD_START_MS;
    const verMatch = norm.match(/gemini\s*(3\.[678])\s*flash/);
    const label = verMatch ? `Gemini ${verMatch[1]} Flash` : 'Gemini 3.8 Flash';
    return {
      label,
      input: isStandard ? 1.5 : 0.75,
      cachedInput: isStandard ? 0.15 : 0.075,
      output: isStandard ? 7.5 : 3.75,
    };
  }

  // Gemini 3 Flash Preview（官方标准价：$0.50 / $0.05 / $3.00）
  if (/\bgemini\s*3(?:\.0)?\s*flash\b/.test(norm)) {
    return { label: 'Gemini 3 Flash', input: 0.5, cachedInput: 0.05, output: 3.0 };
  }

  // Gemini 2.5 Pro / Flash 兼容
  if (/\bgemini\s*2\.5\s*pro\b/.test(norm)) {
    const longPrompt = Number.isFinite(promptTokens) && promptTokens > 200_000;
    return {
      label: 'Gemini 2.5 Pro',
      input: longPrompt ? 2.5 : 1.25,
      cachedInput: longPrompt ? 0.25 : 0.125,
      output: longPrompt ? 15.0 : 10.0,
    };
  }
  if (/\bgemini\s*2\.5\s*flash\s*lite\b/.test(norm)) {
    return { label: 'Gemini 2.5 Flash-Lite', input: 0.1, cachedInput: 0.01, output: 0.4 };
  }
  if (/\bgemini\s*2\.5\s*flash\b/.test(norm)) {
    return { label: 'Gemini 2.5 Flash', input: 0.3, cachedInput: 0.03, output: 2.5 };
  }

  return null;
}

export function estimateGeminiApiCostUsd({ modelName, uncachedIn = 0, cachedIn = 0, totalOut = 0, timestampMs = Date.now() }) {
  const safeUncached = Number.isFinite(uncachedIn) && uncachedIn > 0 ? uncachedIn : 0;
  const safeCached = Number.isFinite(cachedIn) && cachedIn > 0 ? cachedIn : 0;
  const safeOut = Number.isFinite(totalOut) && totalOut > 0 ? totalOut : 0;
  const rates = resolveGeminiModelRates(modelName, timestampMs, safeUncached + safeCached);
  if (!rates) return { costUsd: 0, priced: false, modelLabel: String(modelName || 'Unknown').trim() || 'Unknown' };
  const costUsd =
    (safeUncached * rates.input + safeCached * rates.cachedInput + safeOut * rates.output) / ONE_MILLION;
  return { costUsd, priced: true, modelLabel: rates.label };
}

function valueAt(fields, field, type) {
  return fields.get(field)?.findLast((item) => item.wireType === type)?.value;
}

function decodeLabel(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 640) return '';
  return UTF8.decode(bytes).replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 160);
}

function readVarint(buf, offset) {
  let value = 0n;
  for (let i = 0; i < 10 && offset < buf.length; i++) {
    const byte = buf[offset++];
    if (i === 9 && byte > 1) break;
    value |= BigInt(byte & 0x7f) << BigInt(7 * i);
    if (byte < 0x80) return { value: value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value, next: offset };
  }
  return null;
}

function readStepIndices(fields) {
  const indices = [];
  for (const { wireType, value } of fields.get(2) ?? []) {
    if (wireType === 0 && Number.isSafeInteger(value)) indices.push(value);
    if (wireType !== 2) continue;
    let offset = 0;
    while (offset < value.length) {
      const item = readVarint(value, offset);
      if (!item) break;
      offset = item.next;
      if (Number.isSafeInteger(item.value)) indices.push(item.value);
    }
  }
  return indices;
}

function hasGeminiApiResponseId(usageFields) {
  const entries = usageFields.get(8);
  if (!entries || !entries.length) return false;
  for (const item of entries) {
    if (item.wireType !== 2) continue;
    const kv = parseProtoFields(item.value);
    const keyBytes = valueAt(kv, 1, 2);
    if (keyBytes && decodeLabel(keyBytes) === 'responseId') {
      const valBytes = valueAt(kv, 2, 2);
      if (valBytes && valBytes.length > 0) return true;
    }
  }
  return false;
}

/**
 * 解析单行 gen_metadata：仅在命中 Google AI Studio API Key (responseId) 特征且有有效 Token 时返回记录
 */
export function parseApiUsageRow(row) {
  const fields = parseProtoFields(row instanceof Uint8Array ? row : row?.data);
  const model = parseProtoFields(valueAt(fields, 1, 2));
  const usage = parseProtoFields(valueAt(model, 4, 2));
  if (!hasGeminiApiResponseId(usage)) return null;

  const count = (field) => {
    const value = valueAt(usage, field, 0);
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  };
  const uncachedIn = count(2);
  const cachedIn = count(5);
  const totalOut = count(3);
  if (uncachedIn + cachedIn + totalOut <= 0) return null;

  const thinking = count(9);
  const output = count(10) || Math.max(0, totalOut - thinking);
  const modelId = decodeLabel(valueAt(model, 19, 2));
  const modelDisplayName = decodeLabel(valueAt(model, 21, 2));
  const stepIndices = readStepIndices(fields);

  return {
    modelName: modelId || modelDisplayName || 'gemini',
    modelDisplayName: modelDisplayName || modelId || 'Gemini',
    uncachedIn,
    cachedIn,
    totalOut,
    thinking,
    output,
    stepIndices,
  };
}

function stepActivityMs(metadata) {
  if (!(metadata instanceof Uint8Array) || !metadata.length) return null;
  const fields = parseProtoFields(metadata);
  let latest = null;
  for (const field of [1, 6, 7, 8, 32]) {
    const ts = parseProtoFields(valueAt(fields, field, 2));
    const seconds = valueAt(ts, 1, 0);
    const nanos = valueAt(ts, 2, 0) ?? 0;
    if (!Number.isSafeInteger(seconds) || seconds <= 1_000_000_000 || seconds > 253_402_300_799) continue;
    const safeNanos = Number.isInteger(nanos) && nanos >= 0 && nanos <= 999_999_999 ? nanos : 0;
    latest = Math.max(latest ?? 0, seconds * 1000 + Math.floor(safeNanos / 1_000_000));
  }
  return latest;
}

function fileStat(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) return null;
  return stat;
}

function statKey(stat) {
  return stat ? `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` : '';
}

function databaseState(dbPath) {
  const db = fileStat(dbPath);
  if (!db) return null;
  const wal = fileStat(`${dbPath}-wal`);
  const shm = fileStat(`${dbPath}-shm`);
  const journal = fileStat(`${dbPath}-journal`);
  const latestMtimeMs = Math.max(db.mtimeMs, wal?.mtimeMs ?? 0);
  return {
    key: `${statKey(db)}/${statKey(wal)}/${statKey(shm)}/${statKey(journal)}`,
    latestMtimeMs,
    walPresent: Boolean(wal?.size),
    shmPresent: Boolean(shm?.size),
    journalPresent: Boolean(journal?.size),
  };
}

function openReadOnlyDatabase(DatabaseSyncCtor, dbPath, walPresent) {
  if (walPresent) {
    return new DatabaseSyncCtor(dbPath, { readOnly: true });
  }
  const uri = `file:${dbPath.split('/').map(encodeURIComponent).join('/')}?immutable=1`;
  try {
    return new DatabaseSyncCtor(uri, { readOnly: true });
  } catch {
    return new DatabaseSyncCtor(dbPath, { readOnly: true });
  }
}

function readConversationApiRecords(dbPath, state, DatabaseSyncCtor) {
  if (!DatabaseSyncCtor) return null;
  // 存在未落盘日志或缺失 SHM 时返回 null（由调用方保留上次有效缓存并标记部分统计，绝不覆写为空）
  if (state.journalPresent || (state.walPresent && !state.shmPresent)) return null;
  const db = openReadOnlyDatabase(DatabaseSyncCtor, dbPath, state.walPresent);
  try {
    db.exec('BEGIN');
    const rawRecords = [];
    for (const row of db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').iterate()) {
      const parsed = parseApiUsageRow(row);
      if (parsed) rawRecords.push(parsed);
    }
    if (!rawRecords.length) return [];

    // 仅在存在 API Key 调用记录时读取 steps 时间戳，最大程度减少 I/O
    const stepTimeMap = new Map();
    const columns = new Set(db.prepare('PRAGMA table_info(steps)').all().map((c) => c.name));
    if (columns.has('idx') && columns.has('metadata')) {
      for (const sr of db.prepare('SELECT idx, metadata FROM steps WHERE length(metadata) > 0').iterate()) {
        const ts = stepActivityMs(sr.metadata);
        if (ts !== null) stepTimeMap.set(sr.idx, ts);
      }
    }

    const resolvedTimes = rawRecords.map((rec) => {
      for (let i = rec.stepIndices.length - 1; i >= 0; i--) {
        const hit = stepTimeMap.get(rec.stepIndices[i]);
        if (hit !== undefined) return hit;
      }
      return null;
    });
    // 缺时间戳时仅回退到同一会话相邻的真实步骤时间，避免用整库 mtime 把旧记录误挪到今日/本月
    let prevKnown = null;
    for (let i = 0; i < resolvedTimes.length; i++) {
      if (resolvedTimes[i] !== null) prevKnown = resolvedTimes[i];
      else if (prevKnown !== null) resolvedTimes[i] = prevKnown;
    }
    let nextKnown = null;
    for (let i = resolvedTimes.length - 1; i >= 0; i--) {
      if (resolvedTimes[i] !== null) nextKnown = resolvedTimes[i];
      else if (nextKnown !== null) resolvedTimes[i] = nextKnown;
    }

    return rawRecords.map((rec, index) => {
      const timestampMs = resolvedTimes[index];
      const est = estimateGeminiApiCostUsd({
        modelName: rec.modelName,
        uncachedIn: rec.uncachedIn,
        cachedIn: rec.cachedIn,
        totalOut: rec.totalOut,
        timestampMs: timestampMs ?? undefined,
      });
      return {
        timestampMs,
        modelLabel: est.modelLabel,
        priced: est.priced,
        requests: 1,
        uncachedIn: rec.uncachedIn,
        cachedIn: rec.cachedIn,
        totalOut: rec.totalOut,
        output: rec.output,
        thinking: rec.thinking,
        costUsd: est.costUsd,
      };
    });
  } finally {
    db.close();
  }
}

function emptyBucket() {
  return {
    requests: 0,
    conversations: 0,
    uncachedIn: 0,
    cachedIn: 0,
    output: 0,
    thinking: 0,
    totalOut: 0,
    totalTokens: 0,
    costUsd: 0,
    unpricedRequests: 0,
  };
}

function unavailableBucket() {
  return {
    requests: 0,
    conversations: 0,
    uncachedIn: 0,
    cachedIn: 0,
    output: 0,
    thinking: 0,
    totalOut: 0,
    totalTokens: 0,
    costUsd: null,
    unpricedRequests: 0,
    cacheHitRatePct: null,
  };
}

function addRecordToBucket(bucket, rec) {
  const reqCount = Number.isInteger(rec.requests) && rec.requests > 0 ? rec.requests : 1;
  bucket.requests += reqCount;
  bucket.uncachedIn += rec.uncachedIn;
  bucket.cachedIn += rec.cachedIn;
  bucket.output += rec.output;
  bucket.thinking += rec.thinking;
  bucket.totalOut += rec.totalOut;
  bucket.totalTokens += rec.uncachedIn + rec.cachedIn + rec.totalOut;
  bucket.costUsd += rec.costUsd;
  if (!rec.priced) bucket.unpricedRequests += reqCount;
}

function roundUsd(num) {
  return Number.isFinite(num) ? Math.round(num * 10000) / 10000 : 0;
}

function finalizeBucket(bucket, convSet = null) {
  const out = {
    ...bucket,
    conversations: convSet ? convSet.size : bucket.conversations,
    costUsd: roundUsd(bucket.costUsd),
  };
  const totalIn = out.uncachedIn + out.cachedIn;
  out.cacheHitRatePct = totalIn > 0 ? Math.round((out.cachedIn * 1000) / totalIn) / 10 : null;
  return out;
}

function sanitizeBudgetConfig(raw) {
  if (!raw || typeof raw !== 'object') {
    return { limitUsd: null, baselineSpentUsd: 0, scope: 'month', sinceMs: null, updatedAtMs: 0 };
  }
  const limitRaw = raw.limitUsd === null || raw.limitUsd === '' || raw.limitUsd === undefined ? null : Number(raw.limitUsd);
  const limitUsd = Number.isFinite(limitRaw) && limitRaw > 0 && limitRaw <= 1_000_000 ? roundUsd(limitRaw) : null;
  const baseRaw = Number(raw.baselineSpentUsd);
  const baselineSpentUsd = Number.isFinite(baseRaw) && baseRaw >= 0 && baseRaw <= 1_000_000 ? roundUsd(baseRaw) : 0;
  const scope = raw.scope === 'today' || raw.scope === 'custom' ? raw.scope : 'month';
  const sinceRaw = raw.sinceMs === null || raw.sinceMs === undefined ? null : Number(raw.sinceMs);
  const sinceMs = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : null;
  const updatedAtMs = Number.isFinite(Number(raw.updatedAtMs)) ? Math.floor(Number(raw.updatedAtMs)) : 0;
  return { limitUsd, baselineSpentUsd, scope, sinceMs, updatedAtMs };
}

function validateBudgetUpdate(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'invalid_value' };
  const limitEmpty = raw.limitUsd === null || raw.limitUsd === '' || raw.limitUsd === undefined;
  let limitUsd = null;
  if (!limitEmpty) {
    const n = Number(raw.limitUsd);
    if (!Number.isFinite(n) || n <= 0 || n > 1_000_000) return { ok: false, error: 'invalid_value' };
    limitUsd = roundUsd(n);
  }
  const baseEmpty = raw.baselineSpentUsd === null || raw.baselineSpentUsd === '' || raw.baselineSpentUsd === undefined;
  let baselineSpentUsd = 0;
  if (!baseEmpty) {
    const n = Number(raw.baselineSpentUsd);
    if (!Number.isFinite(n) || n < 0 || n > 1_000_000) return { ok: false, error: 'invalid_value' };
    baselineSpentUsd = roundUsd(n);
  }
  const scope = raw.scope === 'today' || raw.scope === 'custom' ? raw.scope : 'month';
  const sinceRaw = raw.sinceMs === null || raw.sinceMs === undefined ? null : Number(raw.sinceMs);
  const sinceMs = scope === 'custom' && Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : null;
  return { ok: true, config: { limitUsd, baselineSpentUsd, scope, sinceMs } };
}

function roundMicroUsd(val) {
  if (!Number.isFinite(val)) return 0;
  return Math.round(val * 1_000_000) / 1_000_000;
}

function compactDeletedRecords(records) {
  // 按 (本地日 + 模型 + 是否已定价) 聚合压缩，先全精度累加再统一保留 6 位小数，避免微额调用逐笔归零
  const grouped = new Map();
  for (const r of records) {
    if (!Number.isFinite(r.timestampMs)) continue;
    const d = new Date(r.timestampMs);
    const dayStartMs = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const key = `${dayStartMs}|${r.modelLabel}|${r.priced ? 1 : 0}`;
    const existing = grouped.get(key);
    const reqs = Number.isInteger(r.requests) && r.requests > 0 ? r.requests : 1;
    if (!existing) {
      grouped.set(key, {
        timestampMs: dayStartMs,
        modelLabel: r.modelLabel,
        priced: r.priced !== false,
        requests: reqs,
        uncachedIn: r.uncachedIn,
        cachedIn: r.cachedIn,
        totalOut: r.totalOut,
        output: r.output,
        thinking: r.thinking,
        costUsd: r.costUsd,
      });
    } else {
      existing.requests += reqs;
      existing.uncachedIn += r.uncachedIn;
      existing.cachedIn += r.cachedIn;
      existing.totalOut += r.totalOut;
      existing.output += r.output;
      existing.thinking += r.thinking;
      existing.costUsd += r.costUsd;
    }
  }
  return [...grouped.values()].map((item) => ({ ...item, costUsd: roundMicroUsd(item.costUsd) }));
}

function sanitizeLedgerRecords(raw) {
  if (!raw || typeof raw !== 'object') {
    return { deletedByConv: {}, knownByConv: {} };
  }
  const cleanMap = (src) => {
    const out = {};
    if (!src || typeof src !== 'object') return out;
    for (const [convId, list] of Object.entries(src)) {
      if (!isValidConversationId(convId) || !Array.isArray(list)) continue;
      const cleanList = [];
      for (const r of list) {
        if (!r || typeof r !== 'object' || !Number.isFinite(r.timestampMs)) continue;
        cleanList.push({
          timestampMs: Math.floor(r.timestampMs),
          modelLabel: typeof r.modelLabel === 'string' ? r.modelLabel.slice(0, 80) : 'Gemini',
          priced: r.priced !== false,
          requests: Number.isInteger(r.requests) && r.requests > 0 ? r.requests : 1,
          uncachedIn: Number.isFinite(r.uncachedIn) && r.uncachedIn >= 0 ? Math.floor(r.uncachedIn) : 0,
          cachedIn: Number.isFinite(r.cachedIn) && r.cachedIn >= 0 ? Math.floor(r.cachedIn) : 0,
          totalOut: Number.isFinite(r.totalOut) && r.totalOut >= 0 ? Math.floor(r.totalOut) : 0,
          output: Number.isFinite(r.output) && r.output >= 0 ? Math.floor(r.output) : 0,
          thinking: Number.isFinite(r.thinking) && r.thinking >= 0 ? Math.floor(r.thinking) : 0,
          costUsd: Number.isFinite(r.costUsd) && r.costUsd >= 0 ? roundMicroUsd(r.costUsd) : 0,
        });
      }
      if (cleanList.length) out[convId] = compactDeletedRecords(cleanList);
    }
    return out;
  };
  return {
    deletedByConv: cleanMap(raw.deletedByConv),
    knownByConv: cleanMap(raw.knownByConv),
  };
}

function atomicWriteJson(filePath, data) {
  if (!filePath) return true;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, filePath);
    return true;
  } catch {
    return false;
  }
}

export function loadApiBudgetConfig(budgetPath) {
  if (!budgetPath) return sanitizeBudgetConfig(null);
  try {
    const stat = lstatSync(budgetPath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.size > 16_384) return sanitizeBudgetConfig(null);
    return sanitizeBudgetConfig(JSON.parse(readFileSync(budgetPath, 'utf8')));
  } catch {
    return sanitizeBudgetConfig(null);
  }
}

export function saveApiBudgetConfig(budgetPath, nextRaw) {
  const clean = sanitizeBudgetConfig({ ...nextRaw, updatedAtMs: nextRaw?.updatedAtMs || Date.now() });
  const ok = atomicWriteJson(budgetPath, clean);
  return { ok, config: clean };
}

function loadDeletedLedger(ledgerPath) {
  if (!ledgerPath) return { deletedByConv: {}, knownByConv: {} };
  try {
    const stat = lstatSync(ledgerPath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.size > 2_000_000) return { deletedByConv: {}, knownByConv: {} };
    return sanitizeLedgerRecords(JSON.parse(readFileSync(ledgerPath, 'utf8')));
  } catch {
    return { deletedByConv: {}, knownByConv: {} };
  }
}

export function createApiUsageCollector({
  conversationsDir = resolve(homedir(), '.gemini', 'antigravity', 'conversations'),
  budgetPath = resolve(homedir(), '.gemini', 'antigravity', 'agy-plus-api-budget.json'),
  ledgerPath,
  DatabaseSyncCtor,
  now = Date.now,
  ttlMs = 5000,
} = {}) {
  const resolvedLedgerPath =
    ledgerPath !== undefined
      ? ledgerPath
      : budgetPath
        ? join(dirname(budgetPath), 'agy-plus-api-ledger.json')
        : null;

  // 按文件名缓存已解析的 API Key 记录，未修改的 .db 文件零开销复用
  const fileCache = new Map();
  const deletedLedger = loadDeletedLedger(resolvedLedgerPath);
  let lastScanAtMs = 0;
  let lastScanOk = false;
  let lastReadFailures = 0;
  let lastBudgetState = loadApiBudgetConfig(budgetPath);
  const appliedRequestIds = [];
  let lastAppliedRequestId = '';
  let lastSaveError = null;
  let lastFailedRequestId = '';

  function currentTime() {
    try {
      const t = now();
      if (Number.isFinite(t)) return t;
    } catch {}
    return Date.now();
  }

  function recordAppliedRequestId(reqId) {
    appliedRequestIds.push(reqId);
    if (appliedRequestIds.length > MAX_TRACKED_REQUEST_IDS) {
      appliedRequestIds.splice(0, appliedRequestIds.length - MAX_TRACKED_REQUEST_IDS);
    }
    lastAppliedRequestId = reqId;
  }

  function applyBudgetUpdateIfNeeded(budgetUpdate) {
    if (!budgetUpdate || typeof budgetUpdate !== 'object') return;
    const rawId =
      typeof budgetUpdate.requestId === 'string' && budgetUpdate.requestId.trim()
        ? budgetUpdate.requestId.trim().slice(0, 128)
        : Number.isSafeInteger(Number(budgetUpdate.rev)) && Number(budgetUpdate.rev) > 0
          ? `rev:${Number(budgetUpdate.rev)}`
          : '';
    if (!rawId || appliedRequestIds.includes(rawId)) return;

    const validated = validateBudgetUpdate(budgetUpdate);
    if (!validated.ok) {
      lastSaveError = validated.error;
      lastFailedRequestId = rawId;
      return;
    }

    const nowMs = currentTime();
    const { limitUsd, baselineSpentUsd, scope } = validated.config;
    const sinceMs = scope === 'custom' ? (validated.config.sinceMs ?? nowMs) : null;
    const saved = saveApiBudgetConfig(budgetPath, {
      limitUsd,
      baselineSpentUsd,
      scope,
      sinceMs,
      updatedAtMs: nowMs,
    });
    if (!saved.ok) {
      lastSaveError = 'write_failed';
      lastFailedRequestId = rawId;
      return;
    }
    lastBudgetState = saved.config;
    lastSaveError = null;
    lastFailedRequestId = '';
    recordAppliedRequestId(rawId);
  }

  function persistDeletedLedger(retainSinceMs) {
    let changed = false;
    for (const bucket of [deletedLedger.deletedByConv, deletedLedger.knownByConv]) {
      for (const [convId, list] of Object.entries(bucket)) {
        const kept = list.filter((r) => r.timestampMs >= retainSinceMs);
        if (kept.length !== list.length) changed = true;
        if (kept.length) bucket[convId] = kept;
        else delete bucket[convId];
      }
    }
    if (changed || Object.keys(deletedLedger.deletedByConv).length > 0 || Object.keys(deletedLedger.knownByConv).length > 0) {
      atomicWriteJson(resolvedLedgerPath, deletedLedger);
    }
  }

  function scanConversations(nowMs, minInterestingMs, activeConversationId) {
    const dbCtor = DatabaseSyncCtor === undefined ? getDatabaseSync() : DatabaseSyncCtor;
    if (!dbCtor) {
      lastScanAtMs = nowMs;
      lastScanOk = false;
      return false;
    }
    let entries;
    try {
      entries = readdirSync(conversationsDir, { withFileTypes: true });
    } catch {
      lastScanAtMs = nowMs;
      lastScanOk = false;
      return false;
    }

    const activeFiles = new Set();
    const activeConvIds = new Set();
    let ledgerDirty = false;
    let readFailures = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
      const convId = entry.name.slice(0, -3);
      if (!isValidConversationId(convId)) continue;
      activeFiles.add(entry.name);
      activeConvIds.add(convId);

      // 若该会话仍在磁盘上，确保不和已归档删除账本重复计入
      if (deletedLedger.deletedByConv[convId]) {
        delete deletedLedger.deletedByConv[convId];
        ledgerDirty = true;
      }

      const dbPath = join(conversationsDir, entry.name);
      const state = databaseState(dbPath);
      if (!state) continue;

      const isCurrentConv = Boolean(activeConversationId && convId === activeConversationId);
      const cached = fileCache.get(entry.name);
      if (cached && cached.key === state.key && (!isCurrentConv || !cached.skippedOld)) continue;

      // 跳过很久以前未更新的老文件，但绝不跳过当前正在查看的会话（支持跨月老对话）
      if (!isCurrentConv && state.latestMtimeMs < minInterestingMs) {
        fileCache.set(entry.name, { convId, key: state.key, records: [], skippedOld: true });
        continue;
      }

      try {
        const records = readConversationApiRecords(dbPath, state, dbCtor);
        if (records === null) {
          readFailures += 1;
          continue;
        }
        if (!state.walPresent && databaseState(dbPath)?.key !== state.key) {
          readFailures += 1;
          continue;
        }
        fileCache.set(entry.name, { convId, key: state.key, records, skippedOld: false });
        // 同步持久化按日压缩摘要，确保即便在下次扫描前重启且对话被删，月度花费也不丢失
        const compacted = compactDeletedRecords(records.filter((r) => Number.isFinite(r.timestampMs) && r.timestampMs >= minInterestingMs));
        if (compacted.length) {
          const prevJson = JSON.stringify(deletedLedger.knownByConv[convId] || null);
          const nextJson = JSON.stringify(compacted);
          if (prevJson !== nextJson) {
            deletedLedger.knownByConv[convId] = compacted;
            ledgerDirty = true;
          }
        } else if (deletedLedger.knownByConv[convId]) {
          delete deletedLedger.knownByConv[convId];
          ledgerDirty = true;
        }
      } catch {
        // 标记存在未读出的损坏/锁定库，供看板提示统计不完整
        readFailures += 1;
      }
    }

    // 1. 当已扫描过的会话库在本轮被删除时，将其有效 API 记录按日聚合归档到 deletedByConv
    for (const [fileName, entry] of fileCache.entries()) {
      if (!activeFiles.has(fileName)) {
        const retained = compactDeletedRecords(entry.records.filter((r) => Number.isFinite(r.timestampMs) && r.timestampMs >= minInterestingMs));
        if (retained.length) {
          deletedLedger.deletedByConv[entry.convId] = retained;
          ledgerDirty = true;
        }
        if (deletedLedger.knownByConv[entry.convId]) {
          delete deletedLedger.knownByConv[entry.convId];
          ledgerDirty = true;
        }
        fileCache.delete(fileName);
      }
    }
    // 2. 若某会话在上次运行后、本次启动前已被删（仅存于 knownByConv），自动转入 deletedByConv 续接月度花费
    for (const [convId, list] of Object.entries(deletedLedger.knownByConv)) {
      if (!activeConvIds.has(convId)) {
        const retained = list.filter((r) => Number.isFinite(r.timestampMs) && r.timestampMs >= minInterestingMs);
        if (retained.length) deletedLedger.deletedByConv[convId] = retained;
        delete deletedLedger.knownByConv[convId];
        ledgerDirty = true;
      }
    }

    if (ledgerDirty) {
      persistDeletedLedger(minInterestingMs);
    }

    lastScanAtMs = nowMs;
    lastScanOk = true;
    lastReadFailures = readFailures;
    return true;
  }

  return function collectApiUsage({ conversationId = null, usingLocalApiKey = false, budgetUpdate = null } = {}) {
    applyBudgetUpdateIfNeeded(budgetUpdate);
    const nowMs = currentTime();
    const nowDate = new Date(nowMs);
    const startOfTodayMs = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
    const startOfMonthMs = new Date(nowDate.getFullYear(), nowDate.getMonth(), 1).getTime();

    const budgetStartMs =
      lastBudgetState.scope === 'today'
        ? startOfTodayMs
        : lastBudgetState.scope === 'custom' && Number.isFinite(lastBudgetState.sinceMs)
          ? lastBudgetState.sinceMs
          : startOfMonthMs;
    const minInterestingMs = Math.min(startOfMonthMs, budgetStartMs) - 86_400_000;

    // 若当前切换到了一个此前被跳过的跨月老对话，立即触发增量补读该对话
    const currentFile = conversationId && isValidConversationId(conversationId) ? `${conversationId}.db` : null;
    const currentNeedsLoad = Boolean(
      currentFile && (!fileCache.has(currentFile) || fileCache.get(currentFile)?.skippedOld)
    );

    if (!lastScanAtMs || nowMs - lastScanAtMs >= ttlMs || currentNeedsLoad) {
      scanConversations(nowMs, minInterestingMs, conversationId);
    }

    const active = Boolean(usingLocalApiKey);
    if (!lastScanOk) {
      return {
        status: 'unavailable',
        active,
        incomplete: true,
        readFailures: lastReadFailures,
        updatedAtMs: nowMs,
        current: unavailableBucket(),
        today: { ...unavailableBucket(), byModel: [] },
        month: unavailableBucket(),
        budget: {
          limitUsd: lastBudgetState.limitUsd,
          baselineSpentUsd: lastBudgetState.baselineSpentUsd,
          scope: lastBudgetState.scope,
          sinceMs: lastBudgetState.sinceMs,
          spentUsd: null,
          remainingUsd: null,
          remainingPct: null,
          updatedAtMs: lastBudgetState.updatedAtMs,
          appliedRequestId: lastAppliedRequestId,
          failedRequestId: lastFailedRequestId,
          saveError: lastSaveError,
        },
      };
    }

    const currentBucket = emptyBucket();
    const todayBucket = emptyBucket();
    const monthBucket = emptyBucket();
    const todayConvs = new Set();
    const monthConvs = new Set();
    const todayModels = new Map();
    let budgetTrackedUsd = 0;
    let untimestampedRequests = 0;

    const consumeConversationRecords = (convId, records, includeCurrent) => {
      if (!records.length) return;
      const isCurrentConv = Boolean(includeCurrent && conversationId && convId === conversationId);
      for (const rec of records) {
        if (isCurrentConv) {
          addRecordToBucket(currentBucket, rec);
        }
        if (!Number.isFinite(rec.timestampMs)) {
          untimestampedRequests += Number.isInteger(rec.requests) && rec.requests > 0 ? rec.requests : 1;
          continue;
        }
        if (rec.timestampMs >= startOfTodayMs) {
          addRecordToBucket(todayBucket, rec);
          todayConvs.add(convId);
          const m = todayModels.get(rec.modelLabel) || { model: rec.modelLabel, requests: 0, costUsd: 0 };
          m.requests += Number.isInteger(rec.requests) && rec.requests > 0 ? rec.requests : 1;
          m.costUsd += rec.costUsd;
          todayModels.set(rec.modelLabel, m);
        }
        if (rec.timestampMs >= startOfMonthMs) {
          addRecordToBucket(monthBucket, rec);
          monthConvs.add(convId);
        }
        if (rec.timestampMs >= budgetStartMs) {
          budgetTrackedUsd += rec.costUsd;
        }
      }
    };

    for (const { convId, records } of fileCache.values()) {
      consumeConversationRecords(convId, records, true);
    }
    for (const [convId, records] of Object.entries(deletedLedger.deletedByConv)) {
      consumeConversationRecords(convId, records, false);
    }

    const byModelToday = [...todayModels.values()]
      .map((m) => ({ ...m, costUsd: roundUsd(m.costUsd) }))
      .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests)
      .slice(0, 4);

    // 已用校准额仅在设置时所处的统计周期内生效（换日或换月后自动归零，不污染下一周期预算）
    const baselineApplies =
      lastBudgetState.baselineSpentUsd > 0 &&
      (lastBudgetState.scope === 'custom' ||
        (Number.isFinite(lastBudgetState.updatedAtMs) && lastBudgetState.updatedAtMs >= budgetStartMs));
    const effectiveBaselineUsd = baselineApplies ? lastBudgetState.baselineSpentUsd : 0;
    const spentUsd = roundUsd(budgetTrackedUsd + effectiveBaselineUsd);
    const limitUsd = lastBudgetState.limitUsd;
    const remainingUsd = limitUsd !== null ? roundUsd(limitUsd - spentUsd) : null;
    const remainingPct =
      limitUsd !== null && limitUsd > 0 ? Math.max(0, Math.min(100, Math.round(((limitUsd - spentUsd) / limitUsd) * 100))) : null;

    const hasUsage = todayBucket.requests > 0 || monthBucket.requests > 0 || currentBucket.requests > 0;
    const incomplete =
      lastReadFailures > 0 ||
      untimestampedRequests > 0 ||
      todayBucket.unpricedRequests > 0 ||
      monthBucket.unpricedRequests > 0 ||
      currentBucket.unpricedRequests > 0;

    return {
      status: active || hasUsage ? 'ready' : 'idle',
      active,
      incomplete,
      readFailures: lastReadFailures,
      updatedAtMs: nowMs,
      current: { ...finalizeBucket(currentBucket), conversations: currentBucket.requests > 0 ? 1 : 0 },
      today: { ...finalizeBucket(todayBucket, todayConvs), byModel: byModelToday },
      month: finalizeBucket(monthBucket, monthConvs),
      budget: {
        limitUsd,
        baselineSpentUsd: lastBudgetState.baselineSpentUsd,
        scope: lastBudgetState.scope,
        sinceMs: lastBudgetState.sinceMs,
        spentUsd,
        remainingUsd,
        remainingPct,
        updatedAtMs: lastBudgetState.updatedAtMs,
        appliedRequestId: lastAppliedRequestId,
        failedRequestId: lastFailedRequestId,
        saveError: lastSaveError,
      },
    };
  };
}
