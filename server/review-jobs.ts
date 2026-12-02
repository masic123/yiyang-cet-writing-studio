import { createAiJobs, type AiJobOptions } from "./ai-jobs";
import { reviewProviderFetch } from "./review-provider";
import { getReview, finishReview } from "../worker/repository";
import { finishMembershipReview } from "../worker/membership";
import { assessEssayForOwner, providerConfig, retryEssayRevision } from "../src/lib/reviewer";
import { SCORING_VERSION, ScoringAuditError } from "../src/lib/scoring-audit";
import { abortableFetch, fencedDatabase } from "../worker/ai-capacity";
import { HttpError, reviewBalanceFailure, reviewBalanceRetrySeconds, scoringReviewFailure } from "../src/lib/http";
import type { Env } from "../worker/types";
import type { Review, Feedback } from "../src/lib/types";

type RuntimeOptions = {
  path: string;
  site: string;
  assess?: (review: Review, owner: string, providerFetch: typeof fetch, recoveryAttempt?: number) => Promise<Feedback>;
  retryRevision?: typeof retryEssayRevision;
  fetch?: typeof fetch;
  scheduler?: AiJobOptions;
};
const retryDelays = [3000, 10_000, 30_000, 60_000, 180_000, 300_000];
const retryDelay = (attempt: number) => retryDelays[Math.min(retryDelays.length - 1, attempt - 1)];
const recoveryDelay = (attempt: number) => attempt <= retryDelays.length ? retryDelay(attempt) : Math.min(60 * 60_000, 300_000 * 2 ** Math.min(4, attempt - retryDelays.length));
const maxScoringRecoveryAttempts = 3;
const maxScoringRecoveryAgeMs = 30 * 60_000;
const followupJob = (kind: "revision" | "recovery", id: string, attempt: number) => `${kind}/${id}/${attempt}`;
function parseFollowupJob(id: string) {
  const match = id.match(/^(revision|recovery)\/([\w-]+)\/(\d+)$/);
  return match ? { kind: match[1], id: match[2], attempt: Number(match[3]) } : undefined;
}
const waitingSummary = "完整修改稿正在后台重写和复核，通过后更新本报告。原稿评分与已核实的反馈不变。";
const checkedSummary = "完整修改稿已通过独立复核，原稿评分与已核实的反馈保持不变。";

function loadRetryReview(env: Env, owner: string, id: string) {
  return getReview(env, owner, id).catch(error => {
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  });
}

async function saveRevisionAttempt(env: Env, review: Review, owner: string, feedback: Feedback) {
  await env.DB.prepare("UPDATE reviews SET feedback=? WHERE id=? AND user_id=? AND status='completed' AND json_extract(feedback,'$.revisionRetry.attempt')=? AND json_extract(feedback,'$.assessmentFingerprint')=?")
    .bind(JSON.stringify(feedback), review.id, owner, review.feedback!.revisionRetry!.attempt, review.feedback!.assessmentFingerprint).run();
}

function scheduleRevision(feedback: Feedback, now: number): Feedback {
  if (!feedback.assessmentFingerprint || !feedback.scoringEvidence || !feedback.revisionAssessment || feedback.revisionAssessment.status === "checked") return feedback;
  return {
    ...feedback,
    revisionRetry: { attempt: 1, nextAt: now },
    summary: feedback.summary.replace(/\n\n(?:修改稿复核：|完整修改稿暂未通过复核)[\s\S]*$/, "") + "\n\n" + waitingSummary,
    improvedEssay: "",
    revisionAssessment: { status: "unverified", holisticScore: null, bandRange: null, summary: waitingSummary, remainingIssues: feedback.revisionAssessment.remainingIssues.slice(0, 6).map(issue => issue.slice(0, 600)) },
  };
}

async function deferRecovery(env: Env, review: Review, owner: string, attempt: number, nextAt: number, message?: string) {
  const update = env.DB.prepare("UPDATE review_recoveries SET attempt=attempt+1,next_at=? WHERE review_id=? AND attempt=? AND EXISTS(SELECT 1 FROM reviews WHERE id=? AND user_id=? AND status='failed')")
    .bind(nextAt, review.id, attempt, review.id, owner);
  if (message === undefined) await update.run();
  else await env.DB.batch([
    env.DB.prepare("UPDATE reviews SET error=? WHERE id=? AND user_id=? AND status='failed' AND EXISTS(SELECT 1 FROM review_recoveries WHERE review_id=reviews.id AND attempt=?)")
      .bind(message, review.id, owner, attempt),
    update,
  ]);
}

async function stopScoringRecovery(env: Env, owner: string, id: string, attempt: number) {
  const isScoringFailure = "id=? AND user_id=? AND status='failed' AND error IS NOT ?";
  const [, removed] = await env.DB.batch([
    env.DB.prepare(`UPDATE reviews SET error=? WHERE ${isScoringFailure} AND EXISTS(SELECT 1 FROM review_recoveries WHERE review_id=reviews.id AND attempt=?)`)
      .bind(scoringReviewFailure, id, owner, reviewBalanceFailure, attempt),
    env.DB.prepare(`DELETE FROM review_recoveries WHERE review_id=? AND attempt=? AND EXISTS(SELECT 1 FROM reviews WHERE ${isScoringFailure})`)
      .bind(id, attempt, id, owner, reviewBalanceFailure),
  ]);
  if (removed.meta.changes) {
    try { await finishMembershipReview(env, owner, id, false); }
    catch { console.warn("Membership usage reconciliation deferred; saved review is preserved."); }
  }
}

/** Keep essays in the site database; the shared queue contains only task references. */
export function createReviewJobs(env: Env, options: RuntimeOptions) {
  const now = options.scheduler?.now ?? Date.now;
  const requestProvider = reviewProviderFetch(env, now, options.fetch);
  const runtime = createAiJobs({
    options: options.scheduler,
    path: options.path,
    site: options.site,
    async executeReview(owner, id, signal, stillOwned) {
      const retry = parseFollowupJob(id);
      const review = await (retry ? loadRetryReview(env, owner, retry.id) : getReview(env, owner, id));
      if (!review) return;
      const providerFetch = abortableFetch(signal, stillOwned, requestProvider);
      const guard = () => !signal.aborted && stillOwned();
      const protectedEnv = { ...env, DB: fencedDatabase(env.DB, guard) };
      const assess = (attempt = 0) => options.assess ? options.assess(review, owner, providerFetch, attempt) : assessEssayForOwner(review.input, review.question, env, owner, providerFetch, attempt);
      if (retry?.kind === "recovery") {
        if (review.recovery?.attempt !== retry.attempt) return;
        try {
          const feedback = await assess(retry.attempt);
          await finishReview(protectedEnv, owner, review.id, scheduleRevision(feedback, now()), undefined, { recovering: true });
        } catch (error) {
          if (!(error instanceof HttpError) || !guard() || !["SCORING_INCONSISTENT", "INVALID_FEEDBACK", "INVALID_ALIGNMENT", "PROVIDER_TIMEOUT", "PROVIDER_BUSY", "PROVIDER_ERROR", "PROVIDER_BALANCE", "NOT_CONFIGURED"].includes(error.code)) throw error;
          const balanceUnavailable = error.code === "PROVIDER_BALANCE";
          const waitingForBalance = review.recovery.reason === "provider_balance";
          const terminal = !balanceUnavailable && !waitingForBalance && retry.attempt >= maxScoringRecoveryAttempts;
          if (!balanceUnavailable || !waitingForBalance) {
            const auditError = error instanceof ScoringAuditError ? error : undefined;
            console.warn(JSON.stringify({ event: terminal ? "cet_original_recovery_stopped" : "cet_original_recovery_retry", version: SCORING_VERSION, task: review.question.task, questionId: review.question.id, code: error.code, cause: auditError?.reason, rule: auditError?.rule, attempt: retry.attempt }));
          }
          if (terminal) {
            await stopScoringRecovery(protectedEnv, owner, review.id, retry.attempt);
            return;
          }
          const wait = balanceUnavailable
            ? (error.retryAfterSeconds ?? reviewBalanceRetrySeconds) * 1000
            : Math.max(recoveryDelay(retry.attempt), ["PROVIDER_ERROR", "NOT_CONFIGURED"].includes(error.code) ? 900_000 : (error.retryAfterSeconds || 0) * 1000);
          const message = balanceUnavailable === waitingForBalance ? undefined : balanceUnavailable ? reviewBalanceFailure : scoringReviewFailure;
          await deferRecovery(protectedEnv, review, owner, retry.attempt, now() + wait, message);
        }
        return;
      }
      if (retry) {
        const saved = review.feedback;
        if (review.status !== "completed" || !saved || saved.revisionRetry?.attempt !== retry.attempt) return;
        const defer = async (issues: string[], retryAfterSeconds = 0) => {
          await saveRevisionAttempt(protectedEnv, review, owner, {
            ...saved, revisionRetry: { attempt: retry.attempt + 1, nextAt: now() + Math.max(retryDelay(retry.attempt), retryAfterSeconds * 1000) },
            revisionAssessment: { ...saved.revisionAssessment!, remainingIssues: issues.length ? issues : saved.revisionAssessment!.remainingIssues },
          });
        };
        try {
          const result = await (options.retryRevision ?? retryEssayRevision)(review.input, review.question, saved, env, providerFetch, retry.attempt);
          if ("issues" in result) {
            await defer(result.issues);
          } else {
            if (result.assessment.status !== "checked" || !result.assessment.assessmentFingerprint) throw new ScoringAuditError("evidence", "完整改稿未通过独立复核");
            const { revisionRetry: savedRetry, ...original } = saved;
            await saveRevisionAttempt(protectedEnv, review, owner, {
              ...original, improvedEssay: result.improvedEssay, revisionAssessment: result.assessment,
              summary: original.summary.replace(waitingSummary, checkedSummary),
            });
          }
        } catch (error) {
          if (!(error instanceof HttpError) || !guard() || !["SCORING_INCONSISTENT", "INVALID_FEEDBACK", "PROVIDER_TIMEOUT", "PROVIDER_BUSY", "PROVIDER_ERROR", "PROVIDER_BALANCE", "NOT_CONFIGURED"].includes(error.code)) throw error;
          console.warn(JSON.stringify({ event: "cet_revision_retry", version: SCORING_VERSION, task: review.question.task, code: error.code, cause: error instanceof ScoringAuditError ? error.reason : undefined, attempt: retry.attempt }));
          const providerUnavailable = error.code === "NOT_CONFIGURED" || error.code === "PROVIDER_ERROR";
          await defer(error instanceof ScoringAuditError ? [error.reason === "claims" ? "旧改稿有未通过核查的表达或任务判断；按题面与原作答重新写。" : "旧改稿未通过证据校验；对照题面重写并核对所有引用。"] : [], providerUnavailable ? 900 : error.retryAfterSeconds);
        }
        return;
      }
      if (review.status !== "processing" || review.recovery) return;
      let feedback: Feedback;
      try {
        feedback = await assess();
      } catch (error) {
        if (!(error instanceof HttpError) || !guard() || !["SCORING_INCONSISTENT", "INVALID_FEEDBACK", "INVALID_ALIGNMENT", "PROVIDER_BALANCE"].includes(error.code)) throw error;
        const balanceUnavailable = error.code === "PROVIDER_BALANCE";
        const wait = balanceUnavailable ? (error.retryAfterSeconds ?? reviewBalanceRetrySeconds) * 1000 : 3000;
        await finishReview(protectedEnv, owner, id, null, balanceUnavailable ? reviewBalanceFailure : scoringReviewFailure, { recoverAt: now() + wait });
        return;
      }
      if (!guard()) throw new HttpError(503, "批改执行已中止，作答已保留。", "AI_JOB_CANCELLED");
      await finishReview(protectedEnv, owner, id, scheduleRevision(feedback, now()));
    },
    async failReview(owner, id, message, readyAt) {
      const retry = parseFollowupJob(id);
      const review = await (retry ? loadRetryReview(env, owner, retry.id) : getReview(env, owner, id));
      if (!review) return;
      if (retry?.kind === "recovery") {
        if (review.recovery?.attempt === retry.attempt) {
          if (review.recovery.reason !== "provider_balance" && retry.attempt >= maxScoringRecoveryAttempts) {
            await stopScoringRecovery(env, owner, review.id, retry.attempt);
          } else {
            await deferRecovery(env, review, owner, retry.attempt, Math.max(now() + Math.max(60_000, recoveryDelay(retry.attempt)), readyAt ?? 0));
          }
        }
        return;
      }
      if (retry) {
        const saved = review.feedback;
        if (!saved || saved.revisionRetry?.attempt !== retry.attempt) return;
        await saveRevisionAttempt(env, review, owner, {
          ...saved,
          revisionRetry: { attempt: retry.attempt + 1, nextAt: Math.max(now() + Math.max(60_000, retryDelay(retry.attempt)), readyAt ?? 0) },
        });
        return;
      }
      if (review.status === "processing") await finishReview(env, owner, id, null, message);
    },
    async recoverReviews() {
      const at = now();
      const expired = (await env.DB.prepare(`SELECT c.review_id,r.user_id,c.attempt FROM review_recoveries c JOIN reviews r ON r.id=c.review_id
        WHERE r.status='failed' AND r.error IS NOT ? AND (c.attempt>? OR r.created_at<=?) ORDER BY c.next_at LIMIT 100`)
        .bind(reviewBalanceFailure, maxScoringRecoveryAttempts, new Date(at - maxScoringRecoveryAgeMs).toISOString())
        .all<{ review_id: string; user_id: string; attempt: number }>()).results;
      for (const row of expired) await stopScoringRecovery(env, row.user_id, row.review_id, row.attempt);
      const cutoff = new Date(at - 5000).toISOString();
      const pending = (await env.DB.prepare("SELECT id,user_id,created_at FROM reviews WHERE status='processing' AND created_at<? ORDER BY created_at LIMIT 100")
        .bind(cutoff).all<{ id: string; user_id: string; created_at: string }>()).results
        .map(row => ({ id: row.id, owner: row.user_id, createdAt: row.created_at }));
      if (!providerConfig(env).configured && !options.retryRevision && !options.assess) return pending;
      const due = (await env.DB.prepare(`SELECT r.id,r.user_id,c.attempt,c.next_at,'recovery' AS kind FROM review_recoveries c JOIN reviews r ON r.id=c.review_id WHERE c.next_at<=? AND r.status='failed'
        UNION ALL SELECT id,user_id,json_extract(feedback,'$.revisionRetry.attempt'),json_extract(feedback,'$.revisionRetry.nextAt'),'revision'
        FROM reviews WHERE status='completed' AND CASE WHEN json_valid(feedback) THEN json_type(feedback,'$.revisionRetry.nextAt')='integer' ELSE 0 END AND json_extract(feedback,'$.revisionRetry.nextAt')<=?
        ORDER BY next_at,id LIMIT 100`)
        .bind(at, at).all<{ id: string; user_id: string; attempt: number; kind: "revision" | "recovery" }>()).results
        .map(row => ({ id: followupJob(row.kind, row.id, row.attempt), owner: row.user_id, createdAt: new Date(at).toISOString(), background: true }));
      return [...pending, ...due];
    },
  });
  env.AI_JOBS = runtime.jobs;
  return runtime;
}
