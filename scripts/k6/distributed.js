import http from "k6/http";
import { check, sleep } from "k6";
import { Trend, Counter, Rate } from "k6/metrics";

const orchestratorUrl = __ENV.ORCHESTRATOR_URL ?? "http://localhost:4100";
const payloadSize = Number(__ENV.PAYLOAD_SIZE ?? 128);
const requestPause = Number(__ENV.REQUEST_PAUSE ?? 1);

export const options = {
  stages: [
    { duration: "15s", target: 10 }, // ramp up
    { duration: "45s", target: 10 }, // sustain
    { duration: "15s", target: 0 }, // ramp down
  ],
  thresholds: {
    confirm_success_rate: ["rate>0.95"],
    http_req_duration: ["p(95)<750"],
  },
};

const confirmDuration = new Trend("confirm_duration", true);
const confirmFailures = new Counter("confirm_failures");
const confirmSuccessRate = new Rate("confirm_success_rate");

const modes = ["auto", "cost", "performance"];

function randomAlphaNumeric(length) {
  let result = "";
  const characters =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const charactersLength = characters.length;
  for (let i = 0; i < length; i += 1) {
    result += characters.charAt(Math.floor(Math.random() * charactersLength));
  }
  return result;
}

export default function distributedWorkflow() {
  const healthRes = http.get(`${orchestratorUrl}/health`, {
    tags: { endpoint: "health" },
  });

  check(healthRes, {
    "health status ok": (res) => res.status === 200,
  });

  const transactionId = `txn-${__VU}-${Date.now()}`;
  const payload = {
    transactionId,
    payload: randomAlphaNumeric(payloadSize),
    preferredMode: modes[Math.floor(Math.random() * modes.length)],
  };

  const confirmRes = http.post(
    `${orchestratorUrl}/confirm`,
    JSON.stringify(payload),
    {
      headers: { "Content-Type": "application/json" },
      tags: { endpoint: "confirm" },
    },
  );

  confirmDuration.add(confirmRes.timings.duration);
  const confirmOk = check(confirmRes, {
    "confirm status ok": (res) => res.status === 200,
    "confirm has orchestrator": (res) =>
      !!res.json()?.orchestrator?.zone &&
      !!res.json()?.confirmation?.nonce,
  });

  confirmSuccessRate.add(confirmOk);
  if (!confirmOk) {
    confirmFailures.add(1);
  }

  const analyticsRes = http.get(`${orchestratorUrl}/analytics`, {
    tags: { endpoint: "analytics" },
  });

  check(analyticsRes, {
    "analytics status ok": (res) => res.status === 200,
  });

  sleep(requestPause);
}
