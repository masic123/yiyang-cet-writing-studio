import assert from "node:assert/strict";
import { test } from "node:test";
import { questions } from "../src/lib/content";
import { provisionalReviewScore } from "../src/lib/provisional-review-score";
import { prescribedFirstSentence, type EssayInput, type Question } from "../src/lib/types";

const writing = questions().find(question => question.id === 620251221)!;
const translation: Question = {
  ...writing,
  task: "translation",
  stem: "Translate the passage into English.",
  sourceText: "中国尊重教师。教师节是九月十日。学生向老师表达谢意。教师不仅传授知识，也帮助学生培养信心和独立思考的能力。在学校和社区中，尊师重教的传统仍然发挥着重要作用。",
  wordLimit: null,
};
const input = (essay: string, targetScore = 11): EssayInput => ({ questionId: writing.id, title: "Synthetic response", targetScore, essay });

test("local estimates are numeric and give no credit for non-English text or the prescribed line alone", () => {
  assert.equal(provisionalReviewScore(input("2026 12345 中国教师！"), writing), 0);
  assert.equal(provisionalReviewScore(input(prescribedFirstSentence(writing)), writing), 0);
  assert.equal(provisionalReviewScore(input("173 ——"), translation), 0);
});

test("writing estimates use authored language and do not reward repeated words or the learner target", () => {
  const opening = prescribedFirstSentence(writing);
  const passage = "My chemistry teacher made a habit of asking students to explain how they formed their predictions. At first, several classmates struggled to distinguish a plausible idea from an observation. Instead of correcting every answer immediately, she arranged experiments that allowed each group to test its assumptions and compare the results with another group's notes. We began to see explanations as claims we could improve, rather than rules to memorize. The same routine also changed the way we approached difficulties outside class. When I missed an important deadline for a club event, I considered how our plan had gone wrong and invited the other members to suggest alternatives. I was more willing to take responsibility because the teacher had shown us that errors could be discussed openly. The lessons mattered both for our understanding of science and for our confidence in making difficult decisions.";
  const estimate = provisionalReviewScore(input(`${opening} ${passage}`, 5), writing);
  assert.ok(Number.isInteger(estimate) && estimate >= 8 && estimate <= 11);
  assert.equal(estimate, provisionalReviewScore(input(`${opening} ${passage}`, 15), writing));
  assert.ok(estimate > provisionalReviewScore(input(`${opening} ${"teacher ".repeat(200)}`), writing));
});

test("a short partial translation gets a small estimate based on the supplied text", () => {
  const partial = provisionalReviewScore(input("China respects teachers."), translation);
  const longer = provisionalReviewScore(input("China has a tradition of respecting teachers. Teachers' Day falls on September 10, when students show their gratitude. Teachers pass on knowledge and help young people gain confidence and learn to think independently. This respect for education still plays an important role in schools and communities."), translation);
  assert.ok(Number.isInteger(partial) && partial > 0);
  assert.ok(longer > partial && longer <= 11);
});
