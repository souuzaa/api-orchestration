import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";

type ZoneStatus = "UP" | "DEGRADED" | "DOWN";

interface BudgetSnapshot {
  limit: number;
  spent: number;
  remaining: number;
  remainingPercent: number;
  windowStartedAt: number;
  windowExpiresAt: number;
  windowRemainingMs: number;
  usage?: Record<string, number>;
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

interface ZoneView {
  id: string;
  label: string;
  description: string;
  baseUrl: string;
  status: ZoneStatus;
  lastMessage: string | null;
  lastHealthCheckAt: number | null;
  estimatedLatencyMs: number;
  latencyEma: number | null;
  totalRequests: number;
  totalSuccess: number;
  totalFailures: number;
  successRate: number;
  recentLatencies: number[];
  requestCost: number;
  analytics?: ZoneAnalytics | null;
}

interface OrchestratorAnalytics {
  orchestrator: {
    metrics: {
      totalRequests: number;
      totalFailures: number;
      averageTurnaroundMs: number;
      failureRate: number;
      budgetSpent: number;
    };
    budget: BudgetSnapshot;
  };
  zones: Array<{
    id: string;
    label: string;
    status: ZoneStatus;
    requestCost: number;
    successRate: number;
    recentLatencyMs: number | null;
    analytics?: ZoneAnalytics | null;
  }>;
}

interface ZoneConfirmation {
  zone?: string;
  transactionId?: string;
  nonce?: number;
  hash?: string;
  difficulty?: number;
  iterations?: number;
  processingTimeMs?: number;
  [key: string]: unknown;
}

interface ConfirmResponse {
  orchestrator: {
    zone: string;
    label: string;
    decision: string;
    durationMs: number;
    timestamp: string;
    budget?: BudgetSnapshot;
  };
  confirmation?: ZoneConfirmation;
  error?: string;
}

interface ConfirmationHistory {
  id: string;
  zone: string;
  transactionId: string;
  timestamp: string;
  message: string;
  durationMs: number | null;
  status: "success" | "error";
}

const defaultBaseUrl = import.meta.env.VITE_ORCHESTRATOR_URL ?? "http://localhost:4100";

function sanitizeBaseUrl(value: string): string {
  if (!value) {
    return defaultBaseUrl;
  }
  return value.trim().replace(/\/+$/, "");
}

function formatMs(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) {
    return "—";
  }
  return `${value.toFixed(2)} ms`;
}

function formatPercent(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) {
    return "—";
  }
  return `${(value * 100).toFixed(1)}%`;
}

function formatTime(value: number | null): string {
  if (!value) {
    return "Never";
  }
  const date = new Date(value);
  return date.toLocaleTimeString();
}

function formatCurrency(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) {
    return "—";
  }
  return `$${value.toFixed(2)}`;
}

function formatDurationMs(value: number | null | undefined): string {
  if (value == null || Number.isNaN(value)) {
    return "—";
  }
  const totalSeconds = Math.floor(value / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes > 0) {
    return `${minutes}m ${seconds.toString().padStart(2, "0")}s`;
  }
  return `${seconds}s`;
}

function formatUsage(usage?: Record<string, number>): string {
  if (!usage) {
    return "—";
  }
  const entries = Object.entries(usage);
  if (!entries.length) {
    return "—";
  }
  return entries
    .map(([zoneId, count]) => `${zoneId}: ${count}`)
    .join(" • ");
}

const statusClass: Record<ZoneStatus, string> = {
  UP: "status-pill status-up",
  DEGRADED: "status-pill status-degraded",
  DOWN: "status-pill status-down",
};

const statusLabel: Record<ZoneStatus, string> = {
  UP: "Up",
  DEGRADED: "Degraded",
  DOWN: "Down",
};

const confirmationTemplate = (): ConfirmResponse => ({
  orchestrator: {
    zone: "",
    label: "",
    decision: "auto",
    durationMs: 0,
    timestamp: new Date().toISOString(),
  },
});

const App = () => {
  const [baseUrl, setBaseUrl] = useState<string>(sanitizeBaseUrl(defaultBaseUrl));
  const [zones, setZones] = useState<ZoneView[]>([]);
  const [analytics, setAnalytics] = useState<OrchestratorAnalytics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [history, setHistory] = useState<ConfirmationHistory[]>([]);
  const [confirmation, setConfirmation] = useState<ConfirmResponse | null>(null);
  const [transactionId, setTransactionId] = useState("");
  const [payload, setPayload] = useState("");
  const [mode, setMode] = useState<"auto" | "cost" | "performance" | "budget">("auto");
  const [overrideZone, setOverrideZone] = useState<string>("");
  const [difficulty, setDifficulty] = useState<string>("");

  const endpoints = useMemo(
    () => ({
      zones: `${baseUrl}/zones`,
      analytics: `${baseUrl}/analytics`,
      confirm: `${baseUrl}/confirm`,
    }),
    [baseUrl],
  );

  const refreshData = useCallback(async () => {
    try {
      const [zonesResponse, analyticsResponse] = await Promise.all([
        fetch(endpoints.zones),
        fetch(endpoints.analytics),
      ]);

      if (!zonesResponse.ok) {
        throw new Error(`Failed to fetch zones (${zonesResponse.status})`);
      }
      if (!analyticsResponse.ok) {
        throw new Error(
          `Failed to fetch analytics (${analyticsResponse.status})`,
        );
      }

      const zonesPayload = (await zonesResponse.json()) as ZoneView[];
      const analyticsPayload =
        (await analyticsResponse.json()) as OrchestratorAnalytics;

      setZones(zonesPayload);
      setAnalytics(analyticsPayload);
      setError(null);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to refresh data",
      );
    }
  }, [endpoints.analytics, endpoints.zones]);

  useEffect(() => {
    refreshData().catch((err) => {
      console.error("Initial refresh failed", err);
    });
    const interval = setInterval(() => {
      refreshData().catch((err) => {
        console.error("Refresh failed", err);
      });
    }, 5_000);

    return () => {
      clearInterval(interval);
    };
  }, [refreshData]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLoading(true);
    setError(null);

    const payloadBody: Record<string, unknown> = {
      transactionId,
      payload,
      preferredMode: mode,
    };

    if (overrideZone) {
      payloadBody.overrideZone = overrideZone;
    }
    if (difficulty) {
      const parsedDifficulty = Number.parseInt(difficulty, 10);
      if (Number.isFinite(parsedDifficulty)) {
        payloadBody.difficulty = parsedDifficulty;
      }
    }

    try {
      const response = await fetch(endpoints.confirm, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payloadBody),
      });

      if (!response.ok) {
        const errorBody = (await response.json().catch(() => null)) as {
          error?: string;
          zone?: string;
        } | null;
        const message =
          errorBody?.error ??
          `Confirmation failed with status ${response.status}`;

        const failureEntry: ConfirmationHistory = {
          id: crypto.randomUUID(),
          zone: errorBody?.zone ?? "N/A",
          transactionId,
          timestamp: new Date().toISOString(),
          message,
          durationMs: null,
          status: "error",
        };

        setHistory((prev) => [failureEntry, ...prev].slice(0, 10));
        setConfirmation({
          ...confirmationTemplate(),
          error: message,
          confirmation: undefined,
        });
        setError(message);
        return;
      }

      const payloadResponse = (await response.json()) as ConfirmResponse;

      const confirmationEntry: ConfirmationHistory = {
        id: crypto.randomUUID(),
        zone: payloadResponse.orchestrator.zone,
        transactionId,
        timestamp: payloadResponse.orchestrator.timestamp,
        message: `nonce ${payloadResponse.confirmation?.nonce ?? "?"}, hash ${
          payloadResponse.confirmation?.hash ?? "?"
        }`,
        durationMs: payloadResponse.orchestrator.durationMs ?? null,
        status: "success",
      };

      setHistory((prev) => [confirmationEntry, ...prev].slice(0, 10));
      setConfirmation(payloadResponse);
      setTransactionId("");
      setPayload("");
      setDifficulty("");
      await refreshData();
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Failed to contact orchestrator";
      setError(message);
      const failureEntry: ConfirmationHistory = {
        id: crypto.randomUUID(),
        zone: "unknown",
        transactionId,
        timestamp: new Date().toISOString(),
        message,
        durationMs: null,
        status: "error",
      };
      setHistory((prev) => [failureEntry, ...prev].slice(0, 10));
    } finally {
      setLoading(false);
    }
  };

  const currentMetrics = analytics?.orchestrator.metrics;
  const currentBudget = analytics?.orchestrator.budget;

  const budgetUsageEntries = currentBudget
    ? Object.entries(currentBudget.usage ?? {})
    : [];

  return (
    <div className="page">
      <header className="hero">
        <div className="hero-gradient" />
        <div className="hero-inner">
          <div className="hero-copy">
            <span className="hero-pill">Live orchestration</span>
            <h1>Distributed Transaction Confirmation</h1>
            <p>
              Observe zone health, spend budget intelligently, and route proof-of-work
              confirmations across multiple zones in real time.
            </p>
          </div>
          <div className="hero-controls">
            <label className="hero-input">
              <span>Orchestrator URL</span>
              <input
                type="url"
                value={baseUrl}
                onChange={(event) => setBaseUrl(sanitizeBaseUrl(event.target.value))}
                placeholder="http://localhost:4100"
              />
            </label>
            <p className="muted">
              Metrics auto-refresh every 5 seconds.
            </p>
            {error ? <p className="error">{error}</p> : null}
          </div>
          <div className="hero-stats">
            <div className="stat-card">
              <span className="stat-label">Total Requests</span>
              <span className="stat-value">
                {currentMetrics ? currentMetrics.totalRequests : "—"}
              </span>
            </div>
            <div className="stat-card">
              <span className="stat-label">Failure Rate</span>
              <span className="stat-value">
                {currentMetrics
                  ? formatPercent(currentMetrics.failureRate)
                  : "—"}
              </span>
            </div>
            <div className="stat-card">
              <span className="stat-label">Budget Remaining</span>
              <span className="stat-value">
                {currentBudget ? formatCurrency(currentBudget.remaining) : "—"}
              </span>
            </div>
            <div className="stat-card">
              <span className="stat-label">Window Reset</span>
              <span className="stat-value">
                {currentBudget ? formatTime(currentBudget.windowExpiresAt) : "—"}
              </span>
            </div>
          </div>
          {currentBudget && budgetUsageEntries.length ? (
            <div className="hero-usage">
              {budgetUsageEntries.map(([zoneId, count]) => (
                <span key={zoneId} className="usage-chip">
                  <strong>{zoneId}</strong> {count} calls
                </span>
              ))}
            </div>
          ) : null}
        </div>
      </header>

      <main className="page-content">
        <section className="card form-card">
          <div className="card-header">
            <div>
              <h2>Submit Transaction</h2>
              <p>
                Drive confirmation traffic, experiment with zone preferences, and
                observe orchestrator decisions instantly.
              </p>
            </div>
          </div>
          <form onSubmit={handleSubmit}>
          <div className="form-row">
            <label>
              Transaction ID
              <input
                required
                value={transactionId}
                onChange={(event) => setTransactionId(event.target.value)}
                placeholder="txn-12345"
              />
            </label>
            <label>
              Payload
              <textarea
                required
                value={payload}
                onChange={(event) => setPayload(event.target.value)}
                placeholder="Any string payload"
                rows={3}
              />
            </label>
          </div>
          <div className="form-row form-horizontal">
            <label>
              Mode
          <select
            value={mode}
            onChange={(event) =>
              setMode(event.target.value as typeof mode)
            }
          >
            <option value="auto">Auto: balance cost & performance</option>
            <option value="cost">Cost: prefer cheaper zone</option>
            <option value="performance">Performance: prefer faster zone</option>
            <option value="budget">Budget: enforce spend limits</option>
          </select>
        </label>
            <label>
              Override Zone (optional)
              <select
                value={overrideZone}
                onChange={(event) => setOverrideZone(event.target.value)}
              >
                <option value="">Let orchestrator decide</option>
                {zones.map((zone) => (
                  <option key={zone.id} value={zone.id}>
                    {zone.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Difficulty (optional)
              <input
                type="number"
                min={1}
                max={6}
                value={difficulty}
                onChange={(event) => setDifficulty(event.target.value)}
                placeholder="Defaults to zone difficulty"
              />
            </label>
          </div>
          <div className="form-footer">
            <button className="primary" type="submit" disabled={loading}>
              {loading ? "Processing..." : "Confirm Transaction"}
            </button>
            <span className="helper">
              Tip: try switching between <code>auto</code>, <code>cost</code>,{" "}
              <code>performance</code>, and <code>budget</code> modes.
            </span>
          </div>
        </form>
        {confirmation ? (
          <div className="card confirmation-card">
            <div className="confirmation-summary">
              <div className="summary-line">
                <strong>Decision</strong>
                <span>{confirmation.orchestrator.decision}</span>
              </div>
              <div className="summary-line">
                <strong>Zone</strong>
                <span>{confirmation.orchestrator.label}</span>
              </div>
              <div className="summary-line">
                <strong>Duration</strong>
                <span>{formatMs(confirmation.orchestrator.durationMs)}</span>
              </div>
              {confirmation.orchestrator.budget ? (
                <>
                  <div className="summary-line">
                    <strong>Budget Remaining</strong>
                    <span>
                      {formatCurrency(
                        confirmation.orchestrator.budget.remaining,
                      )}
                    </span>
                  </div>
                  <div className="summary-line">
                    <strong>Window Remaining</strong>
                    <span>
                      {formatDurationMs(
                        confirmation.orchestrator.budget.windowRemainingMs,
                      )}
                    </span>
                  </div>
                </>
              ) : null}
            </div>
            {confirmation.error ? (
              <p className="error">{confirmation.error}</p>
            ) : (
              <pre className="confirmation-payload">
                {JSON.stringify(confirmation.confirmation, null, 2)}
              </pre>
            )}
          </div>
        ) : null}
        </section>

        <section className="card zones-card">
          <div className="card-header">
            <div>
              <h2>Zone Health</h2>
              <p>
                Monitor individual zone saturation, recent latencies, and proof-of-work
                throughput.
              </p>
            </div>
          </div>
          <div className="zones-grid">
            {zones.map((zone) => (
              <article key={zone.id} className="zone-card">
                <header className="zone-header">
                  <div>
                    <span className="zone-pill">{zone.id}</span>
                    <h3>{zone.label}</h3>
                  </div>
                  <span className={statusClass[zone.status]}>
                    {statusLabel[zone.status]}
                  </span>
                </header>
                <p className="muted">{zone.description}</p>
                <div className="metrics compact">
                  <div className="metric-box">
                    <span className="metric-label">Success Rate</span>
                    <span className="metric-value">
                      {formatPercent(zone.successRate)}
                    </span>
                  </div>
                  <div className="metric-box">
                    <span className="metric-label">Recent Latency</span>
                    <span className="metric-value">
                      {formatMs(zone.latencyEma ?? zone.estimatedLatencyMs)}
                    </span>
                  </div>
                  <div className="metric-box">
                    <span className="metric-label">Requests</span>
                    <span className="metric-value">{zone.totalRequests}</span>
                  </div>
                  <div className="metric-box">
                    <span className="metric-label">Window Calls</span>
                    <span className="metric-value">
                      {currentBudget?.usage?.[zone.id] ?? "—"}
                    </span>
                  </div>
                  <div className="metric-box">
                    <span className="metric-label">Request Cost</span>
                    <span className="metric-value">
                      {formatCurrency(zone.requestCost)}
                    </span>
                  </div>
                </div>
                <div className="zone-meta">
                  <p className="muted">
                    Last health check: {formatTime(zone.lastHealthCheckAt)}
                  </p>
                  <p>{zone.lastMessage}</p>
                </div>
                {zone.analytics ? (
                  <div className="metrics compact secondary">
                    <div className="metric-box">
                      <span className="metric-label">Confirmed</span>
                      <span className="metric-value">
                        {zone.analytics.totals.confirmed}
                      </span>
                    </div>
                    <div className="metric-box">
                      <span className="metric-label">Failures</span>
                      <span className="metric-value">
                        {zone.analytics.totals.failed}
                      </span>
                    </div>
                    <div className="metric-box">
                      <span className="metric-label">Avg Time</span>
                      <span className="metric-value">
                        {formatMs(zone.analytics.averageProcessingTimeMs)}
                      </span>
                    </div>
                  </div>
                ) : null}
              </article>
            ))}
          </div>
        </section>

        <section className="card metrics-card">
          <div className="card-header">
            <div>
              <h2>Orchestrator Metrics</h2>
              <p>High-level throughput, latency, and budget consumption.</p>
            </div>
          </div>
          {currentMetrics ? (
            <>
              <div className="stats-grid">
                <div className="stat-card">
                  <span className="stat-label">Total Requests</span>
                  <span className="stat-value">
                    {currentMetrics.totalRequests}
                  </span>
                </div>
                <div className="stat-card">
                  <span className="stat-label">Failure Rate</span>
                  <span className="stat-value">
                    {formatPercent(currentMetrics.failureRate)}
                  </span>
                </div>
                <div className="stat-card">
                  <span className="stat-label">Average Turnaround</span>
                  <span className="stat-value">
                    {formatMs(currentMetrics.averageTurnaroundMs)}
                  </span>
                </div>
                <div className="stat-card">
                  <span className="stat-label">Total Failures</span>
                  <span className="stat-value">
                    {currentMetrics.totalFailures}
                  </span>
                </div>
              </div>
              {currentBudget ? (
                <div className="stats-grid budget">
                  <div className="stat-card">
                    <span className="stat-label">Budget Limit</span>
                    <span className="stat-value">
                      {formatCurrency(currentBudget.limit)}
                    </span>
                  </div>
                  <div className="stat-card">
                    <span className="stat-label">Budget Spent</span>
                    <span className="stat-value">
                      {formatCurrency(currentBudget.spent)}
                    </span>
                  </div>
                  <div className="stat-card">
                    <span className="stat-label">Budget Remaining</span>
                    <span className="stat-value">
                      {formatCurrency(currentBudget.remaining)}
                    </span>
                  </div>
                  <div className="stat-card">
                    <span className="stat-label">Remaining %</span>
                    <span className="stat-value">
                      {formatPercent(currentBudget.remainingPercent)}
                    </span>
                  </div>
                  <div className="stat-card">
                    <span className="stat-label">Window Remaining</span>
                    <span className="stat-value">
                      {formatDurationMs(currentBudget.windowRemainingMs)}
                    </span>
                  </div>
                  <div className="stat-card">
                    <span className="stat-label">Next Reset</span>
                    <span className="stat-value">
                      {formatTime(currentBudget.windowExpiresAt)}
                    </span>
                  </div>
                </div>
              ) : null}
            </>
          ) : (
            <p className="muted">Waiting for orchestrator metrics…</p>
          )}
        </section>

        <section className="card history-card">
          <div className="card-header">
            <div>
              <h2>Recent Confirmations</h2>
              <p>Chronological log of orchestration decisions.</p>
            </div>
            <button
              className="secondary"
              onClick={() => setHistory([])}
              type="button"
            >
              Clear log
            </button>
          </div>
          {history.length === 0 ? (
            <p className="muted">No confirmations yet.</p>
          ) : (
            <div className="history-list">
              {history.map((entry) => (
                <article key={entry.id} className="history-item">
                  <div className="inline">
                    <strong>{entry.transactionId}</strong>
                    <span>{new Date(entry.timestamp).toLocaleString()}</span>
                    <span>
                      Zone: <strong>{entry.zone}</strong>
                    </span>
                    <span>Status: {entry.status}</span>
                    <span>Duration: {formatMs(entry.durationMs)}</span>
                  </div>
                  <div className={entry.status === "success" ? "success" : "error"}>
                    {entry.message}
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      </main>
    </div>
  );
};

export default App;
