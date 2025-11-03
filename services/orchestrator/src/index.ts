type HealthStatus = "UP" | "DEGRADED" | "DOWN";

interface ZoneConfig {
  id: string;
  label: string;
  description: string;
  baseUrl: string;
  costCoefficient: number;
  requestCost: number;
  performanceBias: number;
  estimatedLatencyMs: number;
  healthPath?: string;
  analyticsPath?: string;
  confirmPath?: string;
}

interface ZoneAnalytics {
  zone: string;
  totals: {
    confirmed: number;
    failed: number;
  };
  successRate: number;
  averageProcessingTimeMs: number;
  lastProcessingTimeMs: number | null;
  recentLatenciesMs: number[];
}

interface ZoneRuntime {
  config: ZoneConfig;
  status: HealthStatus;
  totalRequests: number;
  totalSuccess: number;
  totalFailures: number;
  lastHealthCheckAt: number | null;
  lastMessage: string | null;
  latencyEma: number | null;
  recentLatencies: number[];
  cachedAnalytics: ZoneAnalytics | null;
}

interface OrchestratorConfig {
  port: number;
  requestTimeoutMs: number;
  healthIntervalMs: number;
  budgetLimit: number;
  budgetWindowMs: number;
}

interface ConfirmRequestPayload {
  transactionId: string;
  payload: string;
  difficulty?: number;
  preferredMode?: "auto" | "cost" | "performance" | "budget";
  overrideZone?: string;
}

interface OrchestratorMetrics {
  totalRequests: number;
  totalFailures: number;
  totalProcessingTimeMs: number;
  budgetSpent: number;
}

interface BudgetState {
  limit: number;
  spent: number;
  windowMs: number;
  windowStartedAt: number;
  usageCounts: Map<string, number>;
}

const orchestratorConfig: OrchestratorConfig = {
  port: Number(process.env.PORT ?? 4100),
  requestTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS ?? 8_000),
  healthIntervalMs: Number(process.env.HEALTH_INTERVAL_MS ?? 5_000),
  budgetLimit: Number(process.env.BUDGET_LIMIT ?? 1_000),
  budgetWindowMs: numericEnv(process.env.BUDGET_WINDOW_MS, 180_000),
};

const zoneConfigs: ZoneConfig[] = [
  {
    id: process.env.ZONE1_ID ?? "zone-1",
    label: process.env.ZONE1_LABEL ?? "Zone 1 (Cost Optimized)",
    description: "Cheaper, lightweight worker",
    baseUrl: process.env.ZONE1_URL ?? "http://localhost:4001",
    costCoefficient: numericEnv(process.env.ZONE1_COST_COEFFICIENT, 1),
    requestCost: numericEnv(
      process.env.ZONE1_REQUEST_COST ?? process.env.ZONE1_COST_PER_REQUEST,
      1,
    ),
    performanceBias: numericEnv(process.env.ZONE1_PERF_BIAS, 1.15),
    estimatedLatencyMs: numericEnv(process.env.ZONE1_EST_LATENCY_MS, 260),
    healthPath: process.env.ZONE1_HEALTH_PATH ?? "/health",
    analyticsPath: process.env.ZONE1_ANALYTICS_PATH ?? "/analytics",
    confirmPath: process.env.ZONE1_CONFIRM_PATH ?? "/confirm",
  },
  {
    id: process.env.ZONE2_ID ?? "zone-2",
    label: process.env.ZONE2_LABEL ?? "Zone 2 (Performance Optimized)",
    description: "Faster, higher performance worker",
    baseUrl: process.env.ZONE2_URL ?? "http://localhost:4002",
    costCoefficient: numericEnv(process.env.ZONE2_COST_COEFFICIENT, 2.2),
    requestCost: numericEnv(
      process.env.ZONE2_REQUEST_COST ?? process.env.ZONE2_COST_PER_REQUEST,
      5,
    ),
    performanceBias: numericEnv(process.env.ZONE2_PERF_BIAS, 0.85),
    estimatedLatencyMs: numericEnv(process.env.ZONE2_EST_LATENCY_MS, 140),
    healthPath: process.env.ZONE2_HEALTH_PATH ?? "/health",
    analyticsPath: process.env.ZONE2_ANALYTICS_PATH ?? "/analytics",
    confirmPath: process.env.ZONE2_CONFIRM_PATH ?? "/confirm",
  },
];

const orchestratorMetrics: OrchestratorMetrics = {
  totalRequests: 0,
  totalFailures: 0,
  totalProcessingTimeMs: 0,
  budgetSpent: 0,
};

const zoneState: Map<string, ZoneRuntime> = new Map(
  zoneConfigs.map((config) => [
    config.id,
    {
      config,
      status: "DOWN",
      totalRequests: 0,
      totalSuccess: 0,
      totalFailures: 0,
      lastHealthCheckAt: null,
      lastMessage: "Awaiting first health check",
      latencyEma: null,
      recentLatencies: [],
      cachedAnalytics: null,
    },
  ]),
);

const budgetState: BudgetState = {
  limit: orchestratorConfig.budgetLimit,
  spent: 0,
  windowMs: Math.max(orchestratorConfig.budgetWindowMs, 1),
  windowStartedAt: Date.now(),
  usageCounts: new Map<string, number>(),
};

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

const jsonResponse = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...corsHeaders,
    },
  });

const textResponse = (message: string, status = 200) =>
  new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain",
      "Cache-Control": "no-store",
      ...corsHeaders,
    },
  });

function numericEnv(value: string | undefined, fallback: number): number {
  if (value == null) {
    return fallback;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function fetchWithTimeout(
  input: string | URL,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(input, {
    ...init,
    signal: controller.signal,
  }).finally(() => clearTimeout(timeoutId));
}

function updateEma(previous: number | null, sample: number, alpha = 0.25) {
  if (!Number.isFinite(sample)) {
    return previous;
  }
  if (previous === null) {
    return sample;
  }
  return previous * (1 - alpha) + sample * alpha;
}

function recordLatency(zone: ZoneRuntime, latency: number) {
  zone.latencyEma = updateEma(zone.latencyEma, latency);
  zone.recentLatencies.push(latency);
  if (zone.recentLatencies.length > 10) {
    zone.recentLatencies.shift();
  }
}

function refreshBudgetWindow(now = Date.now()) {
  if (now - budgetState.windowStartedAt >= budgetState.windowMs) {
    budgetState.windowStartedAt = now;
    budgetState.spent = 0;
    budgetState.usageCounts.clear();
  }
}

function remainingBudget(): number {
  refreshBudgetWindow();
  return Math.max(budgetState.limit - budgetState.spent, 0);
}

function recordBudgetSpend(amount: number) {
  refreshBudgetWindow();
  if (!Number.isFinite(amount) || amount <= 0) {
    return;
  }
  budgetState.spent += amount;
  if (budgetState.spent > budgetState.limit) {
    budgetState.spent = budgetState.limit;
  }
  orchestratorMetrics.budgetSpent = budgetState.spent;
}

function budgetUsage(zoneId: string): number {
  refreshBudgetWindow();
  return budgetState.usageCounts.get(zoneId) ?? 0;
}

function incrementBudgetUsage(zoneId: string) {
  refreshBudgetWindow();
  const current = budgetUsage(zoneId);
  budgetState.usageCounts.set(zoneId, current + 1);
}

function budgetSnapshot() {
  refreshBudgetWindow();
  const remaining = remainingBudget();
  const windowExpiresAt = budgetState.windowStartedAt + budgetState.windowMs;
  const windowRemainingMs = Math.max(windowExpiresAt - Date.now(), 0);
  const usage = Object.fromEntries(budgetState.usageCounts) as Record<
    string,
    number
  >;
  return {
    limit: budgetState.limit,
    spent: Number(budgetState.spent.toFixed(2)),
    remaining: Number(remaining.toFixed(2)),
    remainingPercent:
      budgetState.limit === 0
        ? 0
        : Number(Math.max(remaining / budgetState.limit, 0).toFixed(4)),
    windowStartedAt: budgetState.windowStartedAt,
    windowExpiresAt,
    windowRemainingMs: Number(windowRemainingMs.toFixed(0)),
    usage,
  };
}

function zoneSuccessRate(zone: ZoneRuntime): number {
  if (zone.totalRequests === 0) {
    return 1;
  }
  return zone.totalSuccess / zone.totalRequests;
}

function computeScore(
  zone: ZoneRuntime,
  mode: "auto" | "cost" | "performance" | "budget",
): number {
  const latency =
    zone.latencyEma !== null
      ? zone.latencyEma
      : zone.config.estimatedLatencyMs;
  const successPenalty =
    zone.totalRequests >= 3 ? (1 - zoneSuccessRate(zone)) * 1_000 : 0;

  let costComponent = zone.config.costCoefficient;
  if (mode === "cost") {
    costComponent *= 0.65;
  } else if (mode === "budget") {
    costComponent = zone.config.requestCost * 2;
  }

  const performanceComponent =
    mode === "performance"
      ? zone.config.performanceBias * 0.7
      : zone.config.performanceBias;

  return (
    latency * performanceComponent +
    costComponent +
    successPenalty +
    (mode === "budget" ? zone.config.requestCost : 0)
  );
}

async function pollZoneHealth(zone: ZoneRuntime) {
  const healthUrl = new URL(
    zone.config.healthPath ?? "/health",
    zone.config.baseUrl,
  );

  try {
    const response = await fetchWithTimeout(
      healthUrl,
      {
        method: "GET",
      },
      orchestratorConfig.requestTimeoutMs,
    );

    zone.lastHealthCheckAt = Date.now();

    if (!response.ok) {
      zone.status = "DOWN";
      zone.lastMessage = `Health check returned ${response.status}`;
      return;
    }

    const payload = (await response.json()) as {
      status?: HealthStatus;
      analytics?: ZoneAnalytics;
    };

    if (payload.analytics) {
      zone.cachedAnalytics = payload.analytics;
      if (payload.analytics.lastProcessingTimeMs != null) {
        recordLatency(zone, payload.analytics.lastProcessingTimeMs);
      } else if (payload.analytics.averageProcessingTimeMs) {
        recordLatency(zone, payload.analytics.averageProcessingTimeMs);
      }
    }

    zone.status = payload.status ?? "UP";
    zone.lastMessage = "Health check successful";
    if (
      zone.cachedAnalytics &&
      zone.cachedAnalytics.successRate < 0.85 &&
      zone.status === "UP"
    ) {
      zone.status = "DEGRADED";
      zone.lastMessage = "Success rate below threshold";
    }
  } catch (error) {
    zone.status = "DOWN";
    zone.lastHealthCheckAt = Date.now();
    zone.lastMessage =
      error instanceof Error ? error.message : "Health check failed";
  }
}

function scheduleHealthChecks() {
  zoneState.forEach((zone) => {
    pollZoneHealth(zone).catch((error) => {
      console.error(`[orchestrator] health poll error`, error);
    });
    setInterval(() => {
      pollZoneHealth(zone).catch((error) => {
        console.error(
          `[orchestrator] health poll error for zone ${zone.config.id}`,
          error,
        );
      });
    }, orchestratorConfig.healthIntervalMs);
  });
}

function selectZone(
  mode: "auto" | "cost" | "performance" | "budget",
  overrideZoneId?: string,
): { zone: ZoneRuntime; reason: string } {
  refreshBudgetWindow();
  if (overrideZoneId) {
    const override = zoneState.get(overrideZoneId);
    if (!override) {
      throw new Error(`Unknown zone override: ${overrideZoneId}`);
    }
    if (override.status === "DOWN") {
      throw new Error(`Zone ${overrideZoneId} is currently unavailable`);
    }
    if (mode === "budget") {
      throw new Error("Budget mode does not allow manual zone overrides");
    }
    return { zone: override, reason: "override" };
  }

  const availableZones = [...zoneState.values()].filter(
    (zone) => zone.status !== "DOWN",
  );

  if (availableZones.length === 0) {
    throw new Error("No available zones to process the request");
  }

  if (mode === "budget") {
    const remaining = remainingBudget();
    if (remaining <= 0) {
      throw new Error("Budget exhausted");
    }

    const affordable = availableZones.filter(
      (zone) => zone.config.requestCost <= remaining,
    );

    if (affordable.length === 0) {
      throw new Error(
        `Budget remaining (${remaining.toFixed(
          2,
        )}) cannot cover the cheapest available zone`,
      );
    }

    affordable.sort((a, b) => {
      const usageDiff = budgetUsage(a.config.id) - budgetUsage(b.config.id);
      if (usageDiff !== 0) {
        return usageDiff;
      }
      const costDiff = a.config.requestCost - b.config.requestCost;
      if (costDiff !== 0) {
        return costDiff;
      }
      return computeScore(a, mode) - computeScore(b, mode);
    });

    return { zone: affordable[0], reason: mode };
  }

  availableZones.sort(
    (a, b) => computeScore(a, mode) - computeScore(b, mode),
  );

  const winningZone = availableZones[0];
  return { zone: winningZone, reason: mode };
}

async function forwardConfirmation(
  zone: ZoneRuntime,
  payload: ConfirmRequestPayload,
): Promise<Response> {
  const confirmUrl = new URL(
    zone.config.confirmPath ?? "/confirm",
    zone.config.baseUrl,
  );

  return fetchWithTimeout(
    confirmUrl,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    },
    orchestratorConfig.requestTimeoutMs,
  );
}

async function handleConfirm(req: Request): Promise<Response> {
  let body: ConfirmRequestPayload;
  try {
    body = (await req.json()) as ConfirmRequestPayload;
  } catch (error) {
    return jsonResponse({ error: "Invalid JSON payload" }, 400);
  }

  if (!body?.transactionId || !body?.payload) {
    return jsonResponse(
      {
        error: "Missing required fields: transactionId, payload",
      },
      400,
    );
  }

  refreshBudgetWindow();
  const mode = body.preferredMode ?? "auto";

  let zone: ZoneRuntime;
  let decisionReason: string;
  try {
    const decision = selectZone(mode, body.overrideZone);
    zone = decision.zone;
    decisionReason = decision.reason;
  } catch (error) {
    return jsonResponse(
      {
        error:
          error instanceof Error ? error.message : "Failed to select zone",
        budget: budgetSnapshot(),
      },
      503,
    );
  }

  const isBudgetMode = mode === "budget";
  if (isBudgetMode) {
    incrementBudgetUsage(zone.config.id);
  }

  const orchestratorStart = performance.now();
  orchestratorMetrics.totalRequests += 1;
  zone.totalRequests += 1;

  try {
    const response = await forwardConfirmation(zone, body);

    if (!response.ok) {
      zone.totalFailures += 1;
      orchestratorMetrics.totalFailures += 1;
      zone.status = "DEGRADED";
      zone.lastMessage = `Zone responded with status ${response.status}`;
      recordBudgetSpend(zone.config.requestCost);

      return jsonResponse(
        {
          error: `Zone ${zone.config.id} responded with ${response.status}`,
          zone: zone.config.id,
          budget: budgetSnapshot(),
        },
        response.status,
      );
    }

    const confirmation = (await response.json()) as Record<string, unknown>;
    const zoneLatency = Number(
      confirmation?.processingTimeMs ?? confirmation?.latencyMs ?? NaN,
    );

    if (Number.isFinite(zoneLatency)) {
      recordLatency(zone, zoneLatency);
    }

    zone.totalSuccess += 1;
    const orchestratorDuration = performance.now() - orchestratorStart;
    orchestratorMetrics.totalProcessingTimeMs += orchestratorDuration;
    recordBudgetSpend(zone.config.requestCost);
    const budget = budgetSnapshot();

    return jsonResponse({
      orchestrator: {
        zone: zone.config.id,
        label: zone.config.label,
        decision: decisionReason,
        durationMs: Number(orchestratorDuration.toFixed(2)),
        timestamp: new Date().toISOString(),
        budget,
      },
      confirmation,
    });
  } catch (error) {
    zone.totalFailures += 1;
    orchestratorMetrics.totalFailures += 1;
    zone.status = "DOWN";
    zone.lastMessage =
      error instanceof Error ? error.message : "Forwarding failed";

    return jsonResponse(
      {
        error:
          error instanceof Error ? error.message : "Failed to forward request",
        zone: zone.config.id,
        budget: budgetSnapshot(),
      },
      502,
    );
  }
}

function handleZones(): Response {
  const payload = [...zoneState.values()].map((zone) => ({
    id: zone.config.id,
    label: zone.config.label,
    description: zone.config.description,
    baseUrl: zone.config.baseUrl,
    status: zone.status,
    lastMessage: zone.lastMessage,
    lastHealthCheckAt: zone.lastHealthCheckAt,
    requestCost: zone.config.requestCost,
    estimatedLatencyMs: zone.config.estimatedLatencyMs,
    latencyEma: zone.latencyEma,
    totalRequests: zone.totalRequests,
    totalSuccess: zone.totalSuccess,
    totalFailures: zone.totalFailures,
    successRate: Number(zoneSuccessRate(zone).toFixed(3)),
    recentLatencies: zone.recentLatencies.slice(-5),
    analytics: zone.cachedAnalytics,
  }));

  return jsonResponse(payload);
}

function handleAnalytics(): Response {
  const payload = {
    orchestrator: {
      metrics: {
        totalRequests: orchestratorMetrics.totalRequests,
        totalFailures: orchestratorMetrics.totalFailures,
        averageTurnaroundMs:
          orchestratorMetrics.totalRequests === 0
            ? 0
            : Number(
                (
                  orchestratorMetrics.totalProcessingTimeMs /
                  orchestratorMetrics.totalRequests
                ).toFixed(2),
              ),
        failureRate:
          orchestratorMetrics.totalRequests === 0
            ? 0
            : Number(
                (
                  orchestratorMetrics.totalFailures /
                  orchestratorMetrics.totalRequests
                ).toFixed(3),
              ),
        budgetSpent: Number(orchestratorMetrics.budgetSpent.toFixed(2)),
      },
      budget: budgetSnapshot(),
    },
    zones: [...zoneState.values()].map((zone) => ({
      id: zone.config.id,
      label: zone.config.label,
      status: zone.status,
      requestCost: zone.config.requestCost,
      successRate: Number(zoneSuccessRate(zone).toFixed(3)),
      recentLatencyMs:
        zone.latencyEma ?? zone.config.estimatedLatencyMs ?? null,
      analytics: zone.cachedAnalytics,
    })),
  };

  return jsonResponse(payload);
}

function handleHealth(): Response {
  const anyUp = [...zoneState.values()].some((zone) => zone.status !== "DOWN");
  return jsonResponse({
    status: anyUp ? "UP" : "DOWN",
    zones: [...zoneState.values()].map((zone) => ({
      id: zone.config.id,
      status: zone.status,
      lastHealthCheckAt: zone.lastHealthCheckAt,
      lastMessage: zone.lastMessage,
    })),
    metrics: {
      totalRequests: orchestratorMetrics.totalRequests,
      totalFailures: orchestratorMetrics.totalFailures,
    },
    budget: budgetSnapshot(),
  });
}

const server = Bun.serve({
  port: orchestratorConfig.port,
  hostname: "0.0.0.0",
  fetch: async (req) => {
    const url = new URL(req.url);

    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (req.method === "GET" && url.pathname === "/health") {
      return handleHealth();
    }

    if (req.method === "GET" && url.pathname === "/zones") {
      return handleZones();
    }

    if (req.method === "GET" && url.pathname === "/analytics") {
      return handleAnalytics();
    }

    if (req.method === "POST" && url.pathname === "/confirm") {
      return handleConfirm(req);
    }

    if (req.method === "GET" && url.pathname === "/") {
      return jsonResponse({
        message: "Orchestrator ready",
        zones: [...zoneState.values()].map((zone) => ({
          id: zone.config.id,
          label: zone.config.label,
          status: zone.status,
        })),
        endpoints: ["/health", "/zones", "/confirm", "/analytics"],
      });
    }

    return textResponse("Not Found", 404);
  },
  error(error) {
    console.error("[orchestrator] Uncaught error", error);
    return jsonResponse({ error: "Internal Server Error" }, 500);
  },
});

console.log(
  `[orchestrator] listening on http://${server.hostname}:${server.port}`,
);

scheduleHealthChecks();
