import { HttpError, reviewBalanceFailure, reviewBalanceRetrySeconds } from "../src/lib/http";
import type { ProviderEnv } from "../src/lib/reviewer";

/** During a known balance outage, share one read-only check across the grading jobs. */
export function reviewProviderFetch(env: ProviderEnv, now = Date.now, requestFetch: typeof fetch = fetch): typeof fetch {
  const base = (env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(/\/$/, "");
  const completionUrl = `${base}/chat/completions`;
  const official = base === "https://api.deepseek.com" || base === "https://api.deepseek.com/v1";
  let nextCheck = 0;
  let probe: Promise<void> | undefined;

  async function checkBalance() {
    nextCheck = 0;
    try {
      const response = await requestFetch("https://api.deepseek.com/user/balance", {
        headers: { Authorization: `Bearer ${env.DEEPSEEK_API_KEY}` },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (response.ok && (await response.json()).is_available === false) {
        nextCheck = now() + reviewBalanceRetrySeconds * 1000;
      }
    } catch { /* If the probe is unavailable, let the actual completion confirm availability. */ }
  }

  return async (input, init) => {
    if ((input instanceof Request ? input.url : String(input)) !== completionUrl) return requestFetch(input, init);
    if (probe) await probe;
    else if (nextCheck && now() >= nextCheck) {
      if (official) await (probe = checkBalance().finally(() => { probe = undefined; }));
      else nextCheck = 0;
    }
    init?.signal?.throwIfAborted();
    const seconds = Math.ceil((nextCheck - now()) / 1000);
    if (seconds > 0) throw new HttpError(503, reviewBalanceFailure, "PROVIDER_BALANCE", seconds);

    const response = await requestFetch(input, init);
    if (response.status === 402) {
      if (!nextCheck) console.warn(JSON.stringify({ event: "cet_review_provider_balance", status: 402 }));
      nextCheck = now() + reviewBalanceRetrySeconds * 1000;
    }
    return response;
  };
}
