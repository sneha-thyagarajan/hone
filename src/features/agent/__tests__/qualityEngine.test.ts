import { describe, expect, it } from 'vitest'
import { MockLlmClient } from '@/ai/mock'
import {
  normalizeWords,
  jaccardSimilarity,
  evaluateQuizItems,
  evaluateFlashcardItems,
  evaluateMarkdownContent,
  evaluateCoverage,
  evaluateContent,
} from '../qualityEngine'
import type { GenerationPlan, BatchMapResult, ChunkSourceRef } from '../generationPlanner'

// ─── Helpers ──────────────────────────────────────────────────────────────────

const SECTION = { fileId: 1, fileName: 'test.md', text: 'heap is a binary tree structure used in computer science' }
const REF: ChunkSourceRef = { fileId: 1, fileName: 'test.md', topicName: 'Heaps' }

function makeQuestion(
  overrides: Partial<{ question: string; options: string[]; answerIndex: number; explanation: string }> = {},
) {
  return {
    question: 'What is a heap?',
    options: ['A tree', 'A list', 'A stack', 'A queue'],
    answerIndex: 0,
    explanation: 'A heap is a tree-based data structure.',
    ...overrides,
  }
}

function makeCard(overrides: Partial<{ front: string; back: string }> = {}) {
  return {
    front: 'Max-heap',
    back: 'Root is the maximum element in the tree.',
    ...overrides,
  }
}

function makePlan(type: GenerationPlan['type'] = 'quiz', topicName = 'Heaps', allocatedCount = 2): GenerationPlan {
  return {
    type,
    totalRequested: allocatedCount,
    options: type === 'quiz' ? { count: allocatedCount, difficulty: 'easy' }
      : type === 'flashcards' ? { count: allocatedCount, focus: 'terms' }
      : type === 'cheatsheet' ? { density: 'compact' }
      : { length: 'standard' },
    hasTopicIntelligence: true,
    topicExtractionFailed: false,
    batches: [
      { topicName, subtopics: [], sections: [SECTION], allocatedCount, sourceRefs: [REF] },
    ],
  }
}

function makeBatchResult(
  topicName = 'Heaps',
  overrides: Partial<BatchMapResult> = {},
): BatchMapResult {
  return {
    topicName,
    failed: false,
    allocatedCount: 2,
    sourceRefs: [REF],
    ...overrides,
  }
}

// ─── normalizeWords ───────────────────────────────────────────────────────────

describe('normalizeWords', () => {
  it('lowercases and strips punctuation', () => {
    expect(normalizeWords('Hello, World!')).toEqual(['hello', 'world'])
  })

  it('filters out single-character words', () => {
    const result = normalizeWords('a is b')
    expect(result).not.toContain('a')
    expect(result).not.toContain('b')
    expect(result).toContain('is')
  })

  it('returns empty array for empty string', () => {
    expect(normalizeWords('')).toEqual([])
  })
})

// ─── jaccardSimilarity ────────────────────────────────────────────────────────

describe('jaccardSimilarity', () => {
  it('returns 0 for empty arrays', () => {
    expect(jaccardSimilarity([], [])).toBe(0)
  })

  it('returns 1.0 for identical word sets', () => {
    expect(jaccardSimilarity(['a', 'b'], ['a', 'b'])).toBe(1.0)
  })

  it('returns 0.0 for disjoint sets', () => {
    expect(jaccardSimilarity(['a', 'b'], ['c', 'd'])).toBe(0.0)
  })

  it('returns 0.5 for half-overlapping sets', () => {
    expect(jaccardSimilarity(['a', 'b', 'c'], ['a', 'b', 'd'])).toBeCloseTo(0.5)
  })
})

// ─── evaluateQuizItems ────────────────────────────────────────────────────────

describe('evaluateQuizItems', () => {
  it('valid questions pass with no issues', () => {
    const questions = [makeQuestion(), makeQuestion({ question: 'What is sorting?' })]
    const plan = makePlan('quiz', 'Heaps', 2)
    const batchResults = [makeBatchResult('Heaps', { questions })]
    const result = evaluateQuizItems(questions, plan, batchResults)
    expect(result.issues.filter((i) => i.severity === 'error')).toHaveLength(0)
    expect(result.invalidItems).toBe(0)
    expect(result.questions).toHaveLength(2)
  })

  it('answerIndex = 4 is an error — item removed', () => {
    const questions = [makeQuestion({ answerIndex: 4 })]
    const plan = makePlan()
    const batchResults = [makeBatchResult('Heaps', { questions })]
    const result = evaluateQuizItems(questions, plan, batchResults)
    expect(result.invalidItems).toBe(1)
    expect(result.questions).toHaveLength(0)
    expect(result.issues.some((i) => i.code === 'structural' && i.severity === 'error')).toBe(true)
  })

  it('short question (<10 chars) is a warning — item kept', () => {
    const questions = [makeQuestion({ question: 'Short?' })]
    const plan = makePlan()
    const batchResults = [makeBatchResult('Heaps', { questions })]
    const result = evaluateQuizItems(questions, plan, batchResults)
    expect(result.invalidItems).toBe(0)
    expect(result.questions).toHaveLength(1)
    expect(result.issues.some((i) => i.code === 'trivial-content')).toBe(true)
  })

  it('two identical questions produce one near-duplicate warning', () => {
    const q = makeQuestion()
    const questions = [q, { ...q }]
    const plan = makePlan('quiz', 'Heaps', 2)
    const batchResults = [makeBatchResult('Heaps', { questions })]
    const result = evaluateQuizItems(questions, plan, batchResults)
    expect(result.duplicateCount).toBe(1)
    expect(result.issues.some((i) => i.code === 'near-duplicate')).toBe(true)
  })

  it('two questions with Jaccard = 0.75 trigger near-duplicate', () => {
    const q1 = makeQuestion({ question: 'What is a binary heap structure?' })
    const q2 = makeQuestion({ question: 'What is a binary heap structure tree?' })
    const questions = [q1, q2]
    const plan = makePlan()
    const batchResults = [makeBatchResult('Heaps', { questions })]
    const result = evaluateQuizItems(questions, plan, batchResults)
    expect(result.issues.some((i) => i.code === 'near-duplicate')).toBe(true)
  })

  it('two questions with low Jaccard similarity do not trigger near-duplicate', () => {
    const q1 = makeQuestion({ question: 'What is heap sort algorithm?' })
    const q2 = makeQuestion({ question: 'Define bubble sort implementation details.' })
    const questions = [q1, q2]
    const plan = makePlan()
    const batchResults = [makeBatchResult('Heaps', { questions })]
    const result = evaluateQuizItems(questions, plan, batchResults)
    expect(result.issues.filter((i) => i.code === 'near-duplicate')).toHaveLength(0)
  })

  it('empty sourceRefs on batch produces no-source warning', () => {
    const questions = [makeQuestion()]
    const plan = makePlan()
    const batchResults = [makeBatchResult('Heaps', { questions, sourceRefs: [] })]
    const result = evaluateQuizItems(questions, plan, batchResults)
    expect(result.issues.some((i) => i.code === 'no-source')).toBe(true)
  })

  it('counts sourceGrounded when keyword appears in source text', () => {
    // SECTION.text contains "heap" which is ≥5 chars and appears in the question
    const questions = [makeQuestion({ question: 'What is a heap data structure?' })]
    const plan = makePlan()
    const batchResults = [makeBatchResult('Heaps', { questions })]
    const result = evaluateQuizItems(questions, plan, batchResults)
    expect(result.sourceGrounded).toBeGreaterThan(0)
  })
})

// ─── evaluateFlashcardItems ────────────────────────────────────────────────────

describe('evaluateFlashcardItems', () => {
  it('card with front length 1 is an error — removed', () => {
    const cards = [makeCard({ front: 'X' })]
    const plan = makePlan('flashcards')
    const batchResults = [makeBatchResult('Heaps', { cards })]
    const result = evaluateFlashcardItems(cards, plan, batchResults)
    expect(result.invalidItems).toBe(1)
    expect(result.cards).toHaveLength(0)
  })

  it('card with 2-word back is a trivial-content warning — kept', () => {
    const cards = [makeCard({ back: 'Tree root' })]
    const plan = makePlan('flashcards')
    const batchResults = [makeBatchResult('Heaps', { cards })]
    const result = evaluateFlashcardItems(cards, plan, batchResults)
    expect(result.invalidItems).toBe(0)
    expect(result.cards).toHaveLength(1)
    expect(result.issues.some((i) => i.code === 'trivial-content')).toBe(true)
  })

  it('two cards with similar fronts trigger near-duplicate warning', () => {
    // 4 words in common out of 5 total → Jaccard = 4/5 = 0.8 > 0.7
    const c1 = makeCard({ front: 'Max heap binary tree' })
    const c2 = makeCard({ front: 'Max heap binary tree structure', back: 'Different back sentence.' })
    const cards = [c1, c2]
    const plan = makePlan('flashcards', 'Heaps', 2)
    const batchResults = [makeBatchResult('Heaps', { cards })]
    const result = evaluateFlashcardItems(cards, plan, batchResults)
    expect(result.issues.some((i) => i.code === 'near-duplicate')).toBe(true)
    expect(result.duplicateCount).toBe(1)
  })
})

// ─── evaluateMarkdownContent ──────────────────────────────────────────────────

describe('evaluateMarkdownContent', () => {
  it('notes with ## heading and ≥30 words pass', () => {
    const content = '## Heaps\n\n' + 'A heap is a complete binary tree satisfying the heap property. '.repeat(5)
    const plan = makePlan('ai_notes')
    const batchResults = [makeBatchResult('Heaps')]
    const result = evaluateMarkdownContent(content, 'ai_notes', plan, batchResults)
    expect(result.invalidItems).toBe(0)
    expect(result.issues.filter((i) => i.severity === 'error')).toHaveLength(0)
  })

  it('notes without ## heading are a missing-structure error', () => {
    const content = 'No heading here. Just plain text.'
    const plan = makePlan('ai_notes')
    const batchResults = [makeBatchResult('Heaps')]
    const result = evaluateMarkdownContent(content, 'ai_notes', plan, batchResults)
    expect(result.issues.some((i) => i.code === 'missing-structure' && i.severity === 'error')).toBe(true)
    expect(result.content).toBe('')
  })

  it('content with TODO is a placeholder warning', () => {
    const content = '## Heaps\n\n' + 'TODO: fill in details about heaps here and there. '.repeat(5)
    const plan = makePlan('ai_notes')
    const batchResults = [makeBatchResult('Heaps')]
    const result = evaluateMarkdownContent(content, 'ai_notes', plan, batchResults)
    expect(result.issues.some((i) => i.code === 'placeholder')).toBe(true)
    expect(result.invalidItems).toBe(0)
  })

  it('cheatsheet without list/table/fence triggers missing-structure warning', () => {
    // Long enough to pass word count but no list/table/fence — triggers structure warning
    const content = '## Summary\n\n' + 'This cheatsheet has only plain prose text without any lists or tables or code blocks here. '.repeat(3)
    const plan = makePlan('cheatsheet')
    const batchResults = [makeBatchResult('Heaps')]
    const result = evaluateMarkdownContent(content, 'cheatsheet', plan, batchResults)
    expect(result.issues.some((i) => i.code === 'missing-structure' && i.severity === 'warning')).toBe(true)
    expect(result.invalidItems).toBe(0)
  })

  it('cheatsheet with a list passes the structure check', () => {
    const content = '## Summary\n\n- Item one here\n- Item two here\n- Item three here\n\nMore prose text follows here.'
    const plan = makePlan('cheatsheet')
    const batchResults = [makeBatchResult('Heaps')]
    const result = evaluateMarkdownContent(content, 'cheatsheet', plan, batchResults)
    expect(result.issues.filter((i) => i.code === 'missing-structure' && i.severity === 'warning')).toHaveLength(0)
  })
})

// ─── evaluateCoverage ─────────────────────────────────────────────────────────

describe('evaluateCoverage', () => {
  it('topic with allocatedCount=5 and failed batch appears in topicsMissingCoverage', () => {
    const plan: GenerationPlan = {
      type: 'quiz',
      totalRequested: 5,
      options: { count: 5, difficulty: 'easy' },
      hasTopicIntelligence: true,
      topicExtractionFailed: false,
      batches: [
        { topicName: 'Heaps', subtopics: [], sections: [SECTION], allocatedCount: 5, sourceRefs: [REF] },
      ],
    }
    const batchResults: BatchMapResult[] = [
      { topicName: 'Heaps', failed: true, allocatedCount: 5, sourceRefs: [], error: 'fail' },
    ]
    const result = evaluateCoverage(plan, batchResults)
    expect(result.topicsMissingCoverage).toContain('Heaps')
    expect(result.issues.some((i) => i.code === 'topic-gap')).toBe(true)
  })

  it('one topic with 8/10 items in 3-topic plan triggers coverage-imbalance', () => {
    const plan: GenerationPlan = {
      type: 'quiz',
      totalRequested: 10,
      options: { count: 10, difficulty: 'easy' },
      hasTopicIntelligence: true,
      topicExtractionFailed: false,
      batches: [
        { topicName: 'A', subtopics: [], sections: [SECTION], allocatedCount: 8, sourceRefs: [] },
        { topicName: 'B', subtopics: [], sections: [SECTION], allocatedCount: 1, sourceRefs: [] },
        { topicName: 'C', subtopics: [], sections: [SECTION], allocatedCount: 1, sourceRefs: [] },
      ],
    }
    const makeQ = () => makeQuestion()
    const batchResults: BatchMapResult[] = [
      { topicName: 'A', failed: false, allocatedCount: 8, sourceRefs: [], questions: Array(8).fill(makeQ()) },
      { topicName: 'B', failed: false, allocatedCount: 1, sourceRefs: [], questions: [makeQ()] },
      { topicName: 'C', failed: false, allocatedCount: 1, sourceRefs: [], questions: [makeQ()] },
    ]
    const result = evaluateCoverage(plan, batchResults)
    expect(result.issues.some((i) => i.code === 'coverage-imbalance')).toBe(true)
  })

  it('two-topic plan does not trigger coverage-imbalance', () => {
    const plan: GenerationPlan = {
      type: 'quiz',
      totalRequested: 4,
      options: { count: 4, difficulty: 'easy' },
      hasTopicIntelligence: true,
      topicExtractionFailed: false,
      batches: [
        { topicName: 'A', subtopics: [], sections: [SECTION], allocatedCount: 3, sourceRefs: [] },
        { topicName: 'B', subtopics: [], sections: [SECTION], allocatedCount: 1, sourceRefs: [] },
      ],
    }
    const batchResults: BatchMapResult[] = [
      { topicName: 'A', failed: false, allocatedCount: 3, sourceRefs: [], questions: Array(3).fill(makeQuestion()) },
      { topicName: 'B', failed: false, allocatedCount: 1, sourceRefs: [], questions: [makeQuestion()] },
    ]
    const result = evaluateCoverage(plan, batchResults)
    expect(result.issues.filter((i) => i.code === 'coverage-imbalance')).toHaveLength(0)
  })
})

// ─── evaluateContent — LLM-assisted ──────────────────────────────────────────

describe('evaluateContent — LLM-assisted quiz validation', () => {
  it('with no llmClient, llmValidated is false and no llm issues', async () => {
    const q = makeQuestion()
    const plan = makePlan('quiz', 'Heaps', 1)
    const batchResults: BatchMapResult[] = [
      makeBatchResult('Heaps', { questions: [q] }),
    ]
    const content = JSON.stringify({ questions: [q] })
    const result = await evaluateContent('quiz', content, plan, batchResults, {})
    expect(result.qualityReport.llmValidated).toBe(false)
    expect(result.qualityReport.issues.filter((i) => i.validationSource === 'llm-assisted')).toHaveLength(0)
  })

  it('LLM returning incorrect verdict adds an llm-assisted warning', async () => {
    const q = makeQuestion()
    const plan = makePlan('quiz', 'Heaps', 1)
    const batchResults: BatchMapResult[] = [
      makeBatchResult('Heaps', { questions: [q] }),
    ]
    const content = JSON.stringify({ questions: [q] })

    const llmResponse = {
      results: [{ questionIndex: 0, verdict: 'incorrect', reasoning: 'Answer A is wrong.' }],
    }
    const llmClient = new MockLlmClient({ fixedResponse: llmResponse })
    const result = await evaluateContent('quiz', content, plan, batchResults, { llmClient })
    expect(result.qualityReport.llmValidated).toBe(true)
    expect(result.qualityReport.issues.some((i) => i.validationSource === 'llm-assisted')).toBe(true)
  })

  it('LLM call failure leaves llmValidated false and deterministic results intact', async () => {
    const q = makeQuestion()
    const plan = makePlan('quiz', 'Heaps', 1)
    const batchResults: BatchMapResult[] = [
      makeBatchResult('Heaps', { questions: [q] }),
    ]
    const content = JSON.stringify({ questions: [q] })

    const failingClient = new MockLlmClient({ simulateError: true, errorType: 'unreachable' })
    const result = await evaluateContent('quiz', content, plan, batchResults, { llmClient: failingClient })
    expect(result.qualityReport.llmValidated).toBe(false)
    expect(result.qualityReport.totalItems).toBe(1)
  })

  it('flashcard evaluation is not LLM-validated even when llmClient provided', async () => {
    const c = makeCard()
    const plan = makePlan('flashcards', 'Heaps', 1)
    const batchResults: BatchMapResult[] = [
      makeBatchResult('Heaps', { cards: [c] }),
    ]
    const content = JSON.stringify({ cards: [c] })
    const llmClient = new MockLlmClient()
    const result = await evaluateContent('flashcards', content, plan, batchResults, { llmClient })
    expect(result.qualityReport.llmValidated).toBe(false)
  })
})
