import { execFile } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SERVICE = '/exa.language_server_pb.LanguageServerService/';
const TIMEOUT_MS = 3000;
const MODEL_HINT = /\b(?:gemini|claude|gpt(?:-oss)?|orchestrator|deepseek|qwen|gemma|mistral|llama|grok)\b(?:[ -]+(?:\d+(?:\.\d+)*|neon|carbon|argon|hydrogen|opus|sonnet|haiku|flash|pro|lite|mini|nano|thinking|preview)\b)*/gi;

export function formatResetCountdown(resetAtMs, nowMs = Date.now()) {
  if (!Number.isFinite(resetAtMs)) return '--';
  const remaining = resetAtMs - nowMs;
  if (remaining <= 0) return '即将重置';
  const minutes = Math.floor(remaining / 60_000);
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`;
  if (hours >= 1) return `${hours}h ${minutes % 60}m`;
  return `${Math.max(1, minutes)}m`;
}

function safeText(value, secret) {
  if (typeof value !== 'string' || (secret && value.includes(secret))) return '';
  return value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 160);
}

function bucketWindow(bucket) {
  const labels = [bucket.type, bucket.window, bucket.id, bucket.bucketId, bucket.bucketType,
    bucket.name, bucket.label, bucket.displayName, bucket.period, bucket.durationSeconds,
    bucket.duration?.seconds ?? bucket.duration];
  for (const value of labels) {
    const label = String(value ?? '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^a-z0-9]+/g, ' ');
    if (/\b(?:weekly|week|7 *d(?:ays?)?|604800 *s?)\b/.test(label)) return 'weekly';
    if (/\b(?:(?:5|five) *h(?:ours?)?|18000 *s?)\b/.test(label)) return 'fiveHour';
  }
  return null;
}

function readPools(groups, secret) {
  if (!Array.isArray(groups)) return [];
  const pools = [];
  const ids = new Set();
  for (const group of groups) {
    if (!Array.isArray(group?.buckets)) continue;
    const displayName = safeText(group.displayName, secret).replace(/\s+/g, ' ');
    let title = displayName.replace(/\s+models$/i, '');
    if (/^claude\b/i.test(title)) title = 'Claude & GPT';
    if (!title) title = `额度池 ${pools.length + 1}`;
    const baseId = safeText(group.id, secret) || safeText(group.groupId, secret)
      || title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || `pool-${pools.length + 1}`;
    let id = baseId;
    for (let suffix = 2; ids.has(id); suffix++) id = `${baseId}-${suffix}`;
    ids.add(id);
    const description = typeof group.description === 'string' ? group.description.slice(0, 4096) : '';
    const modelsHint = (description.match(MODEL_HINT) ?? []).map(hint => safeText(hint, secret)).filter(Boolean);
    const windows = { fiveHour: null, weekly: null };
    for (const bucket of group.buckets) {
      if (!Number.isFinite(bucket?.remainingFraction)) continue;
      const window = bucketWindow(bucket);
      if (!window || windows[window]) continue;
      const pct = Math.max(0, Math.min(100, Math.round(bucket.remainingFraction * 100)));
      const resetAtMs = typeof bucket.resetTime === 'string' && /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(bucket.resetTime)
        ? Date.parse(bucket.resetTime) : NaN;
      windows[window] = { pct, resetAtMs: Number.isFinite(resetAtMs) ? resetAtMs : null };
    }
    pools.push({ id, title, displayName, modelsHint, ...windows });
  }
  return pools;
}

function matchText(value) {
  return typeof value === 'string' ? value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() : '';
}

function modelMatchScore(model, label) {
  const hint = matchText(label);
  if (!hint) return 0;
  if (hint === model) return 1000 + hint.length;
  if (` ${model} `.includes(` ${hint} `)) return hint.length;
  if (` ${hint} `.includes(` ${model} `)) return model.length;
  return 0;
}

function presentPools(pools, { activeModelName, nowMs = Date.now() } = {}) {
  const model = matchText(activeModelName);
  let activeIndex = -1;
  let bestScore = 0;
  for (let index = 0; index < pools.length && model; index++) {
    const { title, displayName, modelsHint } = pools[index];
    const labels = [...modelsHint, title, displayName, ...title.split('&')];
    for (const label of labels) {
      const score = modelMatchScore(model, label);
      if (score > bestScore) {
        activeIndex = index;
        bestScore = score;
      }
    }
  }
  const headline = pool => pool.weekly?.pct === 0 ? 0 : pool.fiveHour?.pct ?? pool.weekly?.pct ?? null;
  if (activeIndex === -1) activeIndex = pools.findIndex(pool => headline(pool) > 0);
  if (activeIndex === -1 && pools.length) activeIndex = 0;
  const activePool = pools[activeIndex];
  const presentBucket = bucket => bucket && {
    ...bucket,
    resetText: bucket.resetAtMs === null && bucket.pct === 100
      ? '满额' : formatResetCountdown(bucket.resetAtMs, nowMs),
  };
  return {
    headlinePct: activePool ? headline(activePool) : null,
    activePoolId: activePool?.id ?? null,
    pools: pools.map(({ id, title, fiveHour, weekly }, index) => ({
      id, title, active: index === activeIndex, fiveHour: presentBucket(fiveHour), weekly: presentBucket(weekly),
    })),
  };
}

export function normalizeQuotaGroups(groups, options) {
  return presentPools(readPools(groups), options);
}

function parsePort(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null;
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function readDaemonCredential(daemonDir, pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  let entries;
  try {
    entries = readdirSync(daemonDir, { withFileTypes: true });
  } catch {
    return null;
  }
  let match = null;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const data = JSON.parse(readFileSync(join(daemonDir, entry.name), 'utf8'));
      if (Number(data?.pid) !== pid || typeof data.csrfToken !== 'string' || !data.csrfToken.trim()) continue;
      const credential = { csrfToken: data.csrfToken.trim(), httpPort: parsePort(data.httpPort) };
      if (credential.httpPort !== null) return credential;
      match ??= credential;
    } catch {
      // 守护进程可能刚写了一半，继续扫描其他文件。
    }
  }
  return match;
}

// 公开查询只用于确认匹配结果，令牌由请求模块内部持有。
export function resolveDaemonCredentialFromDir(daemonDir, pid) {
  const match = readDaemonCredential(daemonDir, pid);
  return match && { httpPort: match.httpPort };
}

function runCommand(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function readFlag(command, name) {
  const match = command.match(new RegExp(`(?:^|\\s)--${name}(?:=|\\s+)(?:"([^"]*)"|'([^']*)'|(\\S+))`));
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  return value && !value.startsWith('--') ? value : null;
}

function parseProcesses(output) {
  const processes = [];
  for (const line of output.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+\d+\s+(.+)$/);
    if (!match) continue;
    const [, pid, command] = match;
    const executable = command.split(/\s+--/, 1)[0].trim().replace(/^["']|["']$/g, '');
    if (!/(?:^|\/)language_server(?:[_-][\w-]+)?$/.test(executable)) continue;
    if (/\.antigravity-hub-server|Antigravity IDE\.app\//i.test(command)) continue;
    if (/ssh/i.test(readFlag(command, 'workspace_id') ?? '')) continue;
    processes.push({ pid: Number(pid), command });
  }
  return processes;
}

async function loopbackPorts(run, pid) {
  const output = await run('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN']);
  const ports = new Set();
  for (const match of output.matchAll(/\bTCP\s+127\.0\.0\.1:(\d+)\s+\(LISTEN\)/g)) {
    const port = parsePort(match[1]);
    if (port !== null) ports.add(port);
  }
  return [...ports];
}

function mayUseHttpProxy() {
  const proxyEnabled = process.env.NODE_USE_ENV_PROXY === '1' || process.execArgv.includes('--use-env-proxy')
    || /(?:^|[\s"'])--use-env-proxy(?=[\s"']|$)/.test(process.env.NODE_OPTIONS ?? '');
  if (!proxyEnabled || !(process.env.http_proxy ?? process.env.HTTP_PROXY)) return false;
  const noProxy = process.env.no_proxy ?? process.env.NO_PROXY ?? '';
  return noProxy !== '*' && !noProxy.split(/[,\s]+/).includes('127.0.0.1');
}

function unavailableQuota() {
  return {
    status: 'unavailable',
    stale: false,
    updatedAtMs: null,
    headlinePct: null,
    activePoolId: null,
    pools: [],
    usingLocalApiKey: false,
  };
}

export function createQuotaFetcher(options = {}) {
  const { daemonDir = join(homedir(), '.gemini', 'antigravity', 'daemon'),
    run = runCommand, fetch: fetchFn = globalThis.fetch, now = Date.now, ttlMs = 5000 } = options;
  let lastSuccess = null;
  let lastAttempt = null;
  let inFlight = null;

  function currentTime() {
    try {
      const time = now();
      if (Number.isFinite(time)) return time;
    } catch {
      // 注入的时钟故障不影响快照，也不暴露内部异常。
    }
    return Date.now();
  }

  async function request(port, csrfToken, method) {
    const res = await fetchFn(`http://127.0.0.1:${port}${SERVICE}${method}`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': csrfToken },
      body: '{}',
    });
    return { ok: Boolean(res?.ok), status: Number(res?.status || 0), data: res?.ok ? await res.json() : null };
  }

  async function readQuota() {
    if (!options.fetch && mayUseHttpProxy()) return null;
    const processes = parseProcesses(await run('/bin/ps', ['-eo', 'pid,ppid,command']));
    for (const { pid, command } of processes) {
      try {
        const cliToken = readFlag(command, 'csrf_token')?.trim() || null;
        const cliPort = parsePort(readFlag(command, 'http_port'))
          ?? parsePort(readFlag(command, 'http_server_port'));
        const daemon = cliToken && cliPort !== null ? null : readDaemonCredential(daemonDir, pid);
        const csrfToken = cliToken ?? daemon?.csrfToken;
        if (!csrfToken) continue;
        // 严格要求所有候选端口均通过当前 language_server PID 的监听归属校验，避免令牌误发给其他本机服务
        const ownedPorts = await loopbackPorts(run, pid);
        if (!ownedPorts.length) continue;
        const preferredPort = cliPort ?? daemon?.httpPort;
        const ports = preferredPort != null
          ? (ownedPorts.includes(preferredPort) ? [preferredPort] : [])
          : ownedPorts;
        const fallbackStatusPorts = [];
        for (const candidate of ports) {
          try {
            const summaryRes = await request(candidate, csrfToken, 'RetrieveUserQuotaSummary');
            if (!summaryRes.ok || !summaryRes.data) {
              if (summaryRes.status >= 500) fallbackStatusPorts.push(candidate);
              continue;
            }
            const data = summaryRes.data;
            const pools = readPools(data.response?.groups ?? data.groups, csrfToken);
            const statusRes = await request(candidate, csrfToken, 'GetUserStatus').catch(() => null);
            const status = statusRes?.ok ? statusRes.data : null;
            const userStatus = status?.response?.userStatus ?? status?.userStatus;
            const usingLocalApiKey = Boolean(userStatus?.isUsingLocalGeminiApiKey);
            if (pools.length) return { status: 'ready', pools, usingLocalApiKey, updatedAtMs: currentTime() };
            if (userStatus?.userTier?.id === 'agy-business-paygo-tier') {
              return { status: 'paygo', pools: [], usingLocalApiKey, updatedAtMs: currentTime() };
            }
            if (usingLocalApiKey) {
              return { status: 'ready', pools: [], usingLocalApiKey: true, updatedAtMs: currentTime() };
            }
          } catch {
            // 网络与解析错误可能包含请求详情，直接尝试下一个候选端口。
          }
        }
        // 订阅额度接口临时 5xx 时，仍尝试 GetUserStatus 确认本地 API Key / Paygo 模式，避免隐藏 API 花费与预警
        for (const candidate of fallbackStatusPorts) {
          try {
            const statusRes = await request(candidate, csrfToken, 'GetUserStatus');
            const status = statusRes?.ok ? statusRes.data : null;
            const userStatus = status?.response?.userStatus ?? status?.userStatus;
            if (userStatus?.isUsingLocalGeminiApiKey) {
              return { status: 'ready', pools: [], usingLocalApiKey: true, updatedAtMs: currentTime() };
            }
            if (userStatus?.userTier?.id === 'agy-business-paygo-tier') {
              return { status: 'paygo', pools: [], usingLocalApiKey: false, updatedAtMs: currentTime() };
            }
          } catch {
            // 忽略单个端口故障，继续兜底尝试下一个
          }
        }
      } catch {
        // 当前进程可能已退出，继续尝试其他本机进程。
      }
    }
    return null;
  }

  return async function fetchQuota(input) {
    if (!lastAttempt || currentTime() - lastAttempt.atMs >= ttlMs) {
      inFlight ??= readQuota().catch(() => null).then(result => {
        if (result) lastSuccess = result;
        lastAttempt = { atMs: currentTime(), result: lastSuccess, stale: !result && lastSuccess !== null };
      }).finally(() => { inFlight = null; });
      await inFlight;
    }
    const { result, stale } = lastAttempt;
    if (!result) return unavailableQuota();
    return {
      status: result.status,
      stale,
      updatedAtMs: result.updatedAtMs,
      usingLocalApiKey: Boolean(result.usingLocalApiKey),
      ...presentPools(result.pools, { activeModelName: input?.activeModelName, nowMs: currentTime() }),
    };
  };
}
