import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createApiUsageCollector, estimateGeminiApiCostUsd, parseApiUsageRow, resolveGeminiModelRates } from '../src/daemon/telemetry-api-usage.mjs';
import { createQuotaFetcher, formatResetCountdown, normalizeQuotaGroups, resolveDaemonCredentialFromDir } from '../src/daemon/telemetry-quota.mjs';
import { createContextReader, evaluateCompactAdvice, parseGenMetadataRow, parseProtoFields } from '../src/daemon/telemetry-context.mjs';
import { createDesktopTelemetryCollector } from '../src/daemon/telemetry.mjs';

const require = createRequire(import.meta.url);
let DatabaseSync = null;
try {
  DatabaseSync = require('node:sqlite').DatabaseSync;
} catch {}
const sqliteOpt = DatabaseSync ? {} : { skip: 'node:sqlite unavailable' };

function lsofListen(port, pid = 101) {
  return `ls ${pid} u 4u IPv4 0x1 0t0 TCP 127.0.0.1:${port} (LISTEN)`;
}

const NOW = Date.UTC(2026, 11, 1);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const SECRET = 'fixture-private-csrf-value';
const SUMMARY = 'RetrieveUserQuotaSummary';
const SERVICE = '/exa.language_server_pb.LanguageServerService/';
const GROUPS = [
  { id: 'general', displayName: 'Gemini Models', description: 'Gemini 4 Neon and Gemini 4 Carbon', buckets: [
    { type: 'weekly', remainingFraction: 0, resetTime: new Date(NOW + 131 * HOUR).toISOString() },
    { type: '5h', remainingFraction: 0.876, resetTime: new Date(NOW + 222 * MINUTE).toISOString() },
  ] },
  { id: 'claude-gpt', displayName: 'Claude Models', description: 'Claude Sonnet 4.5 and GPT-OSS', buckets: [
    { type: 'QUOTA_BUCKET_TYPE_FIVE_HOUR', remainingFraction: 1.1 },
    { type: 'weekly', remainingFraction: '0.7' },
  ] },
];

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-telemetry-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fakeResponse(data) {
  return { ok: true, json: async () => data };
}

function localProcess(flags = '') {
  return ` 101  1 /fixture/Antigravity.app/Contents/Resources/language_server_macos_arm${flags ? ` ${flags}` : ''}`;
}

test('formats supplied reset countdowns', () => {
  assert.equal(formatResetCountdown(NOW + 131 * HOUR, NOW), '5d 11h');
  assert.equal(formatResetCountdown(NOW + 222 * MINUTE, NOW), '3h 42m');
  assert.equal(formatResetCountdown(NOW + 38 * MINUTE, NOW), '38m');
  assert.equal(formatResetCountdown(NOW + 1, NOW), '1m');
  assert.equal(formatResetCountdown(NOW, NOW), '即将重置');
  assert.equal(formatResetCountdown(NOW - HOUR, NOW), '即将重置');
  assert.equal(formatResetCountdown(null, NOW), '--');
  assert.equal(formatResetCountdown(NaN, NOW), '--');
});

test('normalizes quota windows and gives an exhausted weekly limit precedence', () => {
  const result = normalizeQuotaGroups(GROUPS, { activeModelName: 'gemini-4-carbon', nowMs: NOW });
  assert.deepEqual(result, {
    headlinePct: 0, activePoolId: 'general', pools: [
      { id: 'general', title: 'Gemini', active: true,
        fiveHour: { pct: 88, resetAtMs: NOW + 222 * MINUTE, resetText: '3h 42m' },
        weekly: { pct: 0, resetAtMs: NOW + 131 * HOUR, resetText: '5d 11h' } },
      { id: 'claude-gpt', title: 'Claude & GPT', active: false,
        fiveHour: { pct: 100, resetAtMs: null, resetText: '满额' }, weekly: null },
    ],
  });
  for (const model of ['CLAUDE SONNET 4.5', 'gpt-oss', 'Unknown']) {
    assert.equal(normalizeQuotaGroups(GROUPS, { activeModelName: model }).activePoolId, 'claude-gpt');
  }
  const weeklyOnly = normalizeQuotaGroups([{ displayName: 'Other', buckets: [
    { type: 'weeklyQuota', remainingFraction: 0.39, resetTime: '12' },
    { type: '5h', remainingFraction: NaN },
  ] }]);
  assert.equal(weeklyOnly.headlinePct, 39);
  assert.equal(weeklyOnly.pools[0].weekly.resetText, '--');
  const modelPools = [...GROUPS, { displayName: 'Additional Models', description: 'Gemini 4 Hydrogen', buckets: [
    { duration: { seconds: '18000' }, remainingFraction: 0.8 },
  ] }];
  assert.equal(normalizeQuotaGroups(modelPools, { activeModelName: 'Gemini 4 Hydrogen' }).headlinePct, 80);
});

test('matches daemon credentials by PID and exposes only a safe port', t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'broken.json'), `{"csrfToken":"${SECRET}`);
  writeFileSync(join(dir, 'wrong-pid.json'), JSON.stringify({ pid: 202, csrfToken: SECRET, httpPort: 3333 }));
  writeFileSync(join(dir, 'no-token.json'), JSON.stringify({ pid: 101, csrfToken: ' ', httpPort: 4444 }));
  writeFileSync(join(dir, 'invalid-port.json'), JSON.stringify({ pid: '101', csrfToken: SECRET, httpPort: 65536 }));
  assert.deepEqual(resolveDaemonCredentialFromDir(dir, 101), { httpPort: null });
  writeFileSync(join(dir, 'valid.json'), JSON.stringify({ pid: '101', csrfToken: SECRET, httpPort: 5111 }));
  assert.deepEqual(resolveDaemonCredentialFromDir(dir, 101), { httpPort: 5111 });
  assert.equal(resolveDaemonCredentialFromDir(dir, 303), null);
  assert.equal(resolveDaemonCredentialFromDir(join(dir, 'missing'), 101), null);
});

test('uses a matched daemon HTTP port with a command-line token when the port flag is absent and rejects unowned ports', async t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'ls.json'), JSON.stringify({ pid: 101, csrfToken: 'fixture-daemon-token', httpPort: 5111 }));
  const requests = [];
  const fetchQuota = createQuotaFetcher({
    daemonDir: dir,
    run: async file => file === '/bin/ps' ? localProcess(`--csrf_token=${SECRET}`) : lsofListen(5111),
    fetch: async (url, init) => {
      requests.push([url, init.headers['x-codeium-csrf-token']]);
      return fakeResponse({ groups: GROUPS });
    },
  });
  assert.equal((await fetchQuota()).status, 'ready');
  assert.deepEqual(requests, [
    [`http://127.0.0.1:5111${SERVICE}${SUMMARY}`, SECRET],
    [`http://127.0.0.1:5111${SERVICE}GetUserStatus`, SECRET],
  ]);

  // 端口不属于当前 language_server PID 时，绝不发送 CSRF 令牌
  const leaked = [];
  const rejectUnowned = createQuotaFetcher({
    daemonDir: dir,
    run: async file => file === '/bin/ps' ? localProcess(`--csrf_token=${SECRET} --http_port=5111`) : lsofListen(5999),
    fetch: async (url) => {
      leaked.push(url);
      return fakeResponse({ groups: GROUPS });
    },
  });
  assert.equal((await rejectUnowned()).status, 'unavailable');
  assert.deepEqual(leaked, []);
});

test('deduplicates refreshes, selects the pool per caller and keeps a redacted stale snapshot', async t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'ls.json'), JSON.stringify({ pid: 101, csrfToken: 'fixture-wrong-token', httpPort: 6000 }));
  let clock = NOW;
  let requests = 0;
  let disconnect = false;
  let releaseRequest;
  const responseDelay = new Promise(resolve => { releaseRequest = resolve; });
  const calls = [];
  const fetchQuota = createQuotaFetcher({
    daemonDir: dir, now: () => clock,
    run: async (file, args) => {
      calls.push({ file, args });
      if (file === '/usr/sbin/lsof') return lsofListen(5123);
      return [
        'PID PPID COMMAND',
        `102 1 /fixture/language_server --workspace_id=ssh-remote --csrf_token=${SECRET} --http_port=6001`,
        `103 1 /fixture/.antigravity-hub-server/language_server --csrf_token=${SECRET} --http_port=6002`,
        `104 1 /fixture/Antigravity IDE.app/language_server --csrf_token=${SECRET} --http_port=6003`,
        `105 1 node helper_language_server --csrf_token=${SECRET} --http_port=6004`,
        localProcess(`--csrf_token='${SECRET}' --http_port 5123`),
      ].join('\n');
    },
    fetch: async (url, init) => {
      requests++;
      // 在回调之外校验，以免隔离请求异常的逻辑吞掉测试断言。
      calls.push({ url, init });
      if (disconnect) throw new Error(`transport accidentally echoed ${SECRET}`);
      await responseDelay;
      return fakeResponse({ response: { groups: [...GROUPS, {
        id: SECRET, displayName: `Echo ${SECRET}`, description: SECRET, csrfToken: SECRET,
        buckets: [{ type: '5h', remainingFraction: 0.5, extra: SECRET }],
      }] }, csrfToken: SECRET });
    },
  });
  const first = fetchQuota({ activeModelName: 'Gemini 4 Neon' });
  const second = fetchQuota({ activeModelName: 'Claude Sonnet' });
  releaseRequest();
  const [gemini, claude] = await Promise.all([first, second]);
  assert.equal(requests, 2);
  assert.deepEqual(calls[0], { file: '/bin/ps', args: ['-eo', 'pid,ppid,command'] });
  const { url, init } = calls.find(c => typeof c.url === 'string');
  assert.equal(url, `http://127.0.0.1:5123${SERVICE}${SUMMARY}`);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.equal(init.body, '{}');
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(init.headers, { 'Content-Type': 'application/json', 'x-codeium-csrf-token': SECRET });
  assert.equal(gemini.activePoolId, 'general');
  assert.equal(claude.activePoolId, 'claude-gpt');
  assert.equal(gemini.status, 'ready');
  assert.equal(gemini.stale, false);
  assert.equal(gemini.updatedAtMs, NOW);
  assert.ok(!JSON.stringify(gemini).includes(SECRET));

  disconnect = true;
  clock += 4999;
  assert.equal((await fetchQuota()).stale, false);
  assert.equal(requests, 2);
  clock += 1;
  const stale = await fetchQuota({ activeModelName: 'Gemini 4 Neon' });
  assert.equal(requests, 3);
  assert.equal(stale.status, 'ready');
  assert.equal(stale.stale, true);
  assert.equal(stale.updatedAtMs, NOW);
  assert.equal(stale.pools[0].fiveHour.resetText, '3h 41m');
  assert.ok(!JSON.stringify(stale).includes(SECRET));
});

test('probes only IPv4 loopback listeners and detects pay-as-you-go on an empty summary', async t => {
  const dir = tempDir(t);
  writeFileSync(join(dir, 'ls.json'), JSON.stringify({ pid: 101, csrfToken: SECRET }));
  const commands = [];
  const requests = [];
  const fetchQuota = createQuotaFetcher({
    daemonDir: dir, now: () => NOW,
    run: async (file, args) => {
      commands.push([file, args]);
      if (file === '/bin/ps') return localProcess();
      return [
        'ls 101 u 1u IPv4 0x1 0t0 TCP 192.0.2.4:5000 (LISTEN)',
        'ls 101 u 2u IPv4 0x1 0t0 TCP *:5001 (LISTEN)',
        'ls 101 u 3u IPv6 0x1 0t0 TCP [::1]:5002 (LISTEN)',
        'ls 101 u 4u IPv4 0x1 0t0 TCP 127.0.0.1:5003 (LISTEN)',
        'ls 101 u 5u IPv4 0x1 0t0 TCP 127.0.0.1:5004 (LISTEN)',
      ].join('\n');
    },
    fetch: async (url, init) => {
      requests.push([url, init.headers['x-codeium-csrf-token']]);
      if (url.includes(':5003/')) return { ok: false, status: 302 };
      if (url.endsWith(SUMMARY)) return fakeResponse({ groups: [] });
      return fakeResponse({ userStatus: { userTier: { id: 'agy-business-paygo-tier' }, session: SECRET } });
    },
  });
  assert.deepEqual(await fetchQuota(), {
    status: 'paygo', stale: false, updatedAtMs: NOW, usingLocalApiKey: false, headlinePct: null, activePoolId: null, pools: [],
  });
  assert.deepEqual(commands[1], ['/usr/sbin/lsof', ['-nP', '-a', '-p', '101', '-iTCP', '-sTCP:LISTEN']]);
  assert.deepEqual(requests, [
    [`http://127.0.0.1:5003${SERVICE}${SUMMARY}`, SECRET],
    [`http://127.0.0.1:5004${SERVICE}${SUMMARY}`, SECRET],
    [`http://127.0.0.1:5004${SERVICE}GetUserStatus`, SECRET],
  ]);
});

test('contains command and decoding errors when no successful quota snapshot exists', async () => {
  const failures = [
    { run: async () => { throw new Error(SECRET); } },
    { run: async () => localProcess(`--csrf_token=${SECRET} --http_port=5000`),
      fetch: async () => ({ ok: true, json: async () => { throw new SyntaxError(SECRET); } }) },
  ];
  for (const options of failures) {
    assert.deepEqual(await createQuotaFetcher(options)(), {
      status: 'unavailable', stale: false, updatedAtMs: null, usingLocalApiKey: false, headlinePct: null, activePoolId: null, pools: [],
    });
  }
});

function varint(number) {
  const bytes = [];
  let value = BigInt(number);
  do {
    const byte = Number(value & 0x7fn);
    value >>= 7n;
    bytes.push(byte | (value > 0n ? 0x80 : 0));
  } while (value > 0n);
  return Buffer.from(bytes);
}

const concat = (...fields) => Buffer.concat(fields);
const int = (field, value) => concat(varint(field * 8), varint(value));
const bytes = (field, value) => concat(varint(field * 8 + 2), varint(value.length), value);

function generation({ uncached = 300, cached = 450, limit = 1000, name = 'Gemini 4 Neon', explicitOutput = 25 } = {}) {
  const usage = concat(int(2, uncached), int(3, 35), int(5, cached), int(9, 10),
    explicitOutput === null ? Buffer.alloc(0) : int(10, explicitOutput));
  const model = concat(bytes(4, usage), bytes(9, bytes(10, int(4, limit))), bytes(21, Buffer.from(name)));
  return concat(bytes(1, model), bytes(2, concat(varint(8), varint(10))), int(2, 12));
}

function timestamp(timeMs) {
  return concat(int(1, Math.floor(timeMs / 1000)), int(2, (timeMs % 1000) * 1_000_000));
}

function createConversation(dbPath, { wal = false, steps = true } = {}) {
  const db = new DatabaseSync(dbPath);
  if (wal) db.exec('PRAGMA journal_mode = WAL;');
  db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB);');
  if (steps) db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);');
  return db;
}

test('decodes supported protobuf wires, safely stops at a truncated field and reads both step encodings', () => {
  const fixed32 = Buffer.from([0x15, 1, 2, 3, 4]);
  const fixed64 = Buffer.from([0x19, 1, 2, 3, 4, 5, 6, 7, 8]);
  const fields = parseProtoFields(concat(int(1, 12345), fixed32, fixed64, bytes(4, Buffer.from('ok')),
    Buffer.from([0x2a, 0x06, 0x01])));
  assert.deepEqual(fields.get(1), [{ wireType: 0, value: 12345 }]);
  assert.deepEqual(fields.get(2), [{ wireType: 5, value: 0x04030201 }]);
  assert.deepEqual(fields.get(3), [{ wireType: 1, value: 0x0807060504030201n }]);
  assert.deepEqual(fields.get(4), [{ wireType: 2, value: Buffer.from('ok') }]);
  assert.equal(fields.has(5), false);
  assert.equal(parseProtoFields(Buffer.from([8, ...Array(9).fill(0x80), 0x02])).size, 0);
  const parsed = parseGenMetadataRow({ data: generation({ explicitOutput: null }) });
  assert.deepEqual(parsed, {
    contextTokens: 750, uncachedIn: 300, cachedIn: 450, totalOut: 35, thinking: 10, output: 25,
    stepIndices: [8, 10, 12], maxContextTokens: 1000, modelDisplayName: 'Gemini 4 Neon',
  });
  assert.equal(parseGenMetadataRow({ data: generation({ explicitOutput: 0 }) }).output, 0);
  assert.equal(parseGenMetadataRow({ data: Buffer.from([0x0a, 0x10]) }), null);
});

test('reads the latest persisted generation without creating sidecars for a closed WAL database', sqliteOpt, t => {
  const dir = join(tempDir(t), 'space % ? #');
  mkdirSync(dir);
  const path = join(dir, 'conversation_1.db');
  const db = createConversation(path, { wal: true });
  try {
    const insert = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    insert.run(1, generation({ uncached: 100, cached: 0 }));
    insert.run(2, generation());
    insert.run(3, generation({ uncached: 0, cached: 0 }));
    db.prepare('INSERT INTO steps VALUES (12, 1, 3, ?)').run(concat(bytes(1, timestamp(NOW)), bytes(7, timestamp(NOW + 321))));
  } finally {
    db.close();
  }
  const original = readFileSync(path);
  const readContext = createContextReader({ conversationsDir: dir });
  assert.deepEqual(readContext({ conversationId: 'conversation_1' }), {
    status: 'ready', usedTokens: 750, maxTokens: 1000, usagePct: 75, modelName: 'Gemini 4 Neon',
    tokens: { uncachedIn: 300, cachedIn: 450, output: 25, thinking: 10 }, cacheHitRatePct: 60,
    lastActivityMs: NOW + 321, justCompacted: false, isGenerating: false,
    compactAdvice: { level: 'warn', shouldNotify: true },
  });
  assert.deepEqual(readdirSync(dir), ['conversation_1.db']);
  assert.deepEqual(readFileSync(path), original);
});

test('sees WAL updates, suppresses warnings while generating and until post-checkpoint usage arrives', sqliteOpt, t => {
  const dir = tempDir(t);
  const db = createConversation(join(dir, 'live.db'), { wal: true });
  try {
    const insertGen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    const insertStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');
    insertGen.run(1, generation({ uncached: 450 }));
    insertStep.run(12, 1, 2, bytes(1, timestamp(NOW)));
    insertStep.run(13, 1, 0, bytes(1, timestamp(NOW + 500)));
    const readContext = createContextReader({ conversationsDir: dir });
    const read = () => readContext({ conversationId: 'live' });
    const generating = read();
    assert.equal(generating.isGenerating, true);
    assert.equal(generating.lastActivityMs, NOW + 500);
    assert.deepEqual(generating.compactAdvice, { level: 'critical', shouldNotify: false });
    db.exec('UPDATE steps SET status = 3 WHERE idx = 12');
    assert.deepEqual(read().compactAdvice, { level: 'critical', shouldNotify: true });

    insertStep.run(14, 23, 3, bytes(1, timestamp(NOW + 1000)));
    const after = read();
    assert.equal(after.isGenerating, false);
    assert.equal(after.justCompacted, true);
    assert.deepEqual(after.compactAdvice, { level: 'none', shouldNotify: false });

    insertGen.run(2, concat(generation({ uncached: 320, cached: 450 }), int(2, 15)));
    const afterNextGeneration = read();
    assert.equal(afterNextGeneration.justCompacted, false);
    assert.deepEqual(afterNextGeneration.compactAdvice, { level: 'warn', shouldNotify: true });
  } finally {
    db.close();
  }
});

test('keeps incomplete context safe and applies model limits on every poll', sqliteOpt, t => {
  const dir = tempDir(t);
  const path = join(dir, 'old.db');
  const db = createConversation(path, { steps: false });
  try {
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(generation({ name: '', limit: 0 }));
  } finally {
    db.close();
  }
  writeFileSync(join(dir, 'corrupt.db'), 'not a SQLite database');
  symlinkSync(path, join(dir, 'link.db'));
  const read = createContextReader({ conversationsDir: dir });
  for (const conversationId of ['../secret', 'bad\n', 'a'.repeat(129), 'missing', '', undefined]) {
    assert.equal(read({ conversationId }).status, 'empty');
  }
  for (const conversationId of ['corrupt', 'link']) assert.equal(read({ conversationId }).status, 'unavailable');
  const unknown = read({ conversationId: 'old', activeModelName: 'Orchestrator' });
  assert.equal(unknown.status, 'ready');
  assert.equal(unknown.maxTokens, null);
  assert.equal(unknown.usagePct, null);
  assert.equal(unknown.lastActivityMs, null);
  assert.equal(read({ conversationId: 'old', activeModelName: 'Gemini 4 Argon' }).maxTokens, 1_000_000);
  assert.equal(read({ conversationId: 'old', activeModelName: 'Claude Opus' }).maxTokens, 200_000);
  assert.equal(read({ conversationId: 'old', activeModelName: 'GPT-OSS' }).maxTokens, 200_000);
});

test('evaluates compression thresholds and caller overrides', () => {
  const none = { level: 'none', shouldNotify: false };
  for (const usagePct of [null, 0, 74.99, NaN]) assert.deepEqual(evaluateCompactAdvice({ usagePct }), none);
  assert.deepEqual(evaluateCompactAdvice({ usagePct: 75 }), { level: 'warn', shouldNotify: true });
  assert.deepEqual(evaluateCompactAdvice({ usagePct: 90 }), { level: 'critical', shouldNotify: true });
  assert.deepEqual(evaluateCompactAdvice({ usagePct: 75, isGenerating: true }), { level: 'warn', shouldNotify: false });
  assert.deepEqual(evaluateCompactAdvice({ usagePct: 90, isGenerating: true }), { level: 'critical', shouldNotify: false });
  assert.deepEqual(evaluateCompactAdvice({ usagePct: 99, justCompacted: true }), none);
  assert.deepEqual(evaluateCompactAdvice({ usagePct: 71, warnPct: 60, criticalPct: 70 }), { level: 'critical', shouldNotify: true });
});

test('collects the JSON contract and independently isolates a broken SQLite or quota source', sqliteOpt, async t => {
  const dir = tempDir(t);
  const db = createConversation(join(dir, 'thread.db'));
  try {
    db.prepare('INSERT INTO gen_metadata VALUES (1, ?)').run(generation());
    db.prepare('INSERT INTO steps VALUES (12, 1, 1, NULL)').run();
  } finally {
    db.close();
  }
  writeFileSync(join(dir, 'corrupt.db'), 'broken');
  let quotaFailure = false;
  const { collect } = createDesktopTelemetryCollector({
    context: { conversationsDir: dir },
    apiUsage: { conversationsDir: dir, budgetPath: join(dir, 'budget.json'), now: () => NOW },
    quota: { ttlMs: 0, now: () => NOW, run: async file => file === '/bin/ps' ? localProcess(`--csrf_token=${SECRET} --http_port=5123`) : lsofListen(5123),
      fetch: async () => fakeResponse({ groups: GROUPS, csrfToken: SECRET }) },
  });
  const snapshot = await collect({ conversationId: 'thread', activeModelName: 'Gemini 4 Neon' });
  assert.deepEqual(snapshot, {
    version: 1, updatedAtMs: snapshot.updatedAtMs, conversationId: 'thread', isGenerating: true,
    context: {
      status: 'ready', usedTokens: 750, maxTokens: 1000, usagePct: 75, modelName: 'Gemini 4 Neon',
      tokens: { uncachedIn: 300, cachedIn: 450, output: 25, thinking: 10 }, cacheHitRatePct: 60,
      lastActivityMs: null, justCompacted: false, compactAdvice: { level: 'warn', shouldNotify: false },
    },
    quota: { status: 'ready', stale: false, updatedAtMs: NOW, usingLocalApiKey: false,
      ...normalizeQuotaGroups(GROUPS, { activeModelName: 'Gemini 4 Neon', nowMs: NOW }) },
    apiUsage: {
      status: 'idle', active: false, incomplete: true, readFailures: 1, updatedAtMs: NOW,
      current: { requests: 0, conversations: 0, uncachedIn: 0, cachedIn: 0, output: 0, thinking: 0, totalOut: 0, totalTokens: 0, costUsd: 0, unpricedRequests: 0, cacheHitRatePct: null },
      today: { requests: 0, conversations: 0, uncachedIn: 0, cachedIn: 0, output: 0, thinking: 0, totalOut: 0, totalTokens: 0, costUsd: 0, unpricedRequests: 0, cacheHitRatePct: null, byModel: [] },
      month: { requests: 0, conversations: 0, uncachedIn: 0, cachedIn: 0, output: 0, thinking: 0, totalOut: 0, totalTokens: 0, costUsd: 0, unpricedRequests: 0, cacheHitRatePct: null },
      budget: { limitUsd: null, baselineSpentUsd: 0, scope: 'month', sinceMs: null, spentUsd: 0, remainingUsd: null, remainingPct: null, updatedAtMs: 0, appliedRequestId: '', failedRequestId: '', saveError: null },
    },
  });
  assert.ok(Number.isSafeInteger(snapshot.updatedAtMs));
  const serialized = JSON.stringify(snapshot);
  assert.ok(!serialized.includes(SECRET));
  assert.ok(!serialized.includes('csrfToken'));
  assert.deepEqual(JSON.parse(serialized), snapshot);

  const contextFault = await collect({ conversationId: 'corrupt' });
  assert.equal(contextFault.context.status, 'unavailable');
  assert.equal(contextFault.quota.status, 'ready');
  const { collect: collectWithBadQuota } = createDesktopTelemetryCollector({
    context: { conversationsDir: dir }, quota: { now: () => { if (quotaFailure) throw new Error(SECRET); return NOW; },
      run: async file => file === '/bin/ps' ? localProcess(`--csrf_token=${SECRET} --http_port=5123`) : lsofListen(5123), fetch: async () => {
        quotaFailure = true;
        throw new Error(SECRET);
      } },
  });
  const quotaFault = await collectWithBadQuota({ conversationId: 'thread' });
  assert.equal(quotaFault.quota.status, 'unavailable');
  assert.equal(quotaFault.context.status, 'ready');
  assert.ok(!JSON.stringify(quotaFault).includes(SECRET));
  const invalid = await collect({ conversationId: '../secret' });
  assert.equal(invalid.conversationId, null);
  assert.equal(invalid.context.status, 'empty');
});

test('SQLite 不可用时优雅降级且不支持 immutable URI 时自动回退到普通只读路径', sqliteOpt, (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'compat.db');
  const db = createConversation(dbPath, { wal: false });
  try {
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, generation({ uncached: 400, cached: 600, maxContext: 2000 }));
  } finally {
    db.close();
  }

  // 1. 模拟 Node 22.0–22.12 无 node:sqlite：优雅返回 unavailable，不崩溃
  const noSqlite = createContextReader({ conversationsDir: dir, DatabaseSyncCtor: null });
  assert.equal(noSqlite({ conversationId: 'compat' }).status, 'unavailable');

  // 2. 模拟 Node 22.13–22.14 拒绝 file:...?immutable=1 URI：自动回退普通只读路径成功读取
  const attemptedLocations = [];
  class FallbackDb {
    constructor(location, opts) {
      attemptedLocations.push(String(location));
      if (String(location).startsWith('file:')) {
        throw new Error('ERR_SQLITE_ERROR: unable to open database file');
      }
      return new DatabaseSync(location, opts);
    }
  }
  const uriFallback = createContextReader({ conversationsDir: dir, DatabaseSyncCtor: FallbackDb });
  const res = uriFallback({ conversationId: 'compat' });
  assert.equal(res.status, 'ready');
  assert.equal(res.usedTokens, 1000);
  assert.equal(attemptedLocations.length, 2);
  assert.ok(attemptedLocations[0].startsWith('file:') && attemptedLocations[0].includes('?immutable=1'));
  assert.equal(attemptedLocations[1], dbPath);
});

function apiGeneration({
  uncached = 1_000_000,
  cached = 2_000_000,
  totalOut = 100_000,
  thinking = 20_000,
  modelId = 'gemini-4-neon',
  displayName = 'Gemini 4 Neon (High)',
  responseId = 'resp_abc123',
  stepIdx = 12,
} = {}) {
  const metaEntries = responseId
    ? concat(
        bytes(8, concat(bytes(1, Buffer.from('responseId')), bytes(2, Buffer.from(responseId)))),
        bytes(8, concat(bytes(1, Buffer.from('sessionId')), bytes(2, Buffer.from('12345'))))
      )
    : bytes(8, concat(bytes(1, Buffer.from('sessionID')), bytes(2, Buffer.from('12345'))));
  const usage = concat(
    int(2, uncached),
    int(3, totalOut),
    int(5, cached),
    metaEntries,
    int(9, thinking),
    int(10, Math.max(0, totalOut - thinking))
  );
  const model = concat(
    bytes(4, usage),
    bytes(19, Buffer.from(modelId)),
    bytes(21, Buffer.from(displayName))
  );
  return concat(bytes(1, model), int(2, stepIdx));
}

test('Google AI Studio API 费率与 BYOK 调用识别：准确区分 responseId 与订阅调用、含 95% 隐式缓存折扣与阶梯价', () => {
  // Gemini 4 Neon: 输入 $3/M, 缓存 $0.15/M, 输出 $15/M
  const neon = estimateGeminiApiCostUsd({
    modelName: 'gemini-4-neon',
    uncachedIn: 1_000_000,
    cachedIn: 2_000_000,
    totalOut: 100_000,
    timestampMs: Date.UTC(2026, 11, 11),
  });
  assert.equal(neon.priced, true);
  assert.equal(neon.modelLabel, 'Gemini 4 Neon');
  assert.equal(Number(neon.costUsd.toFixed(4)), 4.8); // 3.0 + 0.3 + 1.5

  // Gemini 4 Carbon / Argon: 2026-12-01 前优惠价 $2/$10，2026-12-01 起标准价 $4/$20
  const carbonNov = resolveGeminiModelRates('Gemini 4 Argon', Date.UTC(2026, 10, 15));
  assert.deepEqual(carbonNov, { label: 'Gemini 4 Argon', input: 2.0, cachedInput: 0.1, output: 10.0 });
  const carbonDec = resolveGeminiModelRates('Gemini 4 Carbon (High)', Date.UTC(2026, 11, 11));
  assert.deepEqual(carbonDec, { label: 'Gemini 4 Carbon', input: 4.0, cachedInput: 0.2, output: 20.0 });

  // Gemini 3.1 Pro > 200K 上下文阶梯价
  const proLong = resolveGeminiModelRates('gemini-3.1-pro', Date.UTC(2026, 11, 11), 250_000);
  assert.deepEqual(proLong, { label: 'Gemini 3.1 Pro', input: 4.0, cachedInput: 0.4, output: 18.0 });

  // Gemini 3 Flash Preview ($0.50 / $0.05 / $3.00) 与 Gemini 3.8 Flash (2026 $0.75 / 2027 $1.50) 独立定价
  const g3Flash = estimateGeminiApiCostUsd({
    modelName: 'gemini-3-flash-preview',
    uncachedIn: 1_000_000,
    cachedIn: 1_000_000,
    totalOut: 1_000_000,
    timestampMs: Date.UTC(2026, 11, 11),
  });
  assert.equal(g3Flash.priced, true);
  assert.equal(g3Flash.modelLabel, 'Gemini 3 Flash');
  assert.equal(Number(g3Flash.costUsd.toFixed(4)), 3.55); // 0.50 + 0.05 + 3.00
  assert.equal(resolveGeminiModelRates('gemini-3.8-flash', Date.UTC(2026, 11, 11)).input, 0.75);
  assert.equal(resolveGeminiModelRates('gemini-3.8-flash', Date.UTC(2027, 0, 2)).input, 1.5);

  // parseApiUsageRow 仅认 responseId 走 API Key 的行，跳过订阅行（sessionID）
  const byokRow = parseApiUsageRow({ data: apiGeneration({ responseId: 'resp_01' }) });
  assert.ok(byokRow);
  assert.equal(byokRow.modelName, 'gemini-4-neon');
  assert.equal(byokRow.uncachedIn, 1_000_000);
  assert.equal(parseApiUsageRow({ data: apiGeneration({ responseId: '' }) }), null);
});

test('Google AI Studio API 跨会话统计与预算余额持久化：仅计 API 调用、区分今日/本月、重启不丢预算', sqliteOpt, async (t) => {
  const dir = tempDir(t);
  const budgetPath = join(dir, 'agy-plus-api-budget.json');
  const todayNoon = new Date(2026, 11, 11, 12, 0, 0).getTime();
  const yesterdayNoon = new Date(2026, 11, 10, 12, 0, 0).getTime();

  // 会话 A：昨天 1 轮 API + 今天 1 轮订阅（不得计入） + 今天 1 轮 API
  const dbA = createConversation(join(dir, 'conv-a.db'));
  try {
    dbA.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, apiGeneration({ uncached: 500_000, cached: 0, totalOut: 0, stepIdx: 1 })); // $1.50 (昨天)
    dbA.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(2, apiGeneration({ uncached: 1_000_000, cached: 0, totalOut: 0, responseId: '', stepIdx: 2 })); // 订阅，忽略
    dbA.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(3, apiGeneration({ uncached: 1_000_000, cached: 2_000_000, totalOut: 100_000, stepIdx: 3 })); // $4.80 (今天)
    dbA.prepare('INSERT INTO steps VALUES (1, 1, 3, ?)').run(bytes(1, timestamp(yesterdayNoon)));
    dbA.prepare('INSERT INTO steps VALUES (2, 1, 3, ?)').run(bytes(1, timestamp(todayNoon - 1000)));
    dbA.prepare('INSERT INTO steps VALUES (3, 1, 3, ?)').run(bytes(1, timestamp(todayNoon)));
  } finally {
    dbA.close();
  }

  // 会话 B（另一项目）：今天 1 轮 Gemini 4 Hydrogen ($1.5/M in, $7.5/M out)
  const dbB = createConversation(join(dir, 'conv-b.db'));
  try {
    dbB.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, apiGeneration({
      uncached: 200_000, cached: 0, totalOut: 100_000, modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', stepIdx: 1,
    })); // 0.30 + 0.75 = $1.05
    dbB.prepare('INSERT INTO steps VALUES (1, 1, 3, ?)').run(bytes(1, timestamp(todayNoon + 5000)));
  } finally {
    dbB.close();
  }

  const collector = createApiUsageCollector({
    conversationsDir: dir,
    budgetPath,
    now: () => todayNoon + 60_000,
    ttlMs: 0,
  });

  const first = collector({ conversationId: 'conv-a', usingLocalApiKey: true });
  assert.equal(first.status, 'ready');
  assert.equal(first.active, true);
  // 当前会话 A 含昨天 $1.50 + 今天 $4.80 = $6.30
  assert.equal(first.current.costUsd, 6.3);
  assert.equal(first.current.requests, 2);
  // 今日跨两个会话：$4.80 + $1.05 = $5.85
  assert.equal(first.today.costUsd, 5.85);
  assert.equal(first.today.conversations, 2);
  assert.equal(first.today.requests, 2);
  // 本月总计：$1.50 + $4.80 + $1.05 = $7.35
  assert.equal(first.month.costUsd, 7.35);

  // 保存预算：$50 上限 + $2.65 历史校准，按本月扣减 -> 已消耗 $10.00，剩余 $40.00 (80%)
  const withBudget = collector({
    conversationId: 'conv-a',
    usingLocalApiKey: true,
    budgetUpdate: { requestId: 'win1-1', limitUsd: 50, baselineSpentUsd: 2.65, scope: 'month' },
  });
  assert.equal(withBudget.budget.limitUsd, 50);
  assert.equal(withBudget.budget.spentUsd, 10);
  assert.equal(withBudget.budget.remainingUsd, 40);
  assert.equal(withBudget.budget.remainingPct, 80);
  assert.equal(withBudget.budget.appliedRequestId, 'win1-1');
  assert.equal(withBudget.budget.saveError, null);

  // 新页面（不同 docToken）提交不同 requestId 绝不被旧请求吞掉
  const updatedByNewWin = collector({
    conversationId: 'conv-a',
    usingLocalApiKey: true,
    budgetUpdate: { requestId: 'win2-1', limitUsd: 20, baselineSpentUsd: 0, scope: 'month' },
  });
  assert.equal(updatedByNewWin.budget.limitUsd, 20);
  assert.equal(updatedByNewWin.budget.appliedRequestId, 'win2-1');

  // 恢复 $50 以便校验重启持久化
  collector({
    conversationId: 'conv-a',
    usingLocalApiKey: true,
    budgetUpdate: { requestId: 'win2-2', limitUsd: 50, baselineSpentUsd: 2.65, scope: 'month' },
  });

  // 删除 conv-b.db 后，其本月花费自动归档保留，不导致本月花费骤减或剩余预算虚增
  rmSync(join(dir, 'conv-b.db'));
  const afterDelete = collector({ conversationId: 'conv-a', usingLocalApiKey: true });
  assert.equal(afterDelete.month.costUsd, 7.35);
  assert.equal(afterDelete.today.costUsd, 5.85);
  assert.equal(afterDelete.budget.remainingUsd, 40);

  // 模拟进程重启：新建 collector 读取同一个 budgetPath 与归档账本，预算和已删对话花费均保留
  const reloaded = createApiUsageCollector({
    conversationsDir: dir,
    budgetPath,
    now: () => todayNoon + 120_000,
    ttlMs: 0,
  })({ conversationId: 'conv-a', usingLocalApiKey: true });
  assert.equal(reloaded.budget.limitUsd, 50);
  assert.equal(reloaded.budget.remainingUsd, 40);
  assert.equal(reloaded.month.costUsd, 7.35);

  // 跨月老对话冷启动打开时绝不被跳过，仍能完整读取本对话历史 API 花费（按 11 月 Argon $2/$10 计费）
  const novTs = Date.UTC(2026, 10, 15, 12, 0, 0);
  const oldPath = join(dir, 'conv-old-nov.db');
  const dbOld = createConversation(oldPath);
  try {
    dbOld.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, apiGeneration({
      uncached: 1_000_000, cached: 0, totalOut: 0, modelId: 'gemini-4-argon', displayName: 'Gemini 4 Argon', stepIdx: 1,
    }));
    dbOld.prepare('INSERT INTO steps VALUES (1, 1, 3, ?)').run(bytes(1, timestamp(novTs)));
  } finally {
    dbOld.close();
  }
  const { utimesSync } = await import('node:fs');
  utimesSync(oldPath, new Date(novTs), new Date(novTs));
  const coldCollector = createApiUsageCollector({
    conversationsDir: dir,
    budgetPath,
    now: () => todayNoon + 180_000,
    ttlMs: 0,
  });
  // 先以其他会话冷启动（此时 conv-old-nov 被标为 skippedOld），再切换到 conv-old-nov 立即补读
  coldCollector({ conversationId: 'conv-a', usingLocalApiKey: true });
  const oldSnap = coldCollector({ conversationId: 'conv-old-nov', usingLocalApiKey: true });
  assert.equal(oldSnap.current.costUsd, 2); // 11 月 Argon 输入 $2/M

  // SQLite 不可用时必须返回 unavailable 且 costUsd 为 null（绝不误报 $0.00）
  const noDbCollector = createApiUsageCollector({
    conversationsDir: dir,
    budgetPath,
    DatabaseSyncCtor: null,
    now: () => todayNoon,
  });
  const unavailSnap = noDbCollector({ conversationId: 'conv-a', usingLocalApiKey: true });
  assert.equal(unavailSnap.status, 'unavailable');
  assert.equal(unavailSnap.today.costUsd, null);
  assert.equal(unavailSnap.budget.spentUsd, null);

  // 写盘失败（把 budgetPath 指向已有目录触发 EISDIR）绝不伪造 appliedRequestId
  const unwritableDir = join(dir, 'not-a-file');
  mkdirSync(unwritableDir);
  const failWriteCollector = createApiUsageCollector({
    conversationsDir: dir,
    budgetPath: unwritableDir,
    ledgerPath: null,
    now: () => todayNoon,
  });
  const failRes = failWriteCollector({
    conversationId: 'conv-a',
    usingLocalApiKey: true,
    budgetUpdate: { requestId: 'fail-1', limitUsd: 88, baselineSpentUsd: 0, scope: 'month' },
  });
  assert.equal(failRes.budget.appliedRequestId, '');
  assert.equal(failRes.budget.failedRequestId, 'fail-1');
  assert.equal(failRes.budget.saveError, 'write_failed');
  assert.equal(failRes.budget.limitUsd, null);

  // GetUserStatus.isUsingLocalGeminiApiKey === true 透传到 quota.usingLocalApiKey（含订阅额度组为空的场景）
  const fetchQuotaEmptyPools = createQuotaFetcher({
    daemonDir: dir,
    now: () => todayNoon,
    run: async (file) => file === '/bin/ps' ? localProcess(`--csrf_token=${SECRET} --http_port=5123`) : lsofListen(5123),
    fetch: async (url) => {
      if (url.endsWith('GetUserStatus')) return fakeResponse({ userStatus: { isUsingLocalGeminiApiKey: true } });
      return fakeResponse({ groups: [] });
    },
  });
  const qEmpty = await fetchQuotaEmptyPools({ activeModelName: 'Gemini 4 Neon' });
  assert.equal(qEmpty.status, 'ready');
  assert.equal(qEmpty.usingLocalApiKey, true);
  assert.deepEqual(qEmpty.pools, []);
});

test('Google AI Studio API 边界守卫：已删大对话按日聚合压缩、缺时间戳不污染今日、非法预算不清空旧值、坏库/未定价标部分统计', sqliteOpt, async (t) => {
  const dir = tempDir(t);
  const budgetPath = join(dir, 'agy-plus-api-budget.json');
  const ledgerPath = join(dir, 'agy-plus-api-ledger.json');
  const todayNoon = new Date(2026, 11, 11, 12, 0, 0).getTime();

  // 1. 含 300 轮调用的大对话，删掉后账本必须按日聚合压缩，不触发 2MB 上限
  const dbBig = createConversation(join(dir, 'conv-big.db'));
  try {
    const insGen = dbBig.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    const insStep = dbBig.prepare('INSERT INTO steps VALUES (?, 1, 3, ?)');
    const tsBlob = bytes(1, timestamp(todayNoon));
    for (let i = 1; i <= 300; i += 1) {
      insGen.run(i, apiGeneration({ uncached: 10_000, cached: 0, totalOut: 0, stepIdx: i })); // 每轮 $0.03，共 $9.00
      insStep.run(i, tsBlob);
    }
  } finally {
    dbBig.close();
  }

  // 2. 缺步骤时间戳的历史对话：不能用 DB mtime 误算进今日/本月，但保留在 current
  const dbNoTs = createConversation(join(dir, 'conv-no-ts.db'), { steps: false });
  try {
    dbNoTs.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, apiGeneration({ uncached: 1_000_000, cached: 0, totalOut: 0, stepIdx: 1 })); // $3.00
  } finally {
    dbNoTs.close();
  }

  const collector = createApiUsageCollector({
    conversationsDir: dir,
    budgetPath,
    ledgerPath,
    now: () => todayNoon + 60_000,
    ttlMs: 0,
  });

  // 先扫描并保存 $100 预算
  const snap1 = collector({
    conversationId: 'conv-no-ts',
    usingLocalApiKey: true,
    budgetUpdate: { requestId: 'ok-1', limitUsd: 100, baselineSpentUsd: 0, scope: 'month' },
  });
  // conv-no-ts 缺少时间戳：不污染今日/本月 ($9.00)，但必须标记 incomplete: true 提示部分统计
  assert.equal(snap1.incomplete, true);
  assert.equal(snap1.readFailures, 0);
  assert.equal(snap1.current.costUsd, 3);
  assert.equal(snap1.today.costUsd, 9);
  assert.equal(snap1.today.requests, 300);
  assert.equal(snap1.month.costUsd, 9);
  assert.equal(snap1.budget.limitUsd, 100);

  // 存在未落盘日志（-journal）时必须保留上次成功缓存并标记 readFailures > 0，绝不把花费覆盖成 $0
  writeFileSync(join(dir, 'conv-big.db-journal'), 'active-journal');
  const whileJournal = collector({ conversationId: 'conv-no-ts', usingLocalApiKey: true });
  assert.equal(whileJournal.today.costUsd, 9);
  assert.equal(whileJournal.incomplete, true);
  assert.equal(whileJournal.readFailures, 1);
  rmSync(join(dir, 'conv-big.db-journal'));

  // 非法预算值（-1 / 超上限）必须被拒并返回 invalid_value，绝不清空已保存的 $100 预算
  const badNeg = collector({
    conversationId: 'conv-no-ts',
    usingLocalApiKey: true,
    budgetUpdate: { requestId: 'bad-neg', limitUsd: -1, baselineSpentUsd: 0, scope: 'month' },
  });
  assert.equal(badNeg.budget.limitUsd, 100);
  assert.equal(badNeg.budget.failedRequestId, 'bad-neg');
  assert.equal(badNeg.budget.saveError, 'invalid_value');

  const badHuge = collector({
    conversationId: 'conv-no-ts',
    usingLocalApiKey: true,
    budgetUpdate: { requestId: 'bad-huge', limitUsd: 2_000_000, baselineSpentUsd: 0, scope: 'month' },
  });
  assert.equal(badHuge.budget.limitUsd, 100);
  assert.equal(badHuge.budget.failedRequestId, 'bad-huge');
  assert.equal(badHuge.budget.saveError, 'invalid_value');

  // 删除 300 轮大对话后，即便未触发下一次扫描就直接重启进程，knownByConv 也能续接月度花费（不丢 $9）
  rmSync(join(dir, 'conv-big.db'));
  const reloadedAfterCrashDelete = createApiUsageCollector({
    conversationsDir: dir,
    budgetPath,
    ledgerPath,
    now: () => todayNoon + 120_000,
    ttlMs: 0,
  })({ conversationId: 'conv-no-ts', usingLocalApiKey: true });
  assert.equal(reloadedAfterCrashDelete.today.costUsd, 9);
  assert.equal(reloadedAfterCrashDelete.today.requests, 300);

  const { readFileSync } = await import('node:fs');
  const ledgerRaw = readFileSync(ledgerPath, 'utf8');
  assert.ok(ledgerRaw.length < 2048);
  const ledgerJson = JSON.parse(ledgerRaw);
  assert.equal(ledgerJson.deletedByConv['conv-big'].length, 1);
  assert.equal(ledgerJson.deletedByConv['conv-big'][0].requests, 300);

  // 1,000 笔极小额调用（每笔 $0.000048，合计 $0.048）删除归档后绝不逐笔舍入归零
  const dbMicro = createConversation(join(dir, 'conv-micro.db'));
  try {
    const insGen = dbMicro.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
    const insStep = dbMicro.prepare('INSERT INTO steps VALUES (?, 1, 3, ?)');
    const tsBlob = bytes(1, timestamp(todayNoon));
    for (let i = 1; i <= 1000; i += 1) {
      insGen.run(i, apiGeneration({ uncached: 16, cached: 0, totalOut: 0, stepIdx: i })); // 16 * $3/1M = $0.000048
      insStep.run(i, tsBlob);
    }
  } finally {
    dbMicro.close();
  }
  const microCollector = createApiUsageCollector({
    conversationsDir: dir,
    budgetPath,
    ledgerPath,
    now: () => todayNoon + 180_000,
    ttlMs: 0,
  });
  const beforeMicroDel = microCollector({ conversationId: 'conv-no-ts', usingLocalApiKey: true });
  assert.equal(beforeMicroDel.today.costUsd, 9.048);
  rmSync(join(dir, 'conv-micro.db'));
  const afterMicroDel = microCollector({ conversationId: 'conv-no-ts', usingLocalApiKey: true });
  assert.equal(afterMicroDel.today.costUsd, 9.048);

  // 预算校准额跨日/跨月后自动失效，绝不在次日零调用时继续扣减旧校准额
  let clockMs = todayNoon;
  const scopedBudgetPath = join(dir, 'scoped-budget.json');
  const scopedCollector = createApiUsageCollector({
    conversationsDir: dir,
    budgetPath: scopedBudgetPath,
    ledgerPath: null,
    now: () => clockMs,
    ttlMs: 0,
  });
  const day1 = scopedCollector({
    conversationId: 'conv-no-ts',
    usingLocalApiKey: true,
    budgetUpdate: { requestId: 'day-1', limitUsd: 50, baselineSpentUsd: 45, scope: 'today' },
  });
  assert.equal(day1.budget.spentUsd, 45);
  assert.equal(day1.budget.remainingUsd, 5);
  clockMs = new Date(2026, 11, 12, 9, 0, 0).getTime(); // 次日
  const day2 = scopedCollector({ conversationId: 'conv-no-ts', usingLocalApiKey: true });
  assert.equal(day2.budget.spentUsd, 0);
  assert.equal(day2.budget.remainingUsd, 50);

  // 订阅额度接口 503 时仍必须调用 GetUserStatus 识别 API Key 模式，绝不隐藏 API 花费与预警
  const fetchQuotaOn503 = createQuotaFetcher({
    daemonDir: dir,
    now: () => todayNoon,
    run: async (file) => file === '/bin/ps' ? localProcess(`--csrf_token=${SECRET} --http_port=5123`) : lsofListen(5123),
    fetch: async (url) => {
      if (url.endsWith('GetUserStatus')) return fakeResponse({ userStatus: { isUsingLocalGeminiApiKey: true } });
      return { ok: false, status: 503, json: async () => ({}) };
    },
  });
  const q503 = await fetchQuotaOn503({ activeModelName: 'Gemini 4 Neon' });
  assert.equal(q503.status, 'ready');
  assert.equal(q503.usingLocalApiKey, true);
  assert.deepEqual(q503.pools, []);

  // 存在损坏对话库时，必须标记 incomplete: true 与 readFailures: 1
  writeFileSync(join(dir, 'conv-broken.db'), 'not a sqlite db');
  const withCorrupt = collector({ conversationId: 'conv-no-ts', usingLocalApiKey: true });
  assert.equal(withCorrupt.incomplete, true);
  assert.equal(withCorrupt.readFailures, 1);
});
