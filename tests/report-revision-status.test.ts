import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Report, { ReviewHistoryStatus } from "../src/components/report";
import type { Feedback, Review } from "../src/lib/types";

const withheldRevision = "UNCHECKED CANDIDATE CONTENT MUST NOT BE PUBLISHED.";
const originalSummary = "原作答的已核实评分与批改反馈仍可查看。";

function feedback(status: "checked" | "unverified"): Feedback {
  return {
    holisticScore: 11,
    bandRange: "10-12",
    assessmentScope: "full",
    summary: originalSummary,
    scoreReason: "依据原作答的实际表现进行整体评价。",
    diagnostics: [],
    strengths: [],
    priorities: [],
    methodChecks: [],
    paragraphs: [],
    corrections: [],
    alignment: [],
    improvedEssay: status === "unverified"
      ? withheldRevision
      : "Research projects help students learn to compare evidence.",
    exercises: [],
    revisionAssessment: {
      status,
      holisticScore: status === "checked" ? 14 : null,
      bandRange: status === "checked" ? "13-15" : null,
      summary: status === "checked" ? "修改稿已完成复核。" : "修改稿未完成复核。",
      remainingIssues: [],
    },
  };
}

function review(result: Feedback | null, error: string | null = null): Review {
  return {
    id: "synthetic-report",
    draftId: null,
    status: result ? "completed" : "failed",
    createdAt: "2026-11-02T01:00:00.000Z",
    input: {
      questionId: 1,
      essay: "Research projects give students opportunities to examine evidence.",
      title: "合成报告展示测试",
      targetScore: 11,
    },
    question: {
      id: 1,
      name: "合成报告展示测试",
      examType: "CET4",
      task: "writing",
      session: "",
      set: 1,
      category: "建议",
      topic: "研究项目",
      stem: "Discuss the benefits of research projects.",
      sourceText: "",
      wordLimit: { min: 40, max: 180 },
      timeLimit: 30,
      sourceType: "custom",
      sourceUrl: "",
      images: [],
      needsVisual: false,
      transcriptionStatus: "verified",
    },
    feedback: result,
    error,
    model: "synthetic-only",
    references: [],
  };
}

function render(value: Review) {
  return renderToStaticMarkup(createElement(Report, {
    review: value,
    onBack() {},
    onRewrite() {},
  }));
}

const historyStatus = (review: Review) => renderToStaticMarkup(createElement(ReviewHistoryStatus, { review }));

test("unverified revisions show a clear notice while retaining the original report, even with a stale candidate body", () => {
  const html = render(review(feedback("unverified")));
  assert.match(html, /完整修改稿暂未提供/);
  assert.match(html, /原作答的评分与批改反馈已保留/);
  assert.ok(html.includes(originalSummary));
  assert.match(html, /AI 整体参考分/);
  assert.match(html, /导出报告/);
  assert.ok(!html.includes(withheldRevision));
  assert.ok(!html.includes("UNCHECKED"));
});

test("checked revisions do not display the unavailable-revision notice", () => {
  const html = render(review(feedback("checked")));
  assert.ok(html.includes(originalSummary));
  assert.match(html, /完整修改稿/);
  assert.doesNotMatch(html, /完整修改稿暂未提供|原作答的评分与批改反馈已保留/);
});

test("a pending rewrite leaves the report readable and tells the learner not to resubmit", () => {
  const html = render(review({ ...feedback("unverified"), revisionRetry: { attempt: 2, nextAt: Date.now() + 1000 } }));
  assert.match(html, /后台重写和复核/);
  assert.match(html, /无需重新提交/);
  assert.match(html, /AI 整体参考分/);
  assert.doesNotMatch(html, /UNCHECKED/);
});

test("legacy failed reports replace internal scoring diagnostics with a friendly retry message", () => {
  const diagnostic = "评分复核未通过：作答B给11分却没有可核实的实质问题，须依据实际表现重新定档或给真实证据。草稿已保留，本次不提供未经核实的分数。";
  const html = render(review(null, diagnostic));
  assert.match(html, /本次评分复核未完成，草稿已保留，请稍后重试。/);
  assert.match(html, /回到正文重试/);
  assert.doesNotMatch(html, /作答B|给11分|重新定档|可核实的实质问题/);
  assert.ok(!html.includes(diagnostic));
});

test("an original under background review does not ask the learner to resubmit", () => {
  const html = render({ ...review(null, "本次评分复核未完成，草稿已保留，请稍后重试。"), recovery: { attempt: 2 } });
  assert.match(html, /正在后台重新复核原稿/);
  assert.match(html, /无需重新提交/);
  assert.doesNotMatch(html, /回到正文重试|AI 整体参考分/);
});

test("failed reports preserve unrelated actionable business errors", () => {
  const message = "今日免费批改和试用次数已用完，可开通会员继续批改。";
  const html = render(review(null, message));
  assert.ok(html.includes(message));
  assert.doesNotMatch(html, /本次评分复核未完成/);
});

test("a provisional score is visible during initial scoring and recovery alongside the current status", () => {
  const queued: Review = { ...review(null), status: "processing", queue: { state: "queued", position: 3, attempt: 0 }, provisionalScore: 8 };
  const queuedReport = render(queued);
  assert.match(queuedReport, /暂估分 8 \/ 15/);
  assert.match(queuedReport, /按当前作答文字计算，待正式复核/);
  assert.match(queuedReport, /当前排队第 3 位/);
  assert.match(historyStatus(queued), /等待批改.*暂估分 8 \/ 15/);
  assert.doesNotMatch(queuedReport, /disabled=""[^>]*><svg[^>]*>.*导出报告/);

  const recovering: Review = { ...review(null), recovery: { attempt: 2, reason: "provider_balance" }, provisionalScore: 8 };
  const recoveryReport = render(recovering);
  assert.match(recoveryReport, /作答已保存，等待批改服务恢复/);
  assert.match(recoveryReport, /暂估分 8 \/ 15/);
  assert.doesNotMatch(recoveryReport, /回到正文重试|AI 整体参考分/);
  assert.match(historyStatus(recovering), /等待服务恢复.*暂估分 8 \/ 15/);
});

test("a failed review displays a provisional zero and preserves its retry action", () => {
  const value: Review = { ...review(null, "批改服务暂时不可用。"), provisionalScore: 0 };
  const html = render(value);
  assert.match(html, /暂估分 0 \/ 15/);
  assert.match(html, /本次仅提供暂估分，可重试获取核验分/);
  assert.match(html, /批改服务暂时不可用/);
  assert.match(html, /回到正文重试/);
  assert.doesNotMatch(html, /AI 整体参考分|待正式复核/);
  assert.match(historyStatus(value), /未完成.*暂估分 0 \/ 15/);
});

test("language-only feedback uses the provisional score, while a verified zero takes precedence", () => {
  const language: Review = { ...review({ ...feedback("unverified"), holisticScore: null, bandRange: null, assessmentScope: "language_only" }), provisionalScore: 6 };
  const languageReport = render(language);
  assert.match(languageReport, /暂估分<\/span>.*<strong>6<\/strong><span>\/ 15<\/span>/);
  assert.match(languageReport, /语言反馈依据/);
  assert.match(languageReport, /本次仅提供暂估分，可重试获取核验分/);
  assert.match(languageReport, /回到正文重试/);
  assert.doesNotMatch(languageReport, /AI 整体参考分|定档依据/);
  assert.match(historyStatus(language), /语言反馈.*暂估分 6 \/ 15/);

  const verified: Review = { ...review({ ...feedback("unverified"), holisticScore: 0, bandRange: null }), provisionalScore: 6 };
  const verifiedReport = render(verified);
  assert.match(verifiedReport, /AI 整体参考分<\/span>.*<strong>0<\/strong><span>\/ 15<\/span>/);
  assert.doesNotMatch(verifiedReport, /暂估分/);
  assert.match(historyStatus(verified), /0 \/ 15/);
  assert.doesNotMatch(historyStatus(verified), /暂估分/);
});
