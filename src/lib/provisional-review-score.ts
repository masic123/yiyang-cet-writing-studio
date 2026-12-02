import { assessedWordCount, matchedPrescribedOpening, type EssayInput, type Question } from "./types";

const functionWords = new Set(`a an and are as at be been being but by can could did do does for from had has have he her here him his how i if in into is it its may me might more most must my no not of on or our she should so some than that the their them then there these they this those through to too us was we were what when where which who will with would you your`.split(/\s+/));

const englishWords = (text: string) => text.toLowerCase().match(/\b(?:[a-z]{2,}(?:['’-][a-z]+)*|[ai])\b/g) ?? [];

/** A local estimate of response evidence. It cannot verify meaning, accuracy or grammar. */
export function provisionalReviewScore(input: EssayInput, question: Question): number {
  const opening = question.task === "writing" ? matchedPrescribedOpening(input.essay, question) : "";
  const body = input.essay.trimStart().slice(opening.length);
  const words = englishWords(body);
  if (!words.length) return 0;

  const distinct = new Set(words);
  const uniqueFunctionWords = [...distinct].filter(word => functionWords.has(word)).length;
  const substantiveTypes = distinct.size - uniqueFunctionWords;
  if (!substantiveTypes) return 1;

  let expectedWords: number;
  if (question.task === "writing") {
    const minimum = question.wordLimit?.min ?? (question.examType === "CET6" ? 150 : 120);
    expectedWords = Math.max(1, minimum - assessedWordCount(opening, question));
  } else {
    const hanCharacters = question.sourceText.match(/\p{Script=Han}/gu)?.length ?? 0;
    // The source length gives a rough scale for short partial attempts, not a count of translated ideas.
    expectedWords = Math.max(8, Math.ceil(hanCharacters / 2) + englishWords(question.sourceText).length);
  }

  // Repetition and unconnected word lists cannot earn a higher estimate from length alone.
  const responseAmount = words.length / expectedWords;
  const substantiveVariety = substantiveTypes / Math.ceil(expectedWords / 4);
  const varietyAfterRepetition = distinct.size / (words.length * 0.3);
  const functionWordRange = (uniqueFunctionWords + 1) / Math.min(5, Math.ceil(expectedWords / 10));
  const evidence = Math.min(1, responseAmount, substantiveVariety, varietyAfterRepetition, functionWordRange);
  return 2 + Math.floor(9 * evidence);
}
