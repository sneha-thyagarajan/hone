import { describe, expect, it } from 'vitest'
import { LlmError, type LlmClient, type GenerateJsonRequest } from '@/ai/provider'
import { generateContent, type Section } from '../generateFile'

// ─── Inline test double ───────────────────────────────────────────────────────

const FAKE_QUIZ     = { questions: [{ question: '?', options: ['A','B','C','D'], answerIndex: 0, explanation: '…' }] }
const FAKE_CARDS    = { cards: [{ front: 'Q', back: 'A' }] }
const FAKE_CONTENT  = { content: '# Notes\n\nSome content.' }
const FAKE_CANDIDATES = [FAKE_QUIZ, FAKE_CARDS, FAKE_CONTENT]

function makeFakeClient(opts: { delayMs?: number; error?: boolean } = {}): LlmClient {
  return {
    capabilities: { maxContextTokens: 8192, structuredOutput: false },
    async generateJson<T>(req: GenerateJsonRequest<T>) {
      if (req.signal?.aborted) throw new LlmError('aborted', 'Aborted')
      if (opts.delayMs) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, opts.delayMs)
          req.signal?.addEventListener('abort', () => {
            clearTimeout(t)
            reject(new LlmError('aborted', 'Aborted'))
          })
        })
      }
      if (opts.error) throw new LlmError('unreachable', 'Fake unreachable error')
      for (const c of FAKE_CANDIDATES) {
        const r = req.schema.safeParse(c)
        if (r.success) return { data: r.data }
      }
      throw new LlmError('bad-json', 'No matching sample')
    },
    async checkHealth() { return { ok: true, model: 'fake', latencyMs: 0 } },
  }
}

// ─── Fixtures ─────────────────────────────────────────────────────────────────

import { z } from 'zod'

const QuizSchema = z.object({
  questions: z.array(
    z.object({
      question: z.string(),
      options: z.array(z.string()).min(2),
      answerIndex: z.number().int().min(0),
      explanation: z.string(),
    }),
  ).min(1),
})

const FlashcardsSchema = z.object({
  cards: z.array(z.object({ front: z.string(), back: z.string() })).min(1),
})

const sections: Section[] = [
  { fileId: 1, fileName: 'Heaps.md', text: '# Heaps\n\nA heap is a complete binary tree.' },
]

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('generateContent', () => {
  it('returns valid quiz JSON', async () => {
    const result = await generateContent('quiz', sections, { count: 5, difficulty: 'easy' }, makeFakeClient())
    expect(() => QuizSchema.parse(JSON.parse(result.content))).not.toThrow()
  })

  it('returns valid flashcards JSON', async () => {
    const result = await generateContent('flashcards', sections, { count: 10, focus: 'terms' }, makeFakeClient())
    expect(() => FlashcardsSchema.parse(JSON.parse(result.content))).not.toThrow()
  })

  it('returns a markdown string for ai_notes', async () => {
    const result = await generateContent('ai_notes', sections, { length: 'standard' }, makeFakeClient())
    expect(typeof result.content).toBe('string')
    expect(result.content.startsWith('#')).toBe(true)
  })

  it('returns a markdown string for cheatsheet', async () => {
    const result = await generateContent('cheatsheet', sections, { density: 'compact' }, makeFakeClient())
    expect(typeof result.content).toBe('string')
    expect(result.content.length).toBeGreaterThan(0)
  })

  it('throws when simulateError hook is set', async () => {
    await expect(
      generateContent('quiz', sections, {}, makeFakeClient(), { simulateError: true }),
    ).rejects.toThrow(/simulated/i)
  })

  it('throws when the client itself errors', async () => {
    await expect(
      generateContent('quiz', sections, {}, makeFakeClient({ error: true })),
    ).rejects.toThrow(/unreachable/i)
  })

  it('throws for empty sections', async () => {
    await expect(
      generateContent('quiz', [], {}, makeFakeClient()),
    ).rejects.toThrow(/no readable text/i)
  })

  it('throws when AbortSignal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(
      generateContent('quiz', sections, {}, makeFakeClient(), { signal: controller.signal }),
    ).rejects.toThrow(/aborted/i)
  })

  it('throws when AbortSignal fires during the call', async () => {
    const slowClient = makeFakeClient({ delayMs: 300 })
    const controller = new AbortController()
    const promise = generateContent('quiz', sections, {}, slowClient, { signal: controller.signal })
    controller.abort()
    await expect(promise).rejects.toThrow(/aborted/i)
  })
})
