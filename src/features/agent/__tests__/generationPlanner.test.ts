import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/db'
import { createFolder } from '@/features/folders/folderActions'
import { createFile } from '@/features/files/fileActions'
import { allocateCounts, planGeneration } from '../generationPlanner'
import type { LlmCapabilities } from '@/ai/provider'

const CAPS: LlmCapabilities = { maxContextTokens: 8192, structuredOutput: false }

// ─── Setup ────────────────────────────────────────────────────────────────────

let folderId: number

beforeEach(async () => {
  await db.folders.clear()
  await db.files.clear()
  await db.chunks.clear()
  await db.topics.clear()
  folderId = await createFolder({ name: 'Test Folder', kind: 'theory' })
})

// ─── allocateCounts ───────────────────────────────────────────────────────────

describe('allocateCounts', () => {
  it('sums to exactly total for equal volumes', () => {
    const result = allocateCounts([1, 1, 1], 10)
    expect(result.reduce((a, b) => a + b, 0)).toBe(10)
  })

  it('returns zeros when total is 0', () => {
    expect(allocateCounts([10, 20, 30], 0)).toEqual([0, 0, 0])
  })

  it('returns zeros for empty array', () => {
    expect(allocateCounts([], 10)).toEqual([])
  })

  it('distributes proportionally for unequal volumes', () => {
    // 10 items across volumes [1, 2, 7] → proportional [1, 2, 7]
    const result = allocateCounts([1, 2, 7], 10)
    expect(result.reduce((a, b) => a + b, 0)).toBe(10)
    // largest volume should get most items
    expect(result[2]).toBeGreaterThan(result[1])
    expect(result[1]).toBeGreaterThan(result[0])
  })

  it('sums to exactly total for fractional allocation', () => {
    // 3 items across 2 volumes — one gets 2, one gets 1
    const result = allocateCounts([50, 50], 3)
    expect(result.reduce((a, b) => a + b, 0)).toBe(3)
  })

  it('sums to exactly total for large numbers', () => {
    const result = allocateCounts([100, 200, 300, 400], 37)
    expect(result.reduce((a, b) => a + b, 0)).toBe(37)
  })
})

// ─── planGeneration — no topics (fallback) ────────────────────────────────────

describe('planGeneration — no topics', () => {
  it('creates context-sized batches when no topics exist', async () => {
    const noteId = await createFile({
      folderId,
      type: 'note',
      name: 'My Note',
      content: 'Hello world. '.repeat(100),
    })

    const plan = await planGeneration([noteId], 'quiz', { count: 10, difficulty: 'medium' }, CAPS)
    expect(plan.hasTopicIntelligence).toBe(false)
    expect(plan.batches.length).toBeGreaterThanOrEqual(1)
    expect(plan.totalRequested).toBe(10)
  })

  it('sets topicExtractionFailed flag when passed', async () => {
    const noteId = await createFile({ folderId, type: 'note', name: 'N', content: 'text' })
    const plan = await planGeneration([noteId], 'quiz', { count: 5 }, CAPS, true)
    expect(plan.topicExtractionFailed).toBe(true)
  })

  it('returns empty batches when all content is blank', async () => {
    const noteId = await createFile({ folderId, type: 'note', name: 'Blank', content: '   ' })
    const plan = await planGeneration([noteId], 'quiz', { count: 5 }, CAPS)
    expect(plan.batches).toHaveLength(0)
  })

  it('distributes requested count evenly across fallback batches', async () => {
    // Use small caps so chunks don't all fit in one batch.
    // With maxContextTokens=400, FALLBACK_RESERVE=800 + OVERHEAD=300 → available = -700.
    // Need maxContextTokens such that each chunk (~50 chars = ~12 tokens) fits but
    // not all chunks together.  Caps at 450: available = 450 - 800 - 300 = -650 — still fails.
    // selectSectionsToFit uses PROMPT_OVERHEAD_TOKENS=300 and the passed reserve.
    // FALLBACK_RESERVE_TOKENS in planner is 800.
    // So minimum to fit 1 section of ~50 chars (13 tokens): 300 + 800 + 13 = 1113.
    // Max to prevent all 3 sections (~150 chars = 38 tokens) fitting: 300 + 800 + 37 = 1137.
    // Use 1120 — fits 1-2 chunks but not all 3.
    const smallCaps: LlmCapabilities = { maxContextTokens: 1120, structuredOutput: false }

    const uploadId = await createFile({
      folderId,
      type: 'upload',
      name: 'Big.pdf',
      meta: { parsedAt: Date.now() },
    })
    // Add 3 chunks of ~50 chars each. All chunks > 37 tokens total won't fit in one batch.
    await db.chunks.bulkAdd([
      { fileId: uploadId, source: 'Big.pdf', page: 1, text: 'A'.repeat(50) },
      { fileId: uploadId, source: 'Big.pdf', page: 2, text: 'B'.repeat(50) },
      { fileId: uploadId, source: 'Big.pdf', page: 3, text: 'C'.repeat(50) },
    ])
    // No topics cached → fallback path

    const plan = await planGeneration([uploadId], 'quiz', { count: 10 }, smallCaps)
    expect(plan.hasTopicIntelligence).toBe(false)
    const totalAllocated = plan.batches.reduce((sum, b) => sum + b.allocatedCount, 0)
    expect(totalAllocated).toBe(10)
  })
})

// ─── planGeneration — with topics ─────────────────────────────────────────────

describe('planGeneration — with topics', () => {
  async function setupUploadWithTopics() {
    const fileId = await createFile({
      folderId,
      type: 'upload',
      name: 'Lecture.pdf',
      meta: { parsedAt: Date.now(), pageCount: 2, chunkCount: 4 },
    })
    await db.chunks.bulkAdd([
      { fileId, source: 'Lecture.pdf', page: 1, heading: 'Heaps', text: 'A heap is a binary tree.' },
      { fileId, source: 'Lecture.pdf', page: 1, heading: 'Heaps', text: 'Max-heaps and min-heaps differ.' },
      { fileId, source: 'Lecture.pdf', page: 2, heading: 'Sorting', text: 'Heap sort uses the heap property.' },
      { fileId, source: 'Lecture.pdf', page: 2, heading: 'Sorting', text: 'Heap sort is O(n log n).' },
    ])
    await db.topics.add({
      fileId,
      contentHash: 'hash1',
      status: 'ready',
      topics: [
        { name: 'Heaps', subtopics: ['max-heap', 'min-heap'] },
        { name: 'Sorting', subtopics: ['heap sort'] },
      ],
      extractedAt: Date.now(),
    })
    return fileId
  }

  it('creates per-topic batches when topics are cached', async () => {
    const fileId = await setupUploadWithTopics()
    const plan = await planGeneration([fileId], 'quiz', { count: 10, difficulty: 'easy' }, CAPS)
    expect(plan.hasTopicIntelligence).toBe(true)
    expect(plan.batches.length).toBe(2)
    const topicNames = plan.batches.map((b) => b.topicName).sort()
    expect(topicNames).toEqual(['Heaps', 'Sorting'])
  })

  it('attaches subtopics to each batch', async () => {
    const fileId = await setupUploadWithTopics()
    const plan = await planGeneration([fileId], 'quiz', { count: 10 }, CAPS)
    const heapsBatch = plan.batches.find((b) => b.topicName === 'Heaps')!
    expect(heapsBatch.subtopics).toContain('max-heap')
  })

  it('allocates count proportionally by content volume', async () => {
    const fileId = await setupUploadWithTopics()
    const plan = await planGeneration([fileId], 'quiz', { count: 10 }, CAPS)
    const total = plan.batches.reduce((sum, b) => sum + b.allocatedCount, 0)
    expect(total).toBe(10)
  })

  it('attaches source refs with topicName to each batch', async () => {
    const fileId = await setupUploadWithTopics()
    const plan = await planGeneration([fileId], 'quiz', { count: 10 }, CAPS)
    const heapsBatch = plan.batches.find((b) => b.topicName === 'Heaps')!
    expect(heapsBatch.sourceRefs.every((r) => r.topicName === 'Heaps')).toBe(true)
    expect(heapsBatch.sourceRefs[0].fileId).toBe(fileId)
  })

  it('sets allocatedCount to 0 for notes/cheatsheet types', async () => {
    const fileId = await setupUploadWithTopics()
    const plan = await planGeneration([fileId], 'cheatsheet', { density: 'compact' }, CAPS)
    expect(plan.totalRequested).toBe(0)
    expect(plan.batches.every((b) => b.allocatedCount === 0)).toBe(true)
  })

  it('merges same-named topics from two files', async () => {
    // File 1
    const file1 = await createFile({
      folderId,
      type: 'upload',
      name: 'A.pdf',
      meta: { parsedAt: Date.now() },
    })
    await db.chunks.add({
      fileId: file1,
      source: 'A.pdf',
      page: 1,
      heading: 'Heaps',
      text: 'Heaps from file A.',
    })
    await db.topics.add({
      fileId: file1,
      contentHash: 'ha',
      status: 'ready',
      topics: [{ name: 'Heaps', subtopics: [] }],
      extractedAt: Date.now(),
    })

    // File 2
    const file2 = await createFile({
      folderId,
      type: 'upload',
      name: 'B.pdf',
      meta: { parsedAt: Date.now() },
    })
    await db.chunks.add({
      fileId: file2,
      source: 'B.pdf',
      page: 1,
      heading: 'Heaps',
      text: 'More about heaps from file B.',
    })
    await db.topics.add({
      fileId: file2,
      contentHash: 'hb',
      status: 'ready',
      topics: [{ name: 'Heaps', subtopics: [] }],
      extractedAt: Date.now(),
    })

    const plan = await planGeneration([file1, file2], 'quiz', { count: 6 }, CAPS)
    // Should have one merged "Heaps" batch
    const heapsBatches = plan.batches.filter((b) => b.topicName === 'Heaps')
    expect(heapsBatches).toHaveLength(1)
    expect(heapsBatches[0].sections).toHaveLength(2)
  })

  it('places unmatched chunks in a General batch', async () => {
    const fileId = await createFile({
      folderId,
      type: 'upload',
      name: 'Mixed.pdf',
      meta: { parsedAt: Date.now() },
    })
    await db.chunks.bulkAdd([
      { fileId, source: 'Mixed.pdf', page: 1, heading: 'Heaps', text: 'Heap content.' },
      { fileId, source: 'Mixed.pdf', page: 2, heading: undefined, text: 'Orphan content.' },
    ])
    await db.topics.add({
      fileId,
      contentHash: 'hm',
      status: 'ready',
      topics: [{ name: 'Heaps', subtopics: [] }],
      extractedAt: Date.now(),
    })

    const plan = await planGeneration([fileId], 'quiz', { count: 4 }, CAPS)
    const topicNames = plan.batches.map((b) => b.topicName)
    expect(topicNames).toContain('General')
  })
})
