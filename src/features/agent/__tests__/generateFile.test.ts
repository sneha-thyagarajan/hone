import 'fake-indexeddb/auto'
import { vi, beforeEach, describe, expect, it } from 'vitest'
import { LlmError, type LlmClient, type GenerateJsonRequest } from '@/ai/provider'
import { db } from '@/db'
import { createFolder } from '@/features/folders/folderActions'
import { createFile } from '@/features/files/fileActions'
import { generateFile } from '../generateFile'
import { QuizSchema } from '../schemas'

// ─── Fake client ──────────────────────────────────────────────────────────────

const FAKE_QUIZ    = { questions: [{ question: '?', options: ['A','B','C','D'], answerIndex: 0, explanation: '…' }] }
const FAKE_CARDS   = { cards: [{ front: 'Heap', back: 'A complete binary tree satisfying the heap property.' }] }
const FAKE_CONTENT = { content: '## Core Concepts\n\nA heap is a complete binary tree stored as an array where every parent satisfies the heap property relative to its children. Max-heaps have the root as the maximum. Min-heaps have the root as the minimum element.' }
const FAKE_CANDIDATES = [FAKE_QUIZ, FAKE_CARDS, FAKE_CONTENT]

function makeFakeClient(): LlmClient {
  return {
    capabilities: { maxContextTokens: 8192, structuredOutput: false },
    async generateJson<T>(req: GenerateJsonRequest<T>) {
      for (const c of FAKE_CANDIDATES) {
        const r = req.schema.safeParse(c)
        if (r.success) return { data: r.data }
      }
      throw new LlmError('bad-json', 'No matching sample')
    },
    async checkHealth() { return { ok: true, model: 'fake', latencyMs: 0 } },
  }
}

// Mock buildClientFromSettings so tests don't need a real provider configured
vi.mock('@/ai/clientFactory', () => ({
  buildClientFromSettings: vi.fn().mockResolvedValue(makeFakeClient()),
}))

// ─── Setup ────────────────────────────────────────────────────────────────────

let folderId: number
let sourceId: number

beforeEach(async () => {
  await db.folders.clear()
  await db.files.clear()
  await db.chunks.clear()
  folderId = await createFolder({ name: 'Data Structures', kind: 'theory' })
  sourceId = await createFile({ folderId, type: 'note', name: 'Heaps', content: '# Heaps\n\nA heap is a complete binary tree.' })
})

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('generateFile', () => {
  it('saves a quiz file with sources and valid content', async () => {
    const f = await generateFile('quiz', [sourceId], { count: 10, difficulty: 'medium' })
    expect(f.type).toBe('quiz')
    expect(f.folderId).toBe(folderId)
    expect(f.name).toBe('Quiz · Data Structures')
    expect(f.meta).toMatchObject({ sources: [sourceId] })
    expect(() => QuizSchema.parse(JSON.parse(f.content!))).not.toThrow()
  })

  it('saves markdown content for cheat sheets', async () => {
    const f = await generateFile('cheatsheet', [sourceId], { density: 'compact' })
    expect(f.type).toBe('cheatsheet')
    expect(typeof f.content).toBe('string')
    expect(f.content!.length).toBeGreaterThan(0)
  })

  it('numbers the name when generating the same type again', async () => {
    await generateFile('quiz', [sourceId], { count: 5, difficulty: 'easy' })
    const second = await generateFile('quiz', [sourceId], { count: 5, difficulty: 'easy' })
    expect(second.name).toBe('Quiz · Data Structures (2)')
  })

  it('persists the file so it appears in the AI-made tab count', async () => {
    await generateFile('flashcards', [sourceId], { count: 20, focus: 'terms' })
    const aiFiles = (await db.files.where({ folderId }).toArray()).filter(
      (f) => f.type === 'flashcards' || f.type === 'quiz' || f.type === 'ai_notes' || f.type === 'cheatsheet',
    )
    expect(aiFiles).toHaveLength(1)
  })

  it('rejects when told to simulate an error (dev switch)', async () => {
    await expect(
      generateFile('quiz', [sourceId], { count: 10, difficulty: 'medium' }, { simulateError: true }),
    ).rejects.toThrow(/simulated/i)
  })

  // ─── Upload source loading ────────────────────────────────────────────────

  it('loads text from db.chunks for upload files', async () => {
    const uploadId = await createFile({
      folderId,
      type: 'upload',
      name: 'Lecture.pdf',
      meta: { parsedAt: Date.now(), pageCount: 2, chunkCount: 2 },
    })
    await db.chunks.bulkAdd([
      { fileId: uploadId, source: 'Lecture.pdf', page: 1, text: 'Heap data structure fundamentals.' },
      { fileId: uploadId, source: 'Lecture.pdf', page: 2, text: 'Priority queue implementation details.' },
    ])

    const f = await generateFile('quiz', [uploadId], { count: 5, difficulty: 'easy' })
    expect(f.type).toBe('quiz')
    expect(f.meta).toMatchObject({ sources: [uploadId] })
  })

  it('throws when an upload has a parseError', async () => {
    const uploadId = await createFile({
      folderId,
      type: 'upload',
      name: 'Broken.pdf',
      meta: { parseError: 'Failed to decode PDF stream' },
    })

    await expect(generateFile('quiz', [uploadId], {})).rejects.toThrow(/could not be parsed/i)
  })

  it('throws when an upload has no chunks and no parseError', async () => {
    const uploadId = await createFile({
      folderId,
      type: 'upload',
      name: 'Empty.pdf',
      meta: { parsedAt: Date.now(), pageCount: 1, chunkCount: 0 },
    })
    // No chunks inserted

    await expect(generateFile('quiz', [uploadId], {})).rejects.toThrow(/no readable text/i)
  })

  it('throws when an upload has parsedAt not set (still processing)', async () => {
    const uploadId = await createFile({
      folderId,
      type: 'upload',
      name: 'Processing.pdf',
      meta: {}, // no parsedAt, no parseError
    })

    await expect(generateFile('quiz', [uploadId], {})).rejects.toThrow(/still being processed/i)
  })
})
