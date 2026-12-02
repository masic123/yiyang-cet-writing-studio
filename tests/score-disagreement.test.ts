import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveQuestion } from "../src/lib/content";
import { assessEssay } from "../src/lib/reviewer";
import { ScoringAuditError } from "../src/lib/scoring-audit";
import type { EssayInput } from "../src/lib/types";

const evidenceQuote = "When someone does not understand a chapter, another member can explain it in simpler words.";
const input: EssayInput = {
  questionId: null,
  title: "Private title for the disagreement fixture",
  targetScore: 9,
  customQuestion: {
    stem: "Explain how reading groups support students in their studies.",
    sourceText: "", examType: "CET4", task: "writing", needsVisual: false, wordMin: 40, wordMax: 120,
  },
  essay: `Reading groups make difficult books easier to understand. ${evidenceQuote} Students also learn to compare different views of the same passage. For instance, discussing why an author made a certain choice can reveal links between ideas that one reader might miss. Regular meetings give students a reason to finish each chapter and an opportunity to ask questions. These habits help them study more independently over time.`,
};
const question = resolveQuestion(input);
const proposedScore = 14;
const audit = {
  holisticScore: proposedScore,
  taskRelevance: { status: "relevant", reason: "正文具体解释阅读小组如何提供学习帮助。" },
  strengths: [],
  taskChecks: [{ requirementId: "r0", status: "met", evidenceIds: ["a1"], explanation: "正文以同学解释难懂章节的实例说明阅读小组的作用。" }],
  findings: [],
};
const completion = (data: unknown) => Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(data) } }] });
type Stage = "audit" | "verify" | "second" | "third";
type TieBreakChoice = "first" | "second" | "neither";
const secondReason = "根据真实答卷的完成度与表达清楚程度独立定档。";

function reviewDisagreement(calls: Stage[], verdicts: { second?: number; choice?: TieBreakChoice }, rejectTaskEvidence = false) {
  let secondPayload: unknown;
  const requestFetch: typeof fetch = async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    const data = JSON.parse(request.messages[1].content);
    if (data.scoreRecheck === "second" || data.scoreRecheck === "third") {
      const { scoreRecheck, assessments, ...evidence } = data;
      calls.push(scoreRecheck);
      assert.equal(evidence.answer, input.essay);
      assert.equal(evidence.question.directions, question.stem);
      assert.equal(evidence.verifiedEvidence.taskChecks[0].requirement, question.stem);
      assert.deepEqual(evidence.verifiedEvidence.taskChecks[0].evidence, [evidenceQuote]);
      assert.deepEqual(evidence.verifiedEvidence.findings, []);
      assert.doesNotMatch(JSON.stringify(evidence), /"(?:score|holisticScore|checkProposedOriginalScore|firstScore|secondScore|previousScore|targetScore|title)"\s*:/);
      assert.ok(!JSON.stringify(request.messages).includes(input.title));
      if (scoreRecheck === "second") {
        assert.equal(assessments, undefined);
        secondPayload = evidence;
        assert.equal(typeof verdicts.second, "number", "unexpected second scoring request");
        return completion({ holisticScore: verdicts.second, reason: secondReason });
      }
      assert.deepEqual(evidence, secondPayload);
      assert.equal(assessments.first.holisticScore, proposedScore);
      assert.ok(assessments.first.reason.length > 0);
      assert.deepEqual(assessments.second, { holisticScore: verdicts.second, reason: secondReason });
      assert.ok(verdicts.choice, "unexpected comparative scoring request");
      return completion({ choice: verdicts.choice, reason: "比较两份评判的证据解释和评分档次后作出选择。" });
    }
    if (Array.isArray(data.claims)) {
      calls.push("verify");
      assert.equal(data.checkProposedOriginalScore, proposedScore);
      const claims = data.claims as { id: string; claimType: string }[];
      return completion({
        decisions: claims.map(claim => ({
          id: claim.id,
          verdict: rejectTaskEvidence && claim.claimType === "taskCheck" ? "invalid" : "valid",
          reason: "逐条对照原答卷和题面核验该项判断。",
        })),
        originalScoreVerdict: { status: "unsupported", reason: "现有证据不足以确认提议的准确分值。" },
      });
    }
    calls.push("audit");
    assert.equal(data.answerA, input.essay);
    assert.equal(data.answerB, undefined);
    return completion({ original: audit });
  };
  // Leave room for the blinded scores while preventing a fresh audit after a terminal disagreement.
  return assessEssay(input, question, { DEEPSEEK_API_KEY: "synthetic-test" }, undefined, requestFetch, Date.now() + 10_000, 1);
}

test("a matching second score ends the dispute without a third scorer", async () => {
  const calls: Stage[] = [];
  const result = await reviewDisagreement(calls, { second: 14 });
  assert.deepEqual(calls, ["audit", "verify", "second"]);
  assert.equal(result.holisticScore, 14);
  assert.deepEqual(result.scoringEvidence?.taskChecks[0].evidence, [evidenceQuote]);
});

test("the comparative judge sees both prior rationales and can select either existing score", async () => {
  for (const [choice, expectedScore] of [["first", 14], ["second", 13]] as const) {
    const calls: Stage[] = [];
    const result = await reviewDisagreement(calls, { second: 13, choice });
    assert.deepEqual(calls, ["audit", "verify", "second", "third"]);
    assert.equal(result.holisticScore, expectedScore);
    assert.match(result.scoreReason, new RegExp(`${expectedScore}/15`));
    assert.deepEqual(result.scoringEvidence?.findings, []);
    assert.deepEqual(result.scoringEvidence?.taskChecks[0].evidence, [evidenceQuote]);
    assert.equal(result.revisionAssessment?.status, "unverified");
  }
});

test("the disagreement stays unresolved when the comparative judge supports neither score", async () => {
  const calls: Stage[] = [];
  await assert.rejects(reviewDisagreement(calls, { second: 13, choice: "neither" }), (error: unknown) => error instanceof ScoringAuditError);
  assert.deepEqual(calls, ["audit", "verify", "second", "third"]);
});

test("the disagreement cannot produce a score barred by the local scoring rules", async () => {
  const calls: Stage[] = [];
  await assert.rejects(reviewDisagreement(calls, { second: 12, choice: "second" }), (error: unknown) => error instanceof ScoringAuditError);
  assert.deepEqual(calls.slice(0, 3), ["audit", "verify", "second"]);
});

test("a disputed score never triggers another scorer when the underlying task evidence was rejected", async () => {
  const calls: Stage[] = [];
  await assert.rejects(reviewDisagreement(calls, {}, true), (error: unknown) => error instanceof ScoringAuditError && error.reason === "claims");
  assert.deepEqual(calls, ["audit", "verify"]);
});
