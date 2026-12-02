import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqliteDatabase } from "../server/database";
import { createReviewJobs } from "../server/review-jobs";
import { abortableFetch, fencedDatabase } from "../worker/ai-capacity";
import { beginReview, expireReviews, finishReview, getReview, listReviews } from "../worker/repository";
import { createSession } from "../worker/auth";
import worker from "../worker/index";
import { questions, resolveQuestion } from "../src/lib/content";
import { assessEssay } from "../src/lib/reviewer";
import { HttpError, reviewBalanceFailure, reviewBalanceRetrySeconds, scoringReviewFailure } from "../src/lib/http";
import { reviewProgress } from "../src/lib/review-progress";
import type { AiJobs, ReviewQueueInfo } from "../src/lib/ai-jobs";
import type { Env } from "../worker/types";
import type { EssayInput, Feedback } from "../src/lib/types";

const origin = "https://queue.example.test";
const key = () => crypto.randomUUID();
const essay = "Students can improve their writing by practising every day and carefully reviewing their previous work. Teachers should explain the reasons for each correction and encourage students to develop their own ideas with clear examples and accurate language.";
const input = (): EssayInput => ({ questionId: questions().find(q => ["writing", "Task 2"].includes(q.task))!.id, essay, title: "Synthetic queue review", targetBand: 7, targetScore: 11 } as EssayInput);
const queued: ReviewQueueInfo = { state: "queued", position: 1, attempt: 0 };
function fakeJobs(patch: Partial<AiJobs> = {}): AiJobs {
  return {
    policy: { concurrency: 3, maxPending: 30, maxWaitMs: 900000, runTimeoutMs: 240000 },
    enqueueReview: async () => queued,
    reviewInfo: () => queued,
    isManaged: () => true,
    runInteractive: async (_owner, action, signal) => action(signal ?? new AbortController().signal, () => true),
    ...patch,
  };
}
async function fixture(t: { after(fn: () => void | Promise<void>): void }) {
  const local = sqliteDatabase(":memory:");
  const env: Env = { DB: local.db, ASSETS: { fetch: async () => new Response("asset") }, FREE_ACCESS_ENABLED: "true", MEMBERSHIP_ENABLED: "false", DEEPSEEK_API_KEY: "synthetic-not-a-real-key" };
  t.after(() => local.sql.close());
  for (const id of ["learner", "other"]) local.sql.prepare("INSERT INTO users(id,email,name,password,created_at) VALUES(?,?,?,?,?)").run(id, id + "@example.test", id, "!synthetic", new Date().toISOString());
  const cookies = new Map<string, string>();
  for (const owner of ["learner", "other"]) cookies.set(owner, (await createSession(new Request(origin), env, owner)).split(";")[0]);
  const request = (path: string, body?: unknown, owner = "learner") => worker.fetch(new Request(origin + path, { method: body ? "POST" : "GET", headers: { Cookie: cookies.get(owner)!, Origin: origin, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }), env);
  return { ...local, env, request };
}
const providerFeedback = {
  assessmentScope: "full", overallBand: 6.5, holisticScore: 11, summary: "Synthetic queue completion", corrections: [], priorities: [], methodChecks: [], paragraphs: [], advancedSuggestions: [], notebookHighlights: [], exercises: [],
  criteria: { taskResponse: { score: 6.5 }, coherence: { score: 6.5 }, lexical: { score: 6.5 }, grammar: { score: 6.5 } },
} as unknown as Feedback;
async function until(action: () => boolean | Promise<boolean>) {
  const end = Date.now() + 3000;
  while (!await action()) { if (Date.now() > end) throw new Error("Synthetic queue did not settle"); await new Promise(resolve => setTimeout(resolve, 10)); }
}

test("review admission returns 202 immediately and repeat request keys address one durable review", async t => {
  const f = await fixture(t);
  const admitted = new Set<string>();
  f.env.AI_JOBS = fakeJobs({ enqueueReview: async (owner, id) => { assert.equal(owner, "learner"); admitted.add(id); return queued; } });
  const body = { input: input(), requestKey: key() };
  const first = await f.request("/api/reviews", body);
  assert.equal(first.status, 202);
  assert.equal(first.headers.get("Cache-Control"), "no-store");
  const saved = (await first.json()).review;
  assert.equal(saved.status, "processing"); assert.deepEqual(saved.queue, queued);
  assert.ok(Number.isInteger(saved.provisionalScore) && saved.provisionalScore >= 0 && saved.provisionalScore <= 15);
  const retry = await f.request("/api/reviews", body);
  assert.equal(retry.status, 202);
  const repeated = (await retry.json()).review;
  assert.equal(repeated.id, saved.id);
  assert.equal(repeated.provisionalScore, saved.provisionalScore);
  assert.equal(admitted.size, 1);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM reviews").get()!.n, 1);
  const publicConfig = await (await f.request("/api/config")).json();
  assert.deepEqual(publicConfig.aiQueue, { enabled: true, concurrency: 3, maxPending: 30 });
});

test("queue overload returns a saved provisional report and Retry-After, and releases the account for retry", async t => {
  const f = await fixture(t);
  f.env.AI_JOBS = fakeJobs({ enqueueReview: async () => { throw new HttpError(429, "批改任务较多，作答已保留。", "AI_QUEUE_FULL", 5); }, reviewInfo: () => undefined });
  const response = await f.request("/api/reviews", { input: input(), requestKey: key() });
  assert.equal(response.status, 200); assert.equal(response.headers.get("Retry-After"), "5");
  const review = (await response.json()).review;
  assert.equal(review.status, "failed");
  assert.equal(review.feedback, null);
  assert.ok(Number.isInteger(review.provisionalScore));
  const detail = (await (await f.request(`/api/reviews?id=${review.id}`)).json()).review;
  assert.equal(detail.provisionalScore, review.provisionalScore);
  const stored = f.sql.prepare("SELECT status,input FROM reviews").get()!;
  assert.equal(stored.status, "failed"); assert.equal(JSON.parse(String(stored.input)).essay, essay);
  f.env.AI_JOBS = fakeJobs();
  assert.equal((await f.request("/api/reviews", { input: input(), requestKey: key() })).status, 202);
});

test("managed waiting reviews survive legacy expiration and stay private to their owner", async t => {
  const f = await fixture(t);
  const started = await beginReview(f.env, "learner", input(), key(), "synthetic");
  f.sql.prepare("UPDATE reviews SET created_at=? WHERE id=?").run(new Date(Date.now() - 12 * 60000).toISOString(), started.review.id);
  f.env.AI_JOBS = fakeJobs();
  await expireReviews(f.env, "learner");
  assert.equal((await listReviews(f.env, "learner"))[0].status, "processing");
  assert.deepEqual((await getReview(f.env, "learner", started.review.id)).queue, queued);
  const denied = await f.request("/api/reviews?id=" + started.review.id, undefined, "other");
  assert.equal(denied.status, 404);
  f.env.AI_JOBS = fakeJobs({ isManaged: () => false, reviewInfo: () => undefined });
  await expireReviews(f.env, "learner");
  assert.equal((await getReview(f.env, "learner", started.review.id)).status, "failed");
});

test("AI teacher uses the same capacity gate and returns bounded overload feedback", async t => {
  const f = await fixture(t); let gates = 0;
  f.env.AI_JOBS = fakeJobs({ runInteractive: async owner => { assert.equal(owner, "learner"); gates++; throw new HttpError(429, "当前任务较多，请稍后再试。", "AI_QUEUE_FULL", 5); } });
  const result = await f.request("/api/teacher", { messages: [{ role: "user", content: "How can I improve my introduction?" }] });
  assert.equal(result.status, 429); assert.equal(result.headers.get("Retry-After"), "5"); assert.equal(gates, 1);
});

test("a revoked worker cannot issue another provider call or overwrite a stored draft", async t => {
  const f = await fixture(t); let owned = true; let requests = 0;
  const signal = new AbortController();
  const requestFetch = abortableFetch(signal.signal, () => owned, (async (_input, init) => { requests++; assert.ok(init?.signal); return new Response("synthetic"); }) as typeof fetch);
  await requestFetch("https://provider.example.test");
  const protectedDB = fencedDatabase(f.db, () => owned);
  const statement = protectedDB.prepare("UPDATE users SET name='overwritten' WHERE id='learner'");
  owned = false;
  assert.throws(() => requestFetch("https://provider.example.test"), error => error instanceof HttpError && error.code === "AI_JOB_CANCELLED");
  assert.throws(() => statement.run(), error => error instanceof HttpError && error.code === "AI_JOB_CANCELLED");
  assert.equal(requests, 1); assert.equal(f.sql.prepare("SELECT name FROM users WHERE id='learner'").get()!.name, "learner");
});

test("real scheduler persists a review across restart and commits one completed result", async t => {
  const f = await fixture(t); const directory = mkdtempSync(join(tmpdir(), "writing-queue-integration-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "jobs.sqlite"); let calls = 0;
  const options = { path, site: "fixture", scheduler: { maxConcurrent: 1, maxQueued: 4, maxQueueMs: 60000, maxRunMs: 1000, pollMs: 10, leaseMs: 300, recoverMs: 20, retryBaseMs: 10 }, assess: async () => { calls++; return providerFeedback; } };
  const first = createReviewJobs(f.env, options);
  const result = await f.request("/api/reviews", { input: input(), requestKey: key() });
  assert.equal(result.status, 202); const id = (await result.json()).review.id;
  await first.stop();
  const second = createReviewJobs(f.env, options); second.start();
  try {
    await until(async () => (await getReview(f.env, "learner", id)).status === "completed");
    assert.equal(calls, 1);
    const completed = await getReview(f.env, "learner", id);
    assert.equal(completed.queue, undefined);
    assert.equal(completed.provisionalScore, undefined);
    assert.equal(completed.feedback?.holisticScore, 11);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM leaderboard_receipts WHERE review_id=?").get(id)!.n, 1);
  } finally { await second.stop(); }
});

test("runtime repairs the cross-database admission gap and bounds transient retries", async t => {
  const f = await fixture(t); const directory = mkdtempSync(join(tmpdir(), "writing-queue-recovery-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const started = await beginReview(f.env, "learner", input(), key(), "synthetic");
  f.sql.prepare("UPDATE reviews SET created_at=? WHERE id=?").run(new Date(Date.now() - 10000).toISOString(), started.review.id);
  let calls = 0;
  const runtime = createReviewJobs(f.env, { path: join(directory, "jobs.sqlite"), site: "fixture", scheduler: { maxConcurrent: 1, maxQueued: 4, maxQueueMs: 60000, maxRunMs: 1000, pollMs: 10, leaseMs: 300, recoverMs: 20, retryBaseMs: 10 }, assess: async () => { calls++; if (calls === 1) throw new HttpError(503, "Synthetic upstream busy", "PROVIDER_BUSY"); return providerFeedback; } });
  runtime.start();
  try {
    await until(async () => (await getReview(f.env, "learner", started.review.id)).status === "completed");
    assert.equal(calls, 2);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM leaderboard_receipts WHERE review_id=?").get(started.review.id)!.n, 1);
  } finally { await runtime.stop(); }
});

test("a malformed original audit resumes after restart, without resubmission or duplicate receipts", async t => {
  const f = await fixture(t); const directory = mkdtempSync(join(tmpdir(), "writing-queue-permanent-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let clock = Date.now();
  const attempts: number[] = [];
  const options = {
    path: join(directory, "jobs.sqlite"), site: "cet",
    scheduler: { maxConcurrent: 1, maxQueued: 4, maxQueueMs: 60000, maxRunMs: 1000, pollMs: 10, leaseMs: 300, recoverMs: 20, retryBaseMs: 10, now: () => clock },
    assess: async (...args: Parameters<NonNullable<Parameters<typeof createReviewJobs>[1]["assess"]>>) => {
      const attempt = args[3] ?? 0;
      attempts.push(attempt);
      if (!attempt) throw new HttpError(502, "Synthetic invalid result", "INVALID_FEEDBACK");
      if (attempt === 1) throw new HttpError(502, "Synthetic disputed evidence", "SCORING_INCONSISTENT");
      return providerFeedback;
    },
  };
  const runtime = createReviewJobs(f.env, options);
  runtime.start();
  const initial = { input: input(), requestKey: key() };
  let reviewId = "";
  try {
    const response = await f.request("/api/reviews", initial); assert.equal(response.status, 202);
    reviewId = (await response.json()).review.id;
    await until(async () => (await getReview(f.env, "learner", reviewId)).recovery?.attempt === 1);
    const pending = await getReview(f.env, "learner", reviewId);
    assert.equal(pending.status, "processing");
    assert.equal(pending.feedback, null);
    assert.equal(pending.error, null);
    assert.equal(pending.input.essay, essay);
    assert.equal((await f.request(`/api/reviews?id=${reviewId}`, undefined, "other")).status, 404);
    const repeat = await f.request("/api/reviews", { ...initial, requestKey: key() });
    const repeated = (await repeat.json()).review;
    assert.equal(repeated.id, reviewId);
    assert.equal(repeated.recovery.attempt, 1);
  } finally { await runtime.stop(); }
  clock += 3030;
  const afterRestart = createReviewJobs(f.env, options);
  afterRestart.start();
  try {
    await until(async () => (await getReview(f.env, "learner", reviewId)).recovery?.attempt === 2);
    assert.equal((await getReview(f.env, "learner", reviewId)).feedback, null);
    clock += 3030;
    await until(async () => (await getReview(f.env, "learner", reviewId)).status === "completed");
    const completed = await getReview(f.env, "learner", reviewId);
    assert.deepEqual(attempts, [0, 1, 2]);
    assert.equal(completed.recovery, undefined);
    assert.equal(completed.error, null);
    assert.equal(completed.feedback?.holisticScore, 11);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM reviews").get()!.n, 1);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM review_recoveries").get()!.n, 0);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM leaderboard_receipts WHERE review_id=?").get(reviewId)!.n, 1);
  } finally { await afterRestart.stop(); }
});

test("three failed original audits end automatic recovery and allow a fresh submission", async t => {
  const f = await fixture(t);
  let clock = Date.now();
  let canComplete = false;
  const attempts: number[] = [];
  const runtime = createReviewJobs(f.env, {
    path: ":memory:", site: "cet", scheduler: { now: () => clock },
    assess: async (_review, _owner, _fetch, attempt = 0) => {
      attempts.push(attempt);
      if (canComplete) return providerFeedback;
      throw new HttpError(502, "Synthetic disputed evidence", "SCORING_INCONSISTENT");
    },
  });
  try {
    const submitted = { input: input(), requestKey: key() };
    const response = await f.request("/api/reviews", submitted);
    assert.equal(response.status, 202);
    const { review: admitted } = await response.json();
    const reviewId = admitted.id;
    assert.ok(Number.isInteger(admitted.provisionalScore));
    await runtime.tick();
    for (let attempt = 1; attempt <= 3; attempt++) {
      await until(async () => (await getReview(f.env, "learner", reviewId)).recovery?.attempt === attempt);
      clock = Number(f.sql.prepare("SELECT next_at FROM review_recoveries WHERE review_id=?").get(reviewId)!.next_at) + 5000;
      await runtime.tick();
    }
    await until(async () => (await getReview(f.env, "learner", reviewId)).status === "failed");
    const failed = (await (await f.request(`/api/reviews?id=${reviewId}`)).json()).review;
    assert.equal(failed.recovery, undefined);
    assert.equal(failed.feedback, null);
    assert.equal(failed.provisionalScore, admitted.provisionalScore);
    assert.equal(failed.input.essay, essay);
    assert.match(failed.error, /已保留/);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM review_recoveries").get()!.n, 0);
    assert.deepEqual(attempts, [0, 1, 2, 3]);

    const duplicate = await f.request("/api/reviews", submitted);
    assert.equal((await duplicate.json()).review.id, reviewId);
    canComplete = true;
    const retry = await f.request("/api/reviews", { ...submitted, requestKey: key() });
    assert.equal(retry.status, 202);
    const retryId = (await retry.json()).review.id;
    assert.notEqual(retryId, reviewId);
    await runtime.tick();
    await until(async () => (await getReview(f.env, "learner", retryId)).status === "completed");
    assert.deepEqual(f.sql.prepare("SELECT review_id FROM leaderboard_receipts").all().map(row => row.review_id), [retryId]);
  } finally { await runtime.stop(); }
});

test("scheduler clears old and over-limit original recoveries even before their next retry", async t => {
  const f = await fixture(t);
  const clock = Date.now();
  const nextAt = clock + 3600_000;
  async function saveRecovery(age: number, attempt: number, message: string) {
    const { review } = await beginReview(f.env, "learner", input(), key(), "synthetic");
    await finishReview(f.env, "learner", review.id, null, message, { recoverAt: nextAt });
    f.sql.prepare("UPDATE reviews SET created_at=? WHERE id=?").run(new Date(clock - age).toISOString(), review.id);
    f.sql.prepare("UPDATE review_recoveries SET attempt=? WHERE review_id=?").run(attempt, review.id);
    return review.id;
  }
  const expired = await saveRecovery(30 * 60_000, 1, scoringReviewFailure);
  const overLimit = await saveRecovery(0, 4, scoringReviewFailure);
  const withinLimit = await saveRecovery(29 * 60_000, 3, scoringReviewFailure);
  const waitingForBalance = await saveRecovery(3 * 3600_000, 7, reviewBalanceFailure);

  f.env.DEEPSEEK_API_KEY = undefined;
  const runtime = createReviewJobs(f.env, { path: ":memory:", site: "cet", scheduler: { now: () => clock } });
  try {
    await runtime.tick();
    for (const id of [expired, overLimit]) {
      const review = await getReview(f.env, "learner", id);
      assert.equal(review.status, "failed");
      assert.equal(review.recovery, undefined);
      assert.equal(review.feedback, null);
      assert.equal(review.input.essay, essay);
    }
    assert.equal((await getReview(f.env, "learner", withinLimit)).recovery?.attempt, 3);
    assert.deepEqual((await getReview(f.env, "learner", waitingForBalance)).recovery, { attempt: 7, reason: "provider_balance" });
  } finally { await runtime.stop(); }
});

test("balance outages hold the original report, share one probe, and resume after a restart", async t => {
  const f = await fixture(t);
  const directory = mkdtempSync(join(tmpdir(), "cet-review-balance-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let clock = Date.now();
  let funded = false;
  let completions = 0;
  let balanceChecks = 0;
  const options = {
    path: join(directory, "jobs.sqlite"), site: "cet",
    scheduler: { maxConcurrent: 2, maxQueued: 4, pollMs: 10, leaseMs: 300, recoverMs: 20, now: () => clock },
    fetch: (async (url, init) => {
      if (String(url) === "https://api.deepseek.com/user/balance") {
        assert.equal(init?.method ?? "GET", "GET");
        balanceChecks++;
        return Response.json({ is_available: funded });
      }
      assert.equal(String(url), "https://api.deepseek.com/chat/completions");
      completions++;
      return new Response(null, { status: funded ? 200 : 402 });
    }) satisfies typeof fetch,
    assess: async (review: Awaited<ReturnType<typeof getReview>>, _owner: string, providerFetch: typeof fetch) => {
      if (!funded) return assessEssay(review.input, review.question, f.env, undefined, providerFetch);
      assert.equal((await providerFetch("https://api.deepseek.com/chat/completions", { method: "POST" })).status, 200);
      return providerFeedback;
    },
  };
  const submitted = { input: input(), requestKey: key() };
  const first = createReviewJobs(f.env, options);
  let reviewId = "", otherId = "";
  try {
    first.start();
    const response = await f.request("/api/reviews", submitted);
    assert.equal(response.status, 202);
    reviewId = (await response.json()).review.id;
    await until(async () => (await getReview(f.env, "learner", reviewId)).recovery?.attempt === 1);
    const pending = await getReview(f.env, "learner", reviewId);
    assert.deepEqual(pending.recovery, { attempt: 1, reason: "provider_balance" });
    assert.equal(pending.status, "processing");
    assert.equal(pending.error, null);
    assert.equal(pending.input.essay, essay);
    assert.match(reviewProgress(pending).description, /自动补批/);
    const repeated = await f.request("/api/reviews", { ...submitted, requestKey: key() });
    assert.equal((await repeated.json()).review.id, reviewId);
    const other = await f.request("/api/reviews", { ...submitted, requestKey: key() }, "other");
    assert.equal(other.status, 202);
    otherId = (await other.json()).review.id;
    await until(async () => (await getReview(f.env, "other", otherId)).recovery?.attempt === 1);
    assert.equal(completions, 1);
    assert.equal(balanceChecks, 0);

    clock += reviewBalanceRetrySeconds * 1000 + 25;
    await until(async () => (await getReview(f.env, "learner", reviewId)).recovery?.attempt === 2 && (await getReview(f.env, "other", otherId)).recovery?.attempt === 2);
    assert.equal(balanceChecks, 1);
    assert.equal(completions, 1);
  } finally { await first.stop(); }

  const restarted = createReviewJobs(f.env, options);
  try {
    restarted.start();
    await restarted.tick();
    assert.equal((await getReview(f.env, "learner", reviewId)).recovery?.attempt, 2);
    funded = true;
    clock += reviewBalanceRetrySeconds * 1000 + 25;
    await until(async () => (await getReview(f.env, "learner", reviewId)).status === "completed" && (await getReview(f.env, "other", otherId)).status === "completed");
    assert.equal(completions, 3);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM reviews").get()!.n, 2);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM review_recoveries").get()!.n, 0);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM leaderboard_receipts WHERE review_id=?").get(reviewId)!.n, 1);
  } finally { await restarted.stop(); }
});

test("failed revisions retry persistently, only publish a checked rewrite, and leave the original receipt intact", async t => {
  const f = await fixture(t);
  const directory = mkdtempSync(join(tmpdir(), "cet-background-revision-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let clock = Date.now();
  const attempts: number[] = [];
  const initial: Feedback = {
    ...providerFeedback,
    assessmentFingerprint: "verified-original",
    scoreReason: "Original grade is fixed after independent verification.",
    improvedEssay: "The unverified draft must not appear.",
    scoringEvidence: { taskChecks: [], findings: [] },
    revisionAssessment: { status: "needs_work", holisticScore: 12, bandRange: "10-12", summary: "Still requires a correction.", remainingIssues: ["需修订。"] },
  };
  const options = {
    path: join(directory, "jobs.sqlite"), site: "cet",
    scheduler: { maxConcurrent: 1, maxQueued: 4, maxQueueMs: 60000, maxRunMs: 1000, pollMs: 10, leaseMs: 300, recoverMs: 20, retryBaseMs: 10, now: () => clock },
    assess: async () => initial,
    retryRevision: async (...args: Parameters<NonNullable<Parameters<typeof createReviewJobs>[1]["retryRevision"]>>) => {
      const [savedInput, , original, , , attempt] = args;
      assert.equal(savedInput.essay, essay);
      assert.equal(original.holisticScore, 11);
      assert.equal(original.assessmentFingerprint, "verified-original");
      attempts.push(attempt);
      if (attempt === 1) return { issues: ["复核仍发现原意遗漏。"] };
      if (attempt === 2) throw new HttpError(502, "synthetic irregular provider output", "INVALID_FEEDBACK");
      assert.deepEqual(original.revisionAssessment?.remainingIssues, ["复核仍发现原意遗漏。"]);
      return {
        improvedEssay: "This is the genuinely verified version of the answer.",
        assessment: { status: "checked" as const, holisticScore: 14, bandRange: "13-15", summary: "Checked.", remainingIssues: [], assessmentFingerprint: "verified-revision", scoringEvidence: { taskChecks: [], findings: [] } },
      };
    },
  };
  const runtime = createReviewJobs(f.env, options);
  const response = await f.request("/api/reviews", { input: input(), requestKey: key() });
  assert.equal(response.status, 202);
  const id = (await response.json()).review.id;
  try {
    runtime.start();
    await until(async () => (await getReview(f.env, "learner", id)).status === "completed");
    const original = (await getReview(f.env, "learner", id)).feedback!;
    assert.equal(original.improvedEssay, "");
    assert.equal(original.revisionRetry?.attempt, 1);
    assert.equal(original.revisionAssessment?.holisticScore, null);
    assert.equal((await f.request(`/api/reviews?id=${id}`, undefined, "other")).status, 404);
    clock += 25;
    await until(async () => (await getReview(f.env, "learner", id)).feedback?.revisionRetry?.attempt === 2);
    assert.equal((await getReview(f.env, "learner", id)).feedback?.improvedEssay, "");
  } finally { await runtime.stop(); }
  clock += 3001;
  const restarted = createReviewJobs(f.env, options);
  try {
    restarted.start();
    await until(async () => (await getReview(f.env, "learner", id)).feedback?.revisionRetry?.attempt === 3);
    clock += 10001;
    await until(async () => (await getReview(f.env, "learner", id)).feedback?.revisionAssessment?.status === "checked");
    const completed = await getReview(f.env, "learner", id);
    assert.deepEqual(attempts, [1, 2, 3]);
    assert.equal(completed.feedback?.revisionRetry, undefined);
    assert.equal(completed.feedback?.holisticScore, initial.holisticScore);
    assert.equal(completed.feedback?.scoreReason, initial.scoreReason);
    assert.deepEqual(completed.feedback?.scoringEvidence, initial.scoringEvidence);
    assert.equal(completed.feedback?.improvedEssay, "This is the genuinely verified version of the answer.");
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM reviews").get()!.n, 1);
    assert.equal(f.sql.prepare("SELECT COUNT(*) AS n FROM leaderboard_receipts WHERE review_id=?").get(id)!.n, 1);
  } finally { await restarted.stop(); }
});

test("late notebook generation and checking results cannot be committed after their shared lease is revoked", async t => {
  const f = await fixture(t); let owned = true;
  const itemId = key();
  const detail = { title: "情态动词后用原形", kind: "grammar", wrong: "can helps", right: "can help", pattern: "modal + base verb", explanation: "情态动词后用动词原形。" };
  f.sql.prepare("INSERT INTO notebook_items(id,user_id,signature,detail,updated_at) VALUES(?,?,?,?,?)").run(itemId, "learner", "synthetic-modal", JSON.stringify(detail), new Date().toISOString());
  f.env.AI_JOBS = fakeJobs({ runInteractive: async (_owner, action) => action(new AbortController().signal, () => owned) });
  const generated = { title: "合成练习", instruction: "翻译下列句子。", prompt: "图书馆可以帮助学生。", referenceAnswer: "The library can help students.", coverage: [{ itemId, expression: "can help", explanation: "练习动词原形。" }] };
  let payload: unknown = generated;
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = (async () => {
    // The provider finished, but a newer worker owns the slot before parsing and saving.
    owned = false;
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(payload) } }] });
  }) as typeof fetch;
  const generation = await f.request("/api/notebook/exercises", { requestKey: key(), itemIds: [itemId], task: "translation", examType: "CET4" });
  assert.equal(generation.status, 503); assert.equal((await generation.json()).code, "AI_JOB_CANCELLED");
  const generatedRow = f.sql.prepare("SELECT status,content FROM notebook_exercises").get()!;
  assert.equal(generatedRow.status, "failed"); assert.equal(generatedRow.content, null);
  const exerciseId = key();
  f.sql.prepare("INSERT INTO notebook_exercises(id,user_id,request_key,task,exam_type,status,targets,content,model,created_at) VALUES(?,?,?,'translation','CET4','completed',?,?,'synthetic',?)")
    .run(exerciseId, "learner", key(), JSON.stringify([{ id: itemId, ...detail }]), JSON.stringify(generated), new Date().toISOString());
  payload = { summary: "合成检查结果", revisedAnswer: "The library can help students.", results: [{ itemId, status: "secure", quote: "can help", correction: "", explanation: "本句使用动词原形。" }] };
  owned = true;
  const checking = await f.request("/api/notebook/attempts", { requestKey: key(), exerciseId, answer: "The library can help students." });
  assert.equal(checking.status, 503); assert.equal((await checking.json()).code, "AI_JOB_CANCELLED");
  const attempt = f.sql.prepare("SELECT status,feedback,answer FROM notebook_attempts").get()!;
  assert.equal(attempt.status, "failed"); assert.equal(attempt.feedback, null); assert.equal(attempt.answer, "The library can help students.");
});


test("upstream balance exhaustion is distinct from invalid credentials and immediate congestion retries", async () => {
  for (const status of [429, 503, 401, 402]) {
    let calls = 0;
    const provider = (async () => { calls++; return Response.json({ error: "synthetic" }, { status, headers: { "Retry-After": "7" } }); }) as typeof fetch;
    const value = input();
    await assert.rejects(assessEssay(value, resolveQuestion(value), { DEEPSEEK_API_KEY: "synthetic-not-a-real-key" }, { fetch: async () => new Response("asset") }, provider), error => {
      assert.ok(error instanceof HttpError);
      assert.equal(error.status, status === 401 ? 502 : 503);
      assert.equal(error.code, status === 401 ? "PROVIDER_ERROR" : status === 402 ? "PROVIDER_BALANCE" : "PROVIDER_BUSY");
      if (error.code === "PROVIDER_BUSY") assert.equal(error.retryAfterSeconds, 7);
      if (error.code === "PROVIDER_BALANCE") assert.equal(error.retryAfterSeconds, reviewBalanceRetrySeconds);
      return true;
    });
    assert.equal(calls, 1);
  }
});
