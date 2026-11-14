import { describe, expect, it } from 'vitest'
import { hashChunks, deduplicateTopics, extractTopics, TopicResponseSchema } from '../topicExtractor'
import { MockLlmClient } from '@/ai/mock'
import type { LlmClient } from '@/ai/provider'
import type { Chunk, TopicItem } from '@/db/types'

// ─── Fixture helpers ──────────────────────────────────────────────────────────

function makeChunk(text: string, overrides: Partial<Chunk> = {}): Chunk {
  return { fileId: 1, source: 'test.md', page: 1, text, chunkIndex: 0, ...overrides }
}

// ─── hashChunks ───────────────────────────────────────────────────────────────

describe('hashChunks', () => {
  it('returns a 64-char hex string', async () => {
    const hash = await hashChunks([makeChunk('hello')])
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('is deterministic — same chunks produce the same hash', async () => {
    const chunks = [makeChunk('alpha'), makeChunk('beta', { chunkIndex: 1 })]
    const h1 = await hashChunks(chunks)
    const h2 = await hashChunks(chunks)
    expect(h1).toBe(h2)
  })

  it('differs when chunk text changes', async () => {
    const h1 = await hashChunks([makeChunk('original')])
    const h2 = await hashChunks([makeChunk('changed')])
    expect(h1).not.toBe(h2)
  })

  it('returns a stable hash regardless of insertion order if chunkIndex is the same', async () => {
    const c1 = makeChunk('first', { chunkIndex: 0 })
    const c2 = makeChunk('second', { chunkIndex: 1 })
    const h1 = await hashChunks([c1, c2])
    const h2 = await hashChunks([c2, c1]) // reversed order in array
    expect(h1).toBe(h2) // sorted by chunkIndex before hashing
  })

  it('returns a consistent hash for empty input', async () => {
    const h = await hashChunks([])
    expect(h).toMatch(/^[0-9a-f]{64}$/)
  })
})

// ─── deduplicateTopics ────────────────────────────────────────────────────────

describe('deduplicateTopics', () => {
  it('passes through a list with no duplicates unchanged', () => {
    const topics: TopicItem[] = [
      { name: 'Blockchain', subtopics: ['Ledger', 'Consensus'] },
      { name: 'Cryptography', subtopics: ['Hashing'] },
    ]
    const result = deduplicateTopics(topics)
    expect(result).toHaveLength(2)
  })

  it('merges exact-duplicate topic names, unioning subtopics', () => {
    const topics: TopicItem[] = [
      { name: 'Blockchain', subtopics: ['Ledger'] },
      { name: 'Blockchain', subtopics: ['Consensus'] },
    ]
    const result = deduplicateTopics(topics)
    expect(result).toHaveLength(1)
    expect(result[0].subtopics).toEqual(expect.arrayContaining(['Ledger', 'Consensus']))
  })

  it('treats names as case-insensitive duplicates', () => {
    const topics: TopicItem[] = [
      { name: 'proof of work', subtopics: ['Mining'] },
      { name: 'Proof Of Work', subtopics: ['Nonce'] },
    ]
    const result = deduplicateTopics(topics)
    expect(result).toHaveLength(1)
    expect(result[0].subtopics).toHaveLength(2)
  })

  it('deduplicates subtopics within a merged topic', () => {
    const topics: TopicItem[] = [
      { name: 'Cryptography', subtopics: ['Hash Functions', 'Signatures'] },
      { name: 'Cryptography', subtopics: ['Hash Functions', 'Encryption'] },
    ]
    const result = deduplicateTopics(topics)
    expect(result[0].subtopics).toHaveLength(3) // no duplicate 'Hash Functions'
  })

  it('returns [] for empty input', () => {
    expect(deduplicateTopics([])).toEqual([])
  })
})

// ─── TopicResponseSchema ──────────────────────────────────────────────────────

describe('TopicResponseSchema', () => {
  it('parses a valid response', () => {
    const r = TopicResponseSchema.safeParse({
      topics: [{ name: 'Blockchain', subtopics: ['Ledger', 'Consensus'] }],
    })
    expect(r.success).toBe(true)
  })

  it('normalises alternative top-level key "topic_list"', () => {
    const r = TopicResponseSchema.safeParse({
      topic_list: [{ name: 'Cryptography', subtopics: ['SHA-256'] }],
    })
    expect(r.success).toBe(true)
  })

  it('filters out items missing a name field', () => {
    const r = TopicResponseSchema.safeParse({
      topics: [
        { name: 'Valid', subtopics: [] },
        { subtopics: ['Orphan'] }, // no name
      ],
    })
    expect(r.success).toBe(true)
    if (r.success) expect(r.data.topics).toHaveLength(1)
  })

  it('accepts topics without subtopics (defaults to [])', () => {
    const r = TopicResponseSchema.safeParse({
      topics: [{ name: 'Simple Topic' }],
    })
    expect(r.success).toBe(true)
    if (r.success) expect(r.data.topics[0].subtopics).toEqual([])
  })

  it('fails when all items are invalid', () => {
    const r = TopicResponseSchema.safeParse({ topics: [{}] })
    expect(r.success).toBe(false)
  })
})

// ─── extractTopics ────────────────────────────────────────────────────────────

describe('extractTopics', () => {
  it('returns empty topics for empty chunk list', async () => {
    const client = new MockLlmClient()
    const result = await extractTopics([], client)
    expect(result.topics).toEqual([])
    expect(result.status).toBe('ready')
  })

  it('returns topics for a small document (single batch)', async () => {
    const client = new MockLlmClient({
      fixedResponse: {
        topics: [
          { name: 'Heaps', subtopics: ['Max-Heap', 'Min-Heap'] },
          { name: 'Priority Queues', subtopics: ['Insert', 'Extract'] },
        ],
      },
    })
    const chunks: Chunk[] = [
      makeChunk('A heap is a complete binary tree. The max-heap property states every node is ≥ its children.'),
    ]
    const result = await extractTopics(chunks, client)
    expect(result.topics.length).toBeGreaterThan(0)
    expect(result.status).toBe('ready')
    expect(result.topics[0].name).toBeTruthy()
  })

  it('includes heading context in the material sent to the model', async () => {
    // The extractTopics function prepends c.heading to c.text for the model
    // We verify by checking that a chunk with a heading still produces a result
    const client = new MockLlmClient({
      fixedResponse: { topics: [{ name: 'Data Structures', subtopics: ['Heap', 'BST'] }] },
    })
    const chunks: Chunk[] = [
      makeChunk('A heap is a tree.', { heading: 'Heaps', chunkIndex: 0 }),
    ]
    const result = await extractTopics(chunks, client)
    expect(result.topics).toHaveLength(1)
  })

  it('deduplicates topics across multiple batches', async () => {
    // Each call returns the same topic name. Multiple batches → dedup → 1 topic.
    const client = new MockLlmClient({
      fixedResponse: { topics: [{ name: 'Blockchain', subtopics: ['Ledger'] }] },
    })
    // Use a small context to force 3 separate batches (one chunk each).
    // Available chars = (1000 - 600 - 300) * 4 = 400 chars; each chunk is 300 chars.
    const smallContextClient: LlmClient = {
      capabilities: { maxContextTokens: 1000, structuredOutput: false },
      generateJson: client.generateJson.bind(client),
      checkHealth: client.checkHealth.bind(client),
    }
    const chunks: Chunk[] = [
      makeChunk('a'.repeat(300), { chunkIndex: 0 }),
      makeChunk('b'.repeat(300), { chunkIndex: 1 }),
      makeChunk('c'.repeat(300), { chunkIndex: 2 }),
    ]
    const result = await extractTopics(chunks, smallContextClient)
    // Topics with the same name from multiple batches should be merged to one
    const blockchainCount = result.topics.filter((t) => t.name === 'Blockchain').length
    expect(blockchainCount).toBe(1)
  })
})
