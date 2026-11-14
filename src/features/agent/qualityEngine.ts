import { z } from 'zod'
import type { LlmClient } from '@/ai/provider'
import { LlmError } from '@/ai/provider'
import type { QualityIssue, QualityReport } from '@/db/types'
import { QuizSchema, FlashcardsSchema, type QuizQuestion, type FlashcardCard } from './schemas'
import type { GenerationPlan, BatchMapResult } from './generationPlanner'
import type { AiType } from './types'
import { selectSectionsToFit } from '@/ai/tokenEstimator'

// ─── Public types ─────────────────────────────────────────────────────────────

export interface QualityEngineOptions {
  llmClient?: LlmClient
  signal?: AbortSignal
}

export interface QualityResult {
  content: string
  qualityReport: QualityReport
}

export interface QuizEvaluation {
  questions: QuizQuestion[]
  issues: QualityIssue[]
  duplicateCount: number
  reviewItems: number
  invalidItems: number
  sourceGrounded: number
}

export interface FlashcardEvaluation {
  cards: FlashcardCard[]
  issues: QualityIssue[]
  duplicateCount: number
  reviewItems: number
  invalidItems: number
  sourceGrounded: number
}

export interface MarkdownEvaluation {
  content: string
  issues: QualityIssue[]
  reviewItems: number
  invalidItems: number
  sourceGrounded: number
}

export interface CoverageEvaluation {
  topicsMissingCoverage: string[]
  issues: QualityIssue[]
}

// ─── Text helpers ─────────────────────────────────────────────────────────────

/** Lowercase, strip punctuation, split into words of length ≥ 2. */
export function normalizeWords(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2)
}

/** Jaccard similarity on two word arrays (treats them as sets). */
export function jaccardSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 0
  const setA = new Set(a)
  const setB = new Set(b)
  let intersection = 0
  for (const w of setA) {
    if (setB.has(w)) intersection++
  }
  const union = new Set([...setA, ...setB]).size
  return union === 0 ? 0 : intersection / union
}

function makeIssue(
  code: QualityIssue['code'],
  severity: QualityIssue['severity'],
  message: string,
  extra?: Partial<Pick<QualityIssue, 'itemIndex' | 'topicName' | 'validationSource'>>,
): QualityIssue {
  return {
    code,
    severity,
    validationSource: extra?.validationSource ?? 'deterministic',
    itemIndex: extra?.itemIndex,
    topicName: extra?.topicName,
    message,
  }
}

// ─── Source-grounding heuristic ───────────────────────────────────────────────

/** Return true if ≥1 word of length ≥5 from itemText appears in sectionText. */
function isKeywordGrounded(itemText: string, sectionText: string): boolean {
  const sectionNorm = sectionText.toLowerCase()
  const keywords = normalizeWords(itemText).filter((w) => w.length >= 5)
  return keywords.some((kw) => sectionNorm.includes(kw))
}

/** Find sections for a given batch topicName from the plan. */
function sectionsForTopic(topicName: string, plan: GenerationPlan): string {
  const batch = plan.batches.find((b) => b.topicName === topicName)
  return batch ? batch.sections.map((s) => s.text).join(' ') : ''
}

// ─── Quiz evaluation ──────────────────────────────────────────────────────────

export function evaluateQuizItems(
  questions: QuizQuestion[],
  plan: GenerationPlan,
  batchResults: BatchMapResult[],
): QuizEvaluation {
  const issues: QualityIssue[] = []
  let duplicateCount = 0
  let reviewItems = 0
  let invalidItems = 0
  let sourceGrounded = 0

  // Track which batch each question came from (by order of batchResults)
  // Questions arrive in reduce order: all from batch0, then batch1, etc.
  const batchForQuestion: BatchMapResult[] = []
  let qIdx = 0
  for (const r of batchResults) {
    if (r.failed || !r.questions) continue
    for (let i = 0; i < r.questions.length; i++) {
      batchForQuestion[qIdx++] = r
    }
  }

  // ── Structural + source-grounding pass ───────────────────────────────────
  const structurallyValid: boolean[] = []
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]
    let invalid = false

    // answerIndex range
    if (q.answerIndex < 0 || q.answerIndex > 3 || q.answerIndex >= q.options.length) {
      issues.push(makeIssue('structural', 'error', `Question ${i}: answerIndex ${q.answerIndex} is out of range`, { itemIndex: i }))
      invalid = true
    }

    // Options count and non-empty
    if (q.options.length !== 4 || q.options.some((o) => !o.trim())) {
      issues.push(makeIssue('structural', 'error', `Question ${i}: must have exactly 4 non-empty options`, { itemIndex: i }))
      invalid = true
    }

    if (!invalid) {
      // Trivial-content check
      if (q.question.length < 10) {
        issues.push(makeIssue('trivial-content', 'warning', `Question ${i}: question text is very short (<10 chars)`, { itemIndex: i }))
        reviewItems++
      }
      if (q.explanation.length < 10) {
        issues.push(makeIssue('trivial-content', 'warning', `Question ${i}: explanation text is very short (<10 chars)`, { itemIndex: i }))
        reviewItems++
      }

      // Source grounding heuristic
      const batch = batchForQuestion[i]
      if (batch) {
        const sourceText = sectionsForTopic(batch.topicName, plan)
        if (sourceText && isKeywordGrounded(q.question, sourceText)) {
          sourceGrounded++
        }
        if (batch.sourceRefs.length === 0) {
          // Emit no-source once per batch, not per question
        }
      }
    }

    structurallyValid.push(!invalid)
    if (invalid) invalidItems++
  }

  // ── no-source per batch ───────────────────────────────────────────────────
  for (const r of batchResults) {
    if (r.failed) continue
    if (r.sourceRefs.length === 0) {
      issues.push(makeIssue('no-source', 'warning', `Batch "${r.topicName}": no source references attached`, { topicName: r.topicName }))
    }
  }

  // ── Near-duplicate detection ──────────────────────────────────────────────
  const wordSets = questions.map((q) => normalizeWords(q.question))
  const nearDupOf: (number | null)[] = questions.map(() => null)
  for (let i = 0; i < questions.length; i++) {
    if (!structurallyValid[i]) continue
    for (let j = i + 1; j < questions.length; j++) {
      if (!structurallyValid[j] || nearDupOf[j] !== null) continue
      const sim = jaccardSimilarity(wordSets[i], wordSets[j])
      if (sim >= 0.7) {
        nearDupOf[j] = i
        duplicateCount++
        issues.push(makeIssue('near-duplicate', 'warning',
          `Question ${j} is similar to question ${i} (Jaccard ${sim.toFixed(2)})`,
          { itemIndex: j }))
        reviewItems++
      }
    }
  }

  // ── Filter error items ────────────────────────────────────────────────────
  const filtered = questions.filter((_, i) => structurallyValid[i])

  return { questions: filtered, issues, duplicateCount, reviewItems, invalidItems, sourceGrounded }
}

// ─── Flashcard evaluation ──────────────────────────────────────────────────────

export function evaluateFlashcardItems(
  cards: FlashcardCard[],
  plan: GenerationPlan,
  batchResults: BatchMapResult[],
): FlashcardEvaluation {
  const issues: QualityIssue[] = []
  let duplicateCount = 0
  let reviewItems = 0
  let invalidItems = 0
  let sourceGrounded = 0

  const batchForCard: BatchMapResult[] = []
  let cIdx = 0
  for (const r of batchResults) {
    if (r.failed || !r.cards) continue
    for (let i = 0; i < r.cards.length; i++) {
      batchForCard[cIdx++] = r
    }
  }

  const structurallyValid: boolean[] = []
  for (let i = 0; i < cards.length; i++) {
    const c = cards[i]
    let invalid = false

    if (c.front.trim().length < 3) {
      issues.push(makeIssue('structural', 'error', `Card ${i}: front text is too short (<3 chars)`, { itemIndex: i }))
      invalid = true
    }
    if (c.back.trim().length < 5) {
      issues.push(makeIssue('structural', 'error', `Card ${i}: back text is too short (<5 chars)`, { itemIndex: i }))
      invalid = true
    }

    if (!invalid) {
      const backWords = c.back.trim().split(/\s+/).filter(Boolean)
      if (backWords.length <= 3) {
        issues.push(makeIssue('trivial-content', 'warning', `Card ${i}: back has only ${backWords.length} word(s)`, { itemIndex: i }))
        reviewItems++
      }

      const batch = batchForCard[i]
      if (batch) {
        const sourceText = sectionsForTopic(batch.topicName, plan)
        if (sourceText && isKeywordGrounded(c.front, sourceText)) {
          sourceGrounded++
        }
      }
    }

    structurallyValid.push(!invalid)
    if (invalid) invalidItems++
  }

  // no-source per batch
  for (const r of batchResults) {
    if (r.failed) continue
    if (r.sourceRefs.length === 0) {
      issues.push(makeIssue('no-source', 'warning', `Batch "${r.topicName}": no source references attached`, { topicName: r.topicName }))
    }
  }

  // Near-duplicate detection
  const wordSets = cards.map((c) => normalizeWords(c.front))
  const nearDupOf: (number | null)[] = cards.map(() => null)
  for (let i = 0; i < cards.length; i++) {
    if (!structurallyValid[i]) continue
    for (let j = i + 1; j < cards.length; j++) {
      if (!structurallyValid[j] || nearDupOf[j] !== null) continue
      const sim = jaccardSimilarity(wordSets[i], wordSets[j])
      if (sim >= 0.7) {
        nearDupOf[j] = i
        duplicateCount++
        issues.push(makeIssue('near-duplicate', 'warning',
          `Card ${j} front is similar to card ${i} (Jaccard ${sim.toFixed(2)})`,
          { itemIndex: j }))
        reviewItems++
      }
    }
  }

  const filtered = cards.filter((_, i) => structurallyValid[i])
  return { cards: filtered, issues, duplicateCount, reviewItems, invalidItems, sourceGrounded }
}

// ─── Markdown evaluation ──────────────────────────────────────────────────────

export function evaluateMarkdownContent(
  content: string,
  type: AiType,
  plan: GenerationPlan,
  batchResults: BatchMapResult[],
): MarkdownEvaluation {
  const issues: QualityIssue[] = []
  let reviewItems = 0
  let invalidItems = 0
  let sourceGrounded = 0

  // Strip code fences before checking for placeholder text (avoid false positives)
  const contentWithoutFences = content.replace(/```[\s\S]*?```/g, '')

  // Structural: must have at least one ## heading
  if (!content.includes('## ')) {
    issues.push(makeIssue('missing-structure', 'error', 'Content has no ## headings'))
    invalidItems++
    return { content: '', issues, reviewItems, invalidItems, sourceGrounded }
  }

  // Word count
  const wordCount = content.split(/\s+/).filter(Boolean).length
  if (wordCount < 30) {
    issues.push(makeIssue('trivial-content', 'error', `Content has only ${wordCount} words (minimum 30)`))
    invalidItems++
    return { content: '', issues, reviewItems, invalidItems, sourceGrounded }
  }

  // Placeholder text
  if (/\bTODO\b|\bFIXME\b|\[\.\.\.\]/.test(contentWithoutFences)) {
    issues.push(makeIssue('placeholder', 'warning', 'Content contains placeholder text (TODO/FIXME/[...])'))
    reviewItems++
  }

  // Cheatsheet-specific structural check
  if (type === 'cheatsheet') {
    const hasList = /^[\-\*] /m.test(content)
    const hasTable = /\|/.test(content)
    const hasFence = content.includes('```')
    if (!hasList && !hasTable && !hasFence) {
      issues.push(makeIssue('missing-structure', 'warning', 'Cheatsheet has no lists, tables, or code blocks'))
      reviewItems++
    }
  }

  // Source grounding: check if any significant word from first heading appears in source text
  const firstHeadingMatch = content.match(/##\s+(.+)/)
  if (firstHeadingMatch) {
    const allSourceText = batchResults
      .filter((r) => !r.failed)
      .flatMap((r) => {
        const batch = plan.batches.find((b) => b.topicName === r.topicName)
        return batch ? batch.sections.map((s) => s.text) : []
      })
      .join(' ')
    if (allSourceText && isKeywordGrounded(firstHeadingMatch[1], allSourceText)) {
      sourceGrounded++
    }
  }

  // no-source per batch
  for (const r of batchResults) {
    if (r.failed) continue
    if (r.sourceRefs.length === 0) {
      issues.push(makeIssue('no-source', 'warning', `Batch "${r.topicName}": no source references attached`, { topicName: r.topicName }))
    }
  }

  return { content, issues, reviewItems, invalidItems, sourceGrounded }
}

// ─── Coverage evaluation ──────────────────────────────────────────────────────

export function evaluateCoverage(
  plan: GenerationPlan,
  batchResults: BatchMapResult[],
): CoverageEvaluation {
  const issues: QualityIssue[] = []
  const topicsMissingCoverage: string[] = []

  if (plan.type !== 'quiz' && plan.type !== 'flashcards') {
    return { topicsMissingCoverage, issues }
  }

  const itemCounts: number[] = []
  let totalItems = 0

  for (const r of batchResults) {
    const count = r.failed ? 0 : (r.questions?.length ?? r.cards?.length ?? 0)
    itemCounts.push(count)
    totalItems += count

    // Topic gap: allocated but nothing generated
    const batch = plan.batches.find((b) => b.topicName === r.topicName)
    if (batch && batch.allocatedCount > 0 && count === 0) {
      topicsMissingCoverage.push(r.topicName)
      issues.push(makeIssue('topic-gap', 'warning',
        `Topic "${r.topicName}" had ${batch.allocatedCount} allocated items but 0 were generated`,
        { topicName: r.topicName }))
    }
  }

  // Coverage imbalance: one topic > 60% when ≥ 3 topics
  if (batchResults.length >= 3 && totalItems > 0) {
    for (let i = 0; i < batchResults.length; i++) {
      const share = itemCounts[i] / totalItems
      if (share > 0.6) {
        issues.push(makeIssue('coverage-imbalance', 'warning',
          `Topic "${batchResults[i].topicName}" received ${Math.round(share * 100)}% of all items`,
          { topicName: batchResults[i].topicName }))
      }
    }
  }

  return { topicsMissingCoverage, issues }
}

// ─── LLM-assisted quiz validation ─────────────────────────────────────────────

const QuizValidationSchema = z.object({
  results: z.array(z.object({
    questionIndex: z.number().int().min(0),
    verdict: z.enum(['correct', 'uncertain', 'incorrect']),
    reasoning: z.string().min(1),
  })).min(1),
})

async function runLlmQuizValidation(
  plan: GenerationPlan,
  batchResults: BatchMapResult[],
  client: LlmClient,
  signal?: AbortSignal,
): Promise<{ issues: QualityIssue[]; validated: boolean }> {
  const issues: QualityIssue[] = []
  let validated = false

  for (const batch of plan.batches) {
    if (signal?.aborted) break
    const result = batchResults.find((r) => r.topicName === batch.topicName)
    if (!result || result.failed || !result.questions || result.questions.length === 0) continue

    // Find the global indices of this batch's questions
    let startIndex = 0
    for (const r of batchResults) {
      if (r.topicName === batch.topicName) break
      if (!r.failed && r.questions) startIndex += r.questions.length
    }

    const fittedSections = selectSectionsToFit(
      batch.sections,
      client.capabilities,
      Math.max(200, result.questions.length * 80),
    )
    if (fittedSections.length === 0) continue

    const sourceText = fittedSections.map((s) => s.text).join('\n\n')
    const questionList = result.questions
      .map((q, localIdx) => {
        const letter = ['A', 'B', 'C', 'D']
        const optStr = q.options.map((o, i) => `${letter[i]}) ${o}`).join(', ')
        return `${startIndex + localIdx}. ${q.question}\n   Options: ${optStr}\n   Marked answer: ${letter[q.answerIndex]} (index ${q.answerIndex})\n   Explanation: ${q.explanation}`
      })
      .join('\n\n')

    const system = [
      'You are a quiz quality reviewer. Verify quiz questions against the provided source material.',
      'Return ONLY a single valid JSON object — no markdown fences, no prose.',
      'Structure: { "results": [{ "questionIndex": N, "verdict": "correct"|"uncertain"|"incorrect", "reasoning": "..." }] }',
    ].join('\n')

    const user = [
      'Source material:',
      sourceText,
      '',
      'Questions to verify (indices are global):',
      questionList,
      '',
      'For each question, check if the marked answer is supported by the source material.',
      'Use "uncertain" when the source material is ambiguous or does not clearly address the question.',
    ].join('\n')

    try {
      const { data } = await client.generateJson({
        system,
        user,
        schema: QuizValidationSchema,
        maxOutputTokens: Math.max(300, result.questions.length * 80),
        signal,
      })

      validated = true
      for (const r of data.results) {
        if (r.verdict === 'correct') continue
        const code: QualityIssue['code'] = r.verdict === 'incorrect' ? 'structural' : 'trivial-content'
        issues.push({
          code,
          severity: 'warning',
          validationSource: 'llm-assisted',
          itemIndex: r.questionIndex,
          topicName: batch.topicName,
          message: `Question ${r.questionIndex}: LLM verdict "${r.verdict}" — ${r.reasoning}`,
        })
      }
    } catch (err) {
      if (
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof LlmError && err.type === 'aborted')
      ) {
        break
      }
      // Validation LLM call failed — silently skip (don't fail the generation)
    }
  }

  return { issues, validated }
}

// ─── Main entry point ──────────────────────────────────────────────────────────

export async function evaluateContent(
  type: AiType,
  content: string,
  plan: GenerationPlan,
  batchResults: BatchMapResult[],
  options: QualityEngineOptions = {},
): Promise<QualityResult> {
  let filteredContent = content
  let allIssues: QualityIssue[] = []
  let totalItems = 0
  let invalidItems = 0
  let reviewItems = 0
  let duplicateCount = 0
  let sourceGrounded = 0
  let llmValidated = false

  if (type === 'quiz') {
    let questions: QuizQuestion[] = []
    try {
      questions = (QuizSchema.parse(JSON.parse(content))).questions
    } catch {
      // Content already failed Zod — treat as empty
    }
    totalItems = questions.length

    const eval_ = evaluateQuizItems(questions, plan, batchResults)
    allIssues.push(...eval_.issues)
    duplicateCount = eval_.duplicateCount
    reviewItems = eval_.reviewItems
    invalidItems = eval_.invalidItems
    sourceGrounded = eval_.sourceGrounded

    // LLM-assisted validation for quiz
    if (options.llmClient && eval_.questions.length > 0) {
      try {
        const { issues: llmIssues, validated } = await runLlmQuizValidation(
          plan, batchResults, options.llmClient, options.signal,
        )
        allIssues.push(...llmIssues)
        if (llmIssues.length > 0) {
          reviewItems += llmIssues.length
        }
        llmValidated = validated
      } catch {
        // LLM validation failed entirely — proceed without it
      }
    }

    filteredContent = JSON.stringify({ questions: eval_.questions })
  } else if (type === 'flashcards') {
    let cards: FlashcardCard[] = []
    try {
      cards = (FlashcardsSchema.parse(JSON.parse(content))).cards
    } catch {
      // empty
    }
    totalItems = cards.length

    const eval_ = evaluateFlashcardItems(cards, plan, batchResults)
    allIssues.push(...eval_.issues)
    duplicateCount = eval_.duplicateCount
    reviewItems = eval_.reviewItems
    invalidItems = eval_.invalidItems
    sourceGrounded = eval_.sourceGrounded

    filteredContent = JSON.stringify({ cards: eval_.cards })
  } else {
    // ai_notes, cheatsheet
    totalItems = 1

    const eval_ = evaluateMarkdownContent(content, type, plan, batchResults)
    allIssues.push(...eval_.issues)
    reviewItems = eval_.reviewItems
    invalidItems = eval_.invalidItems
    sourceGrounded = eval_.sourceGrounded
    filteredContent = eval_.content
  }

  // Coverage evaluation
  const cov = evaluateCoverage(plan, batchResults)
  allIssues.push(...cov.issues)

  // Warning issues that weren't already counted via invalidItems/reviewItems
  // (coverage issues don't have an itemIndex)
  const coverageWarnings = cov.issues.length
  reviewItems += coverageWarnings

  const validatedItems = totalItems - invalidItems - (reviewItems - coverageWarnings)

  const qualityReport: QualityReport = {
    totalItems,
    validatedItems: Math.max(0, validatedItems),
    reviewItems,
    invalidItems,
    duplicateCount,
    topicsMissingCoverage: cov.topicsMissingCoverage,
    sourceGrounded,
    llmValidated,
    issues: allIssues,
  }

  return { content: filteredContent, qualityReport }
}
