import { createHash } from "crypto";

type HealthStatus = "UP" | "DOWN";

interface ConfirmRequest {
  transactionId: string;
  payload: string;
  difficulty?: number;
}

interface ConfirmResponse {
  zone: string;
  transactionId: string;
  nonce: number;
  hash: string;
  difficulty: number;
  iterations: number;
  processingTimeMs: number;
}

interface AnalyticsSnapshot {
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

interface ServiceConfig {
  port: number;
  zone: string;
  difficulty: number;
  maxNonce: number;
}

const config: ServiceConfig = {
  port: Number(process.env.PORT ?? 4001),
  zone: process.env.ZONE_NAME ?? "zone-1",
  difficulty: Number(process.env.DIFFICULTY ?? 3),
  maxNonce: Number(process.env.MAX_NONCE ?? 10_000_000),
};

const startTime = Date.now();

const metrics = {
  totalConfirmed: 0,
  totalFailed: 0,
  totalProcessingTimeMs: 0,
  lastProcessingTimeMs: null as number | null,
  recentLatenciesMs: [] as number[],
  recentCapacity: 10,
};

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

const jsonResponse = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...corsHeaders,
    },
  });

const textResponse = (text: string, status = 200) =>
  new Response(text, {
    status,
    headers: {
      "Content-Type": "text/plain",
      "Cache-Control": "no-store",
      ...corsHeaders,
    },
  });

function sanitizeDifficulty(value: unknown): number {
  const numeric =
    typeof value === "string" ? Number.parseInt(value, 10) : Number(value);
  if (Number.isNaN(numeric) || !Number.isFinite(numeric)) {
    return config.difficulty;
  }
  return Math.max(1, Math.min(6, Math.floor(numeric)));
}

function updateLatencies(latency: number) {
  metrics.lastProcessingTimeMs = latency;
  metrics.recentLatenciesMs.push(latency);
  if (metrics.recentLatenciesMs.length > metrics.recentCapacity) {
    metrics.recentLatenciesMs.shift();
  }
}

function average(values: number[]): number {
  if (!values.length) {
    return 0;
  }
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function successRate(): number {
  const total = metrics.totalConfirmed + metrics.totalFailed;
  if (total === 0) {
    return 1;
  }
  return metrics.totalConfirmed / total;
}

function analyticsSnapshot(): AnalyticsSnapshot {
  const avgProcessing =
    metrics.totalConfirmed === 0
      ? 0
      : metrics.totalProcessingTimeMs / metrics.totalConfirmed;

  return {
    zone: config.zone,
    totals: {
      confirmed: metrics.totalConfirmed,
      failed: metrics.totalFailed,
    },
    successRate: successRate(),
    averageProcessingTimeMs: Number(avgProcessing.toFixed(2)),
    lastProcessingTimeMs: metrics.lastProcessingTimeMs,
    recentLatenciesMs: [...metrics.recentLatenciesMs],
  };
}

function serviceHealth(): HealthStatus {
  return "UP";
}

function hashPayload(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function proofOfWork(
  payload: string,
  difficulty: number,
  maxNonce: number,
): { nonce: number; hash: string; iterations: number } {
  const targetPrefix = "0".repeat(difficulty);
  let iterations = 0;
  for (let nonce = 0; nonce <= maxNonce; nonce += 1) {
    iterations += 1;
    const hash = hashPayload(payload + nonce);
    if (hash.startsWith(targetPrefix)) {
      return { nonce, hash, iterations };
    }
  }
  throw new Error(
    `Unable to satisfy proof-of-work within ${maxNonce.toLocaleString()} iterations`,
  );
}

async function handleConfirm(req: Request): Promise<Response> {
  let body: ConfirmRequest;
  try {
    body = (await req.json()) as ConfirmRequest;
  } catch (error) {
    return jsonResponse({ error: "Invalid JSON payload" }, 400);
  }

  if (!body?.transactionId || !body?.payload) {
    return jsonResponse(
      { error: "Missing required fields: transactionId, payload" },
      400,
    );
  }

  const effectiveDifficulty = sanitizeDifficulty(
    body.difficulty ?? config.difficulty,
  );

  const powInput = `${body.transactionId}:${body.payload}:${config.zone}`;
  const startedAt = performance.now();

  try {
    const result = proofOfWork(
      powInput,
      effectiveDifficulty,
      config.maxNonce,
    );
    const processingTimeMs = performance.now() - startedAt;

    metrics.totalConfirmed += 1;
    metrics.totalProcessingTimeMs += processingTimeMs;
    updateLatencies(processingTimeMs);

    const response: ConfirmResponse = {
      zone: config.zone,
      transactionId: body.transactionId,
      nonce: result.nonce,
      hash: result.hash,
      difficulty: effectiveDifficulty,
      iterations: result.iterations,
      processingTimeMs: Number(processingTimeMs.toFixed(2)),
    };

    return jsonResponse(response);
  } catch (error) {
    metrics.totalFailed += 1;
    const processingTimeMs = performance.now() - startedAt;
    updateLatencies(processingTimeMs);

    return jsonResponse(
      {
        error:
          error instanceof Error
            ? error.message
            : "Failed to complete proof-of-work",
        zone: config.zone,
      },
      500,
    );
  }
}

function handleHealth(): Response {
  const uptimeMs = Date.now() - startTime;
  return jsonResponse({
    status: serviceHealth(),
    zone: config.zone,
    uptimeMs,
    config: {
      difficulty: config.difficulty,
      maxNonce: config.maxNonce,
    },
    analytics: analyticsSnapshot(),
  });
}

function handleAnalytics(): Response {
  return jsonResponse(analyticsSnapshot());
}

const server = Bun.serve({
  port: config.port,
  hostname: "0.0.0.0",
  fetch: async (req) => {
    const url = new URL(req.url);

    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (req.method === "GET" && url.pathname === "/health") {
      return handleHealth();
    }

    if (req.method === "GET" && url.pathname === "/analytics") {
      return handleAnalytics();
    }

    if (req.method === "POST" && url.pathname === "/confirm") {
      return handleConfirm(req);
    }

    if (req.method === "GET" && url.pathname === "/") {
      return jsonResponse({
        message: "Application service ready",
        zone: config.zone,
        endpoints: ["/health", "/confirm", "/analytics"],
      });
    }

    return textResponse("Not Found", 404);
  },
  error(error) {
    console.error(`[${config.zone}] Unhandled error`, error);
    return jsonResponse(
      {
        error: "Internal Server Error",
        zone: config.zone,
      },
      500,
    );
  },
});

console.log(
  `[application][${config.zone}] listening on http://${server.hostname}:${server.port}`,
);
