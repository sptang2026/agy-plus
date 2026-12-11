import { createApiUsageCollector } from './telemetry-api-usage.mjs';
import { createContextReader, isValidConversationId } from './telemetry-context.mjs';
import { createQuotaFetcher } from './telemetry-quota.mjs';

function unavailableApiUsage(usingLocalApiKey = false) {
  const empty = { requests: 0, conversations: 0, uncachedIn: 0, cachedIn: 0, output: 0, thinking: 0, totalOut: 0, totalTokens: 0, costUsd: null, unpricedRequests: 0, cacheHitRatePct: null };
  return {
    status: 'unavailable',
    active: Boolean(usingLocalApiKey),
    incomplete: true,
    readFailures: 0,
    updatedAtMs: null,
    current: { ...empty },
    today: { ...empty, byModel: [] },
    month: { ...empty },
    budget: { limitUsd: null, baselineSpentUsd: 0, scope: 'month', sinceMs: null, spentUsd: null, remainingUsd: null, remainingPct: null, updatedAtMs: 0, appliedRequestId: '', failedRequestId: '', saveError: null },
  };
}

export function createDesktopTelemetryCollector(options = {}) {
  const fetchQuota = createQuotaFetcher(options.quota);
  const readContext = createContextReader(options.context);
  const apiUsageOptions = {
    ...(options.context?.conversationsDir ? { conversationsDir: options.context.conversationsDir } : {}),
    ...(options.apiUsage ?? {}),
  };
  const collectApiUsage = createApiUsageCollector(apiUsageOptions);

  return {
    async collect({ conversationId, activeModelName, budgetUpdate = null } = {}) {
      const id = isValidConversationId(conversationId) ? conversationId : null;
      const [quota, { isGenerating, ...context }] = await Promise.all([
        Promise.resolve().then(() => fetchQuota({ activeModelName })).catch(() => ({
          status: 'unavailable',
          stale: false,
          updatedAtMs: null,
          headlinePct: null,
          activePoolId: null,
          pools: [],
          usingLocalApiKey: false,
        })),
        Promise.resolve().then(() => readContext({ conversationId: id, activeModelName })).catch(() => ({
          status: 'unavailable',
          usedTokens: null,
          maxTokens: null,
          usagePct: null,
          modelName: '',
          tokens: null,
          cacheHitRatePct: null,
          lastActivityMs: null,
          justCompacted: false,
          compactAdvice: { level: 'none', shouldNotify: false },
          isGenerating: false,
        })),
      ]);
      const apiUsage = await Promise.resolve()
        .then(() =>
          collectApiUsage({
            conversationId: id,
            usingLocalApiKey: Boolean(quota.usingLocalApiKey),
            budgetUpdate,
          })
        )
        .catch(() => unavailableApiUsage(Boolean(quota.usingLocalApiKey)));
      return { version: 1, updatedAtMs: Date.now(), conversationId: id, isGenerating, context, quota, apiUsage };
    },
  };
}
