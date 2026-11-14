import { describe, expect, it } from 'vitest'
import { QuizSchema, FlashcardsSchema, MarkdownContentSchema } from '../schemas'

// ─── QuizSchema ───────────────────────────────────────────────────────────────

describe('QuizSchema', () => {
  const validQuestion = {
    question: 'What is a heap?',
    options: ['A tree', 'A graph', 'A linked list', 'A hash table'],
    answerIndex: 0,
    explanation: 'A heap is a complete binary tree.',
  }

  it('accepts a valid quiz with 4-option questions', () => {
    const result = QuizSchema.safeParse({ questions: [validQuestion] })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.questions).toHaveLength(1)
      expect(result.data.questions[0].options).toHaveLength(4)
    }
  })

  it('filters out questions with fewer than 4 options', () => {
    const bad = { ...validQuestion, options: ['A', 'B', 'C'] }
    const result = QuizSchema.safeParse({ questions: [validQuestion, bad] })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.questions).toHaveLength(1)
  })

  it('filters out questions with more than 4 options', () => {
    const bad = { ...validQuestion, options: ['A', 'B', 'C', 'D', 'E'] }
    const result = QuizSchema.safeParse({ questions: [validQuestion, bad] })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.questions).toHaveLength(1)
  })

  it('filters out questions with answerIndex out of 0–3', () => {
    const bad4 = { ...validQuestion, answerIndex: 4 }
    const badNeg = { ...validQuestion, answerIndex: -1 }
    const result = QuizSchema.safeParse({ questions: [validQuestion, bad4, badNeg] })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.questions).toHaveLength(1)
  })

  it('fails when all questions are invalid', () => {
    const bad = { ...validQuestion, options: ['A', 'B'] } // only 2 options
    const result = QuizSchema.safeParse({ questions: [bad] })
    expect(result.success).toBe(false)
  })

  it('normalises alternative top-level keys', () => {
    const result = QuizSchema.safeParse({ quiz: [validQuestion] })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.questions).toHaveLength(1)
  })

  it('fails for an empty questions array', () => {
    const result = QuizSchema.safeParse({ questions: [] })
    expect(result.success).toBe(false)
  })
})

// ─── FlashcardsSchema ─────────────────────────────────────────────────────────

describe('FlashcardsSchema', () => {
  const validCard = { front: 'What is a heap?', back: 'A complete binary tree with heap order.' }

  it('accepts valid flashcards', () => {
    const result = FlashcardsSchema.safeParse({ cards: [validCard] })
    expect(result.success).toBe(true)
  })

  it('filters out cards with empty front or back', () => {
    const emptyFront = { front: '', back: 'Something' }
    const emptyBack  = { front: 'Something', back: '' }
    const result = FlashcardsSchema.safeParse({ cards: [validCard, emptyFront, emptyBack] })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.cards).toHaveLength(1)
  })

  it('fails when all cards are invalid', () => {
    const result = FlashcardsSchema.safeParse({ cards: [{ front: '', back: '' }] })
    expect(result.success).toBe(false)
  })

  it('normalises array at root level', () => {
    const result = FlashcardsSchema.safeParse([validCard])
    expect(result.success).toBe(true)
  })

  it('normalises alternative top-level keys', () => {
    const result = FlashcardsSchema.safeParse({ flashcards: [validCard] })
    expect(result.success).toBe(true)
  })
})

// ─── MarkdownContentSchema ────────────────────────────────────────────────────

describe('MarkdownContentSchema', () => {
  it('accepts { content: "..." }', () => {
    const result = MarkdownContentSchema.safeParse({ content: '# Heading\n\nBody text.' })
    expect(result.success).toBe(true)
  })

  it('normalises { markdown: "..." }', () => {
    const result = MarkdownContentSchema.safeParse({ markdown: '# Heading' })
    expect(result.success).toBe(true)
    if (result.success) expect(result.data.content).toBe('# Heading')
  })

  it('fails for empty content', () => {
    const result = MarkdownContentSchema.safeParse({ content: '' })
    expect(result.success).toBe(false)
  })
})
