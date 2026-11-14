import 'fake-indexeddb/auto'
import { describe, expect, it } from 'vitest'
import { LlmError, type LlmClient, type GenerateJsonRequest } from '@/ai/provider'
import { runMapReduce } from '../mapReducePipeline'
import type { GenerationPlan, TopicBatch, ChunkSourceRef } from '../generationPlanner'
import type { Section } from '../generateFile'
import type { AiType } from '../types'

// ─── Helpers ──────────────────────────────────────────────────────────────────

const BASE_CAPS = { maxContextTokens: 8192, structuredOutput: false }

const SECTION: Section = { fileId: 1, fileName: 'test.md', text: 'Content about heaps.' }
const REF: ChunkSourceRef = { fileId: 1, fileName: 'test.md', topicName: 'Heaps' }

function makePlan(
  batches: TopicBatch[],
  type: AiType = 'quiz',
  totalRequested = 5,
): GenerationPlan {
  return {
    batches,
    totalRequested,
    type,
    options: type === 'quiz' ? { count: totalRequested, difficulty: 'easy' }
      : type === 'flashcards' ? { count: totalRequested, focus: 'terms' }
      : type === 'cheatsheet' ? { density: 'compact' }
      : { length: 'standard' },
    hasTopicIntelligence: true,
    topicExtractionFailed: false,
  }
}

function makeBatch(topicName: string, count = 2, sections = [SECTION]): TopicBatch {
  return { topicName, subtopics: [], sections, allocatedCount: count, sourceRefs: [REF] }
}

// Creates an LlmClient that returns a preset response for each call in sequence.
function makeQueuedClient(responses: unknown[]): LlmClient {
  const queue = [...responses]
  return {
    capabilities: BASE_CAPS,
    async generateJson<T>(req: GenerateJsonRequest<T>) {
      if (req.signal?.aborted) throw new LlmError('aborted', 'Aborted')
      if (queue.length === 0) throw new LlmError('bad-json', 'Queue exhausted')
      const candidate = queue.shift()!
      const result = req.schema.safeParse(candidate)
      if (!result.success) throw new LlmError('bad-json', 'Schema mismatch')
      return { data: result.data }
    },
    async checkHealth() { return { ok: true, model: 'test', latencyMs: 0 } },
  }
}

function makeErrorClient(): LlmClient {
  return {
    capabilities: BASE_CAPS,
    async generateJson<T>(_req: GenerateJsonRequest<T>) {
      throw new LlmError('unreachable', 'Simulated failure')
    },
    async checkHealth() {
      return { ok: false, step: 'reachable' as const, error: 'Simulated', hint: '' }
    },
  }
}

function makeAbortingClient(delayMs = 50): LlmClient {
  return {
    capabilities: BASE_CAPS,
    async generateJson<T>(req: GenerateJsonRequest<T>) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, delayMs)
        req.signal?.addEventListener('abort', () => {
          clearTimeout(t)
          reject(new LlmError('aborted', 'Aborted'))
        })
      })
      throw new LlmError('bad-json', 'Should not reach here')
    },
    async checkHealth() { return { ok: true, model: 'test', latencyMs: 0 } },
  }
}

// ─── Quiz tests ───────────────────────────────────────────────────────────────

describe('runMapReduce — quiz', () => {
  it('returns valid quiz JSON for a single batch', async () => {
    const response = { questions: [
      { question: 'Q1?', options: ['A', 'B', 'C', 'D'], answerIndex: 0, explanation: 'E1' },
      { question: 'Q2?', options: ['A', 'B', 'C', 'D'], answerIndex: 1, explanation: 'E2' },
    ]}
    const client = makeQueuedClient([response])
    const plan = makePlan([makeBatch('Heaps', 2)], 'quiz', 2)
    const result = await runMapReduce(plan, client)

    expect(result.status).toBe('ready')
    expect(result.completedBatches).toBe(1)
    expect(result.failedBatches).toBe(0)
    const parsed = JSON.parse(result.content) as { questions: unknown[] }
    expect(parsed.questions).toHaveLength(2)
  })

  it('merges questions from multiple batches', async () => {
    const r1 = { questions: [
      { question: 'Q1?', options: ['A','B','C','D'], answerIndex: 0, explanation: 'E1' },
    ]}
    const r2 = { questions: [
      { question: 'Q2?', options: ['A','B','C','D'], answerIndex: 1, explanation: 'E2' },
      { question: 'Q3?', options: ['A','B','C','D'], answerIndex: 2, explanation: 'E3' },
    ]}
    const client = makeQueuedClient([r1, r2])
    const plan = makePlan(
      [makeBatch('Heaps', 1), makeBatch('Sorting', 2)],
      'quiz',
      3,
    )
    const result = await runMapReduce(plan, client)

    const parsed = JSON.parse(result.content) as { questions: unknown[] }
    expect(parsed.questions).toHaveLength(3)
    expect(result.completedBatches).toBe(2)
  })

  it('deduplicates questions with the same normalized text', async () => {
    const q = { question: 'What is a heap?', options: ['A','B','C','D'], answerIndex: 0, explanation: 'E' }
    const r1 = { questions: [q] }
    const r2 = { questions: [
      { question: 'What is a heap?', options: ['A','B','C','D'], answerIndex: 0, explanation: 'dup' },
      { question: 'What is sorting?', options: ['A','B','C','D'], answerIndex: 1, explanation: 'E2' },
    ]}
    const client = makeQueuedClient([r1, r2])
    const plan = makePlan(
      [makeBatch('T1', 1), makeBatch('T2', 2)],
      'quiz',
      3,
    )
    const result = await runMapReduce(plan, client)

    const parsed = JSON.parse(result.content) as { questions: { question: string }[] }
    expect(parsed.questions).toHaveLength(2)
  })

  it('trims to exact totalRequested', async () => {
    const response = { questions: [
      { question: 'Q1?', options: ['A','B','C','D'], answerIndex: 0, explanation: 'E1' },
      { question: 'Q2?', options: ['A','B','C','D'], answerIndex: 1, explanation: 'E2' },
      { question: 'Q3?', options: ['A','B','C','D'], answerIndex: 2, explanation: 'E3' },
    ]}
    const client = makeQueuedClient([response])
    const plan = makePlan([makeBatch('Heaps', 3)], 'quiz', 2)
    const result = await runMapReduce(plan, client)

    const parsed = JSON.parse(result.content) as { questions: unknown[] }
    expect(parsed.questions).toHaveLength(2)
  })

  it('marks status partial when one of three batches fails', async () => {
    const response = { questions: [
      { question: 'Q1?', options: ['A','B','C','D'], answerIndex: 0, explanation: 'E1' },
    ]}
    // First batch ok, second batch ok, third fails (client errors)
    const mixed = makeQueuedClient([response, response])
    let callCount = 0
    const failOnThird: LlmClient = {
      capabilities: BASE_CAPS,
      async generateJson<T>(req: GenerateJsonRequest<T>) {
        callCount++
        if (callCount === 3) throw new LlmError('unreachable', 'Third batch failure')
        return mixed.generateJson(req)
      },
      async checkHealth() { return { ok: true, model: 'test', latencyMs: 0 } },
    }

    const plan = makePlan(
      [makeBatch('A', 1), makeBatch('B', 1), makeBatch('C', 1)],
      'quiz',
      3,
    )
    const result = await runMapReduce(plan, failOnThird)
    expect(result.failedBatches).toBe(1)
    expect(result.completedBatches).toBe(2)
    expect(result.status).toBe('partial')
  })

  it('returns empty quiz and partial status when all batches fail', async () => {
    const plan = makePlan([makeBatch('T', 5)], 'quiz', 5)
    const result = await runMapReduce(plan, makeErrorClient())

    const parsed = JSON.parse(result.content) as { questions: unknown[] }
    expect(parsed.questions).toHaveLength(0)
    expect(result.status).toBe('partial')
    expect(result.failedBatches).toBe(1)
  })

  it('throws AbortError when signal fires mid-pipeline', async () => {
    const controller = new AbortController()
    const plan = makePlan([makeBatch('Heaps', 2)], 'quiz', 2)
    controller.abort()

    await expect(
      runMapReduce(plan, makeAbortingClient(), { signal: controller.signal }),
    ).rejects.toThrow(/aborted/i)
  })

  it('returns empty content and partial status for empty batches list', async () => {
    const plan = makePlan([], 'quiz', 5)
    const result = await runMapReduce(plan, makeErrorClient())
    expect(result.totalBatches).toBe(0)
    expect(result.status).toBe('partial')
    const parsed = JSON.parse(result.content) as { questions: unknown[] }
    expect(parsed.questions).toHaveLength(0)
  })
})

// ─── Flashcards tests ──────────────────────────────────────────────────────────

describe('runMapReduce — flashcards', () => {
  it('returns valid flashcards JSON', async () => {
    const response = { cards: [
      { front: 'Heap', back: 'A complete binary tree.' },
      { front: 'Max-heap', back: 'Root is maximum.' },
    ]}
    const client = makeQueuedClient([response])
    const plan = makePlan([makeBatch('Heaps', 2)], 'flashcards', 2)
    const result = await runMapReduce(plan, client)

    const parsed = JSON.parse(result.content) as { cards: unknown[] }
    expect(parsed.cards).toHaveLength(2)
    expect(result.status).toBe('ready')
  })

  it('deduplicates cards by normalized front text', async () => {
    const r1 = { cards: [{ front: 'Max-heap', back: 'Root is max.' }] }
    const r2 = { cards: [
      { front: 'Max-heap', back: 'Duplicate.' },
      { front: 'Min-heap', back: 'Root is min.' },
    ]}
    const client = makeQueuedClient([r1, r2])
    const plan = makePlan(
      [makeBatch('T1', 1), makeBatch('T2', 2)],
      'flashcards',
      3,
    )
    const result = await runMapReduce(plan, client)

    const parsed = JSON.parse(result.content) as { cards: { front: string }[] }
    expect(parsed.cards).toHaveLength(2)
  })
})

// ─── Notes / cheatsheet tests ─────────────────────────────────────────────────

describe('runMapReduce — notes', () => {
  it('returns markdown string for a single batch', async () => {
    const response = { content: '## Heaps\n\nA heap is a complete binary tree stored as an array where every parent satisfies the heap property relative to its children. Max-heaps keep the maximum at the root.' }
    const client = makeQueuedClient([response])
    const plan = makePlan([makeBatch('Heaps', 0)], 'ai_notes', 0)
    const result = await runMapReduce(plan, client)

    expect(typeof result.content).toBe('string')
    expect(result.content).toContain('Heaps')
    expect(result.status).toBe('ready')
  })

  it('concatenates sections from multiple topic batches', async () => {
    const r1 = { content: '## Heaps\n\nA heap is a complete binary tree stored as an array where every parent satisfies the heap property relative to its children.' }
    const r2 = { content: '## Sorting\n\nSorting algorithms arrange elements in a specific order. Common algorithms include quicksort, mergesort, heapsort, and insertion sort. Time complexity varies per algorithm.' }
    const client = makeQueuedClient([r1, r2])
    const plan = makePlan(
      [makeBatch('Heaps', 0), makeBatch('Sorting', 0)],
      'ai_notes',
      0,
    )
    const result = await runMapReduce(plan, client)

    expect(result.content).toContain('Heaps')
    expect(result.content).toContain('Sorting')
    expect(result.completedBatches).toBe(2)
  })

  it('marks status partial when notes content is empty', async () => {
    const plan = makePlan([makeBatch('T', 0)], 'ai_notes', 0)
    const result = await runMapReduce(plan, makeErrorClient())
    expect(result.status).toBe('partial')
  })
})

// ─── hasTopicIntelligence propagation ────────────────────────────────────────

describe('runMapReduce — metadata', () => {
  it('propagates hasTopicIntelligence from plan', async () => {
    const response = { questions: [
      { question: 'Q?', options: ['A','B','C','D'], answerIndex: 0, explanation: 'E' },
    ]}
    const client = makeQueuedClient([response])
    const plan: GenerationPlan = {
      ...makePlan([makeBatch('T', 1)], 'quiz', 1),
      hasTopicIntelligence: false,
    }
    const result = await runMapReduce(plan, client)
    expect(result.hasTopicIntelligence).toBe(false)
  })

  it('calls onBatchComplete after each batch', async () => {
    const response = { questions: [
      { question: 'Q?', options: ['A','B','C','D'], answerIndex: 0, explanation: 'E' },
    ]}
    const client = makeQueuedClient([response, response])
    const plan = makePlan(
      [makeBatch('T1', 1), makeBatch('T2', 1)],
      'quiz',
      2,
    )

    const calls: [number, number][] = []
    await runMapReduce(plan, client, {
      onBatchComplete: (done, total) => calls.push([done, total]),
    })

    expect(calls).toEqual([[1, 2], [2, 2]])
  })

  it('calls onCombining before the reduce phase', async () => {
    const response = { questions: [
      { question: 'Q?', options: ['A','B','C','D'], answerIndex: 0, explanation: 'E' },
    ]}
    const client = makeQueuedClient([response])
    const plan = makePlan([makeBatch('T', 1)], 'quiz', 1)

    let combiningCalled = false
    await runMapReduce(plan, client, { onCombining: () => { combiningCalled = true } })
    expect(combiningCalled).toBe(true)
  })

  it('result always has a qualityReport', async () => {
    const response = { questions: [
      { question: 'Q?', options: ['A','B','C','D'], answerIndex: 0, explanation: 'E' },
    ]}
    const client = makeQueuedClient([response])
    const plan = makePlan([makeBatch('T', 1)], 'quiz', 1)
    const result = await runMapReduce(plan, client)
    expect(result.qualityReport).toBeDefined()
    expect(typeof result.qualityReport.totalItems).toBe('number')
    expect(typeof result.qualityReport.llmValidated).toBe('boolean')
  })
})

// ─── Retry tests ──────────────────────────────────────────────────────────────

describe('runMapReduce — retry', () => {
  it('retries a failed batch — retriedBatches is 1 on success', async () => {
    const response = { questions: [
      { question: 'Q?', options: ['A','B','C','D'], answerIndex: 0, explanation: 'E' },
    ]}
    let callCount = 0
    // First call fails, second succeeds
    const retryClient: LlmClient = {
      capabilities: BASE_CAPS,
      async generateJson<T>(req: GenerateJsonRequest<T>) {
        callCount++
        if (callCount === 1) throw new LlmError('unreachable', 'First attempt failure')
        const result = req.schema.safeParse(response)
        if (!result.success) throw new LlmError('bad-json', 'Schema mismatch')
        return { data: result.data }
      },
      async checkHealth() { return { ok: true, model: 'test', latencyMs: 0 } },
    }

    const plan = makePlan([makeBatch('T', 1)], 'quiz', 1)
    const result = await runMapReduce(plan, retryClient)
    expect(result.retriedBatches).toBe(1)
    expect(result.failedBatches).toBe(0)
    expect(result.status).toBe('ready')
    const parsed = JSON.parse(result.content) as { questions: unknown[] }
    expect(parsed.questions).toHaveLength(1)
  })

  it('both attempts fail — retriedBatches=1, failedBatches=1, status=partial', async () => {
    const plan = makePlan([makeBatch('T', 1)], 'quiz', 1)
    const result = await runMapReduce(plan, makeErrorClient())
    expect(result.retriedBatches).toBe(1)
    expect(result.failedBatches).toBe(1)
    expect(result.status).toBe('partial')
  })
})
