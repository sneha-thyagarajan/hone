import { z } from 'zod'

/**
 * Schemas for AI-generated quiz, flashcards, and markdown content.
 *
 * z.preprocess normalises common alternative key names that Ollama models tend to
 * produce instead of the key names specified in the prompt.
 *
 * Quiz and flashcard schemas filter out individual malformed items rather than
 * failing the whole parse, but require at least one valid item to remain.
 */

// ─── Quiz ─────────────────────────────────────────────────────────────────────

const QuizItem = z.object({
  question: z.string().min(1),
  options: z.array(z.string().min(1)).length(4),
  answerIndex: z.number().int().min(0).max(3),
  explanation: z.string().min(1),
})

type QuizItemType = z.infer<typeof QuizItem>

export const QuizSchema = z.preprocess((v) => {
  if (typeof v !== 'object' || v === null) return v
  const obj = v as Record<string, unknown>
  if (!obj.questions) {
    const alt = obj.quiz ?? obj.quiz_questions ?? obj.data ?? obj.items
    if (Array.isArray(alt)) return { questions: alt }
  }
  return v
}, z.object({
  questions: z.array(z.unknown())
    .transform((items): QuizItemType[] => {
      const valid: QuizItemType[] = []
      for (const item of items) {
        const r = QuizItem.safeParse(item)
        if (r.success) valid.push(r.data)
      }
      return valid
    })
    .refine((qs) => qs.length > 0, {
      message: 'Response contained no valid quiz questions (each needs exactly 4 options and answerIndex 0–3)',
    }),
}))

// ─── Flashcards ───────────────────────────────────────────────────────────────

const CardItem = z.object({
  front: z.string().min(1),
  back: z.string().min(1),
})

type CardItemType = z.infer<typeof CardItem>

export const FlashcardsSchema = z.preprocess((v) => {
  if (typeof v !== 'object' || v === null) return v
  const obj = v as Record<string, unknown>
  if (!obj.cards) {
    const alt = obj.flashcards ?? obj.card_list ?? obj.data ?? obj.items
    if (Array.isArray(alt)) return { cards: alt }
    if (Array.isArray(v)) return { cards: v }
  }
  return v
}, z.object({
  cards: z.array(z.unknown())
    .transform((items): CardItemType[] => {
      const valid: CardItemType[] = []
      for (const item of items) {
        const r = CardItem.safeParse(item)
        if (r.success) valid.push(r.data)
      }
      return valid
    })
    .refine((cs) => cs.length > 0, {
      message: 'Response contained no valid flashcards',
    }),
}))

// ─── Markdown content ─────────────────────────────────────────────────────────

/** Schema for ai_notes and cheatsheet — model wraps Markdown in a JSON envelope. */
export const MarkdownContentSchema = z.preprocess((v) => {
  if (typeof v !== 'object' || v === null) return v
  const obj = v as Record<string, unknown>
  if (!obj.content) {
    const alt = obj.markdown ?? obj.text ?? obj.notes ?? obj.cheatsheet ?? obj.output
    if (typeof alt === 'string') return { content: alt }
  }
  return v
}, z.object({ content: z.string().min(1) }))

export type Quiz = z.infer<typeof QuizSchema>
export type Flashcards = z.infer<typeof FlashcardsSchema>
export type MarkdownContent = z.infer<typeof MarkdownContentSchema>

/** Individual item types extracted from the collection schemas. */
export type QuizQuestion = z.infer<typeof QuizSchema>['questions'][number]
export type FlashcardCard = z.infer<typeof FlashcardsSchema>['cards'][number]
