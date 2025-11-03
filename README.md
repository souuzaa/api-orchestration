# Distributed Transaction Confirmation System

This repository contains a complete reference implementation for a multi-zone transaction confirmation platform. An orchestrator service evaluates runtime performance and cost signals to route confirmation requests to one of two Bun-powered application services (representing multiple zones), while a React dashboard visualises health, routing decisions, and confirmation history.

## Project Layout

- `services/application` – Lightweight Bun.js service used in each zone (`/health`, `/confirm`, `/analytics`).
- `services/orchestrator` – Bun.js orchestrator that polls zone health, scores zones, and forwards confirmation requests.
- `client` – Vite + React dashboard for issuing transactions and monitoring live metrics.

## Prerequisites

- [Bun](https://bun.sh) ≥ 1.0 for backend services.
- Node.js ≥ 18 (or Bun) for the React client.
- (Optional) `make` or process manager if you want to run all services together.

## Installing Dependencies

Each workspace is self-contained:

```bash
# zone application service (shared by both zones)
cd services/application
bun install

# orchestrator
cd ../orchestrator
bun install

# client dashboard (works with bun, npm, or pnpm)
cd ../../client
bun install          # or: npm install / pnpm install / yarn install
```

## Running the System Locally

Start two instances of the application service, one per zone:

```bash
# Zone 1 – cost optimised
cd services/application
ZONE_NAME=zone-1 PORT=4001 DIFFICULTY=3 bun run src/index.ts

# Zone 2 – performance optimised (new terminal)
cd services/application
ZONE_NAME=zone-2 PORT=4002 DIFFICULTY=4 bun run src/index.ts
```

Launch the orchestrator (new terminal):

```bash
cd services/orchestrator
PORT=4100 ZONE1_URL=http://localhost:4001 ZONE2_URL=http://localhost:4002 bun run src/index.ts
```

Finally, start the client dashboard:

```bash
cd client
bun run dev         # or: npm run dev
```

Open `http://localhost:5173` (or the port printed by Vite) to submit confirmations and monitor metrics.

## Service Endpoints

### Application Service (per zone)

- `GET /health` – Service status, configuration, and aggregated analytics.
- `POST /confirm` – Performs hash-based proof-of-work validation. Request body:

  ```json
  {
    "transactionId": "txn-123",
    "payload": "payload string",
    "difficulty": 4
  }
  ```

  Returns confirmation metadata, nonce, hash, and timing.

- `GET /analytics` – Metrics snapshot (totals, success rate, latency history).

### Orchestrator

- `POST /confirm` – Accepts the same body as the zone service plus optional hints:
  - `preferredMode`: `"auto" | "cost" | "performance" | "budget"`
  - `overrideZone`: `"zone-1"` or `"zone-2"` (routes directly if available)
  - `difficulty`: overrides the zone default

  Responds with the orchestrator decision metadata and the downstream confirmation payload. Budget mode enforces spend within a rolling window (defaults to 3 minutes), automatically resets the allowance, and balances requests across the available zones while staying within the remaining budget.

- `GET /zones` – Health-checked zone registry with telemetry and recent latencies.
- `GET /analytics` – Aggregated orchestrator metrics (throughput, failure rate).
- `GET /health` – High-level readiness view.

## Customisation

Environment variables let you adapt runtime behaviour without code changes (see `.env.example` for a ready-to-copy template):

| Variable | Service | Description |
| --- | --- | --- |
| `PORT` | Both | Listening port. |
| `ZONE_NAME` | Application | Zone identifier reported to the orchestrator. |
| `DIFFICULTY` | Application | Base proof-of-work difficulty (1–6). |
| `MAX_NONCE` | Application | Upper bound for nonce search. |
| `ZONE{N}_URL` | Orchestrator | Base URL of zone `N`. Defaults to local ports. |
| `ZONE{N}_COST_COEFFICIENT` | Orchestrator | Relative cost weight for decision scoring. |
| `ZONE{N}_REQUEST_COST` | Orchestrator | Dollar cost per confirmation request in zone `N`. |
| `ZONE{N}_PERF_BIAS` | Orchestrator | Performance bias (lower = faster). |
| `REQUEST_TIMEOUT_MS` | Orchestrator | HTTP timeout for downstream calls. |
| `HEALTH_INTERVAL_MS` | Orchestrator | Health polling cadence. |
| `BUDGET_LIMIT` | Orchestrator | Total spend allowed for `budget` mode (defaults to `1000`). |
| `BUDGET_WINDOW_MS` | Orchestrator | Duration of each budget window in ms (defaults to `180000`, i.e. 3 minutes). |

## Verifying Behaviour

1. With all services running, use the dashboard to submit several transactions in different modes (auto, cost, performance).
2. Observe zone selection flips when you disable a zone (Ctrl+C in its terminal) or artificially raise its difficulty.
3. Inspect REST endpoints manually:

   ```bash
   curl http://localhost:4100/zones | jq
   curl -X POST http://localhost:4100/confirm \
     -H "content-type: application/json" \
     -d '{"transactionId":"txn-1","payload":"hello world"}' | jq
   ```

4. Ensure the dashboard reflects live metrics and confirmation history.

### Load Testing with k6

A basic workload simulation is provided under `scripts/k6/distributed.js`. With [k6](https://k6.io) installed:

```bash
ORCHESTRATOR_URL=http://localhost:4100 k6 run scripts/k6/distributed.js
```

Optional environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PAYLOAD_SIZE` | `128` | Random payload length (characters). |
| `REQUEST_PAUSE` | `1` | Sleep (seconds) between iterations. |

The script exercises `/health`, `/confirm`, and `/analytics`, capturing confirmation latency trends and success rates.

## Next Steps

- Add persistence for analytics (Redis, DynamoDB, etc.).
- Replace in-memory scoring with telemetry from CloudWatch or Prometheus.
- Containerise each service for deployment across multiple zones and load balancer.

This implementation is intended as a developer-friendly baseline for experimenting with distributed transaction confirmation strategies. Feel free to iterate on the proof-of-work logic, add authentication, or integrate with real metrics providers.
