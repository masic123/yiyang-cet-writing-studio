import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveQuestion } from "../src/lib/content";
import { assessEssay } from "../src/lib/reviewer";
import { answerCatalog, requirementCatalog, ScoringAuditError, writingAssessmentFacts } from "../src/lib/scoring-audit";
import { assessedWordCount, prescribedFirstSentence, type EssayInput } from "../src/lib/types";

const questionId = 620251221;
const suppliedOpening = "It is believed that teachers can exert a profound influence on their students' academic pursuit and personal development.";
const academicEvidence = "After the presentation, she pointed out one thing I did well and showed me how to make my ideas clearer.";
const personalEvidence = "That experience taught me to listen before blaming others.";
const input: EssayInput = {
  questionId,
  title: "教师对学生成长的深远影响",
  targetScore: 11,
  essay: [
    `${suppliedOpening.slice(0, -1)}! I agree with this view because a good teacher helps students discover what they can do and how to deal with difficulties.`,
    `In my first year at college, I was afraid to speak in English class. My teacher asked me to prepare a short report with a partner. ${academicEvidence} I started to practise for a few minutes every day, and soon I was willing to answer questions in class. This change mattered because I stopped treating mistakes as a sign that I was unable to learn the language in the first place.`,
    `Teachers also show students how to work with others. For example, when some members of our group did not finish their work on time, the teacher asked us to discuss what had gone wrong and agree on a new plan. ${personalEvidence} These lessons helped me both in class and in other parts of my life.`,
  ].join("\n\n"),
};
const question = resolveQuestion(input);
const sentences = answerCatalog(input.essay, "A");
const evidenceIds = [academicEvidence, personalEvidence].map(quote => {
  const evidence = sentences.find(sentence => sentence.quote === quote);
  assert.ok(evidence);
  return evidence.id;
});
const taskCheck = { requirementId: "r0", status: "met", evidenceIds, explanation: "正文分别说明教师如何帮助学生学习，以及如何培养合作和倾听能力。" };
const taskRelevance = { status: "relevant", reason: "正文用具体的学习和合作经历回应教师对学生成长的影响。" };
const score = 14;
const completion = (data: unknown) => Response.json({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(data) } }] });

type Stage = "audit" | "topic" | "verify" | "confirm-score" | "second" | "third";
type ScoreVerdict = "supported" | "unsupported" | "omitted";

function reviewWithTopicRepair(calls: Stage[], options: { initialTaskChecks?: unknown[]; omitInitialRelevance?: boolean; scoreVerdict?: ScoreVerdict; rejectTaskEvidence?: boolean } = {}) {
  const requestFetch: typeof fetch = async (_url, init) => {
    const data = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
    if (data.taskCheckRepair === true) {
      calls.push("topic");
      assert.equal(data.answerA, input.essay);
      assert.deepEqual(data.requirements, [{ id: "r0", quote: suppliedOpening }]);
      assert.deepEqual(data.sentencesA, sentences);
      assert.deepEqual(data.writingFactsA, { openingCopied: false, wordLimitStatus: "within" });
      assert.equal(data.prescribedOpening, suppliedOpening);
      assert.equal(data.holisticScore, undefined);
      assert.equal(data.checkProposedOriginalScore, undefined);
      assert.equal(data.targetScore, undefined);
      return completion({ taskChecks: [taskCheck], taskRelevance });
    }
    if (Array.isArray(data.claims)) {
      calls.push("verify");
      const claims = data.claims as { id: string; claimType: string; taskCheck?: { evidence: string[] } }[];
      assert.equal(data.checkProposedOriginalScore, score);
      assert.deepEqual(claims.map(claim => claim.claimType), ["taskCheck", "taskRelevance"]);
      assert.deepEqual(claims[0].taskCheck?.evidence, [academicEvidence, personalEvidence]);
      return completion({
        decisions: claims.map(claim => ({ id: claim.id, verdict: options.rejectTaskEvidence && claim.claimType === "taskCheck" ? "invalid" : "valid", reason: "按答卷实际内容检验该项判断。" })),
        ...(!options.scoreVerdict || options.scoreVerdict === "omitted" ? {} : { originalScoreVerdict: { status: options.scoreVerdict, reason: "按作文的有效内容证据和语言准确性核查档次。" } }),
      });
    }
    if (data.scoreRecheck === "second" || data.scoreRecheck === "third") {
      calls.push(data.scoreRecheck);
      assert.equal(data.answer, input.essay);
      assert.deepEqual(data.verifiedEvidence.taskChecks[0].evidence, [academicEvidence, personalEvidence]);
      return data.scoreRecheck === "second"
        ? completion({ holisticScore: 13, reason: "从答卷内容和已核实证据独立判断分数。" })
        : completion({ choice: "neither", reason: "目前证据无法充分支持两个拟议分数中的任一个。" });
    }
    if (data.verifiedEvidence) {
      calls.push("confirm-score");
      assert.equal(data.checkProposedOriginalScore, score);
      assert.deepEqual(data.verifiedEvidence.taskChecks[0].evidence, [academicEvidence, personalEvidence]);
      return completion({ originalScoreVerdict: { status: "supported", reason: "正文真实支持两个主题方面，首句标点差异未妨碍理解。" } });
    }
    calls.push("audit");
    assert.equal(data.answerA, input.essay);
    assert.equal(data.answerB, undefined);
    const original = {
      holisticScore: score, strengths: [], findings: [], taskChecks: options.initialTaskChecks ?? [],
      ...(options.omitInitialRelevance ? {} : { taskRelevance }),
    };
    return completion({ original });
  };
  // Allow the focused repair to finish without starting a second complete audit.
  return assessEssay(input, question, { DEEPSEEK_API_KEY: "synthetic-test" }, undefined, requestFetch, Date.now() + 10_000, 1);
}

test("the teacher influence question repairs missing topic evidence and confirms the same score", async () => {
  assert.equal(prescribedFirstSentence(question), suppliedOpening);
  assert.equal(assessedWordCount(input.essay, question), 192);
  assert.deepEqual(writingAssessmentFacts(input.essay, question), { openingCopied: false, wordLimitStatus: "within" });
  assert.deepEqual(requirementCatalog(input, question), [{ id: "r0", quote: suppliedOpening }]);

  const calls: Stage[] = [];
  const feedback = await reviewWithTopicRepair(calls);
  assert.deepEqual(calls, ["audit", "topic", "verify", "confirm-score"]);
  assert.equal(feedback.holisticScore, score);
  assert.deepEqual(feedback.scoringEvidence?.taskChecks[0].evidence, [academicEvidence, personalEvidence]);
  assert.deepEqual(feedback.scoringEvidence?.findings.map(finding => finding.kind), ["task"]);
  assert.equal(feedback.scoringEvidence?.findings[0].replacement, suppliedOpening);
  assert.equal(feedback.revisionAssessment?.status, "unverified");
  assert.equal(feedback.improvedEssay, "");
});

test("unsupported topic evidence IDs are repaired before independent verification", async () => {
  const calls: Stage[] = [];
  const feedback = await reviewWithTopicRepair(calls, { initialTaskChecks: [{ ...taskCheck, evidenceIds: ["a900"] }], scoreVerdict: "supported" });
  assert.deepEqual(calls, ["audit", "topic", "verify"]);
  assert.equal(feedback.holisticScore, score);
  assert.deepEqual(feedback.scoringEvidence?.taskChecks[0].evidence, [academicEvidence, personalEvidence]);
});

test("missing relevance is repaired when the original already contains valid topic evidence", async () => {
  const calls: Stage[] = [];
  const feedback = await reviewWithTopicRepair(calls, { initialTaskChecks: [taskCheck], omitInitialRelevance: true, scoreVerdict: "supported" });
  assert.deepEqual(calls, ["audit", "topic", "verify"]);
  assert.equal(feedback.holisticScore, score);
});

test("repaired topic evidence does not bypass independent claim or score verification", async () => {
  const claimCalls: Stage[] = [];
  await assert.rejects(reviewWithTopicRepair(claimCalls, { scoreVerdict: "supported", rejectTaskEvidence: true }), (error: unknown) => error instanceof ScoringAuditError && error.reason === "claims");
  assert.deepEqual(claimCalls, ["audit", "topic", "verify"]);

  const scoreCalls: Stage[] = [];
  await assert.rejects(reviewWithTopicRepair(scoreCalls, { scoreVerdict: "unsupported" }), (error: unknown) => error instanceof ScoringAuditError);
  assert.deepEqual(scoreCalls, ["audit", "topic", "verify", "second", "third"]);
});
