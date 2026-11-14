import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it } from 'vitest'
import { db } from '@/db'
import { MockLlmClient } from '@/ai/mock'
import { getTopicsForFile, getCachedTopics, invalidateTopics } from '../documentIntelligence'
import { hashChunks } from '../topicExtractor'

// ─── Helpers ──────────────────────────────────────────────────────────────────

const FIXED_TOPICS = [{ name: 'Data Structures', subtopics: ['Heap', 'BST'] }]

function makeClient() {
  return new MockLlmClient({ fixedResponse: { topics: FIXED_TOPICS } })
}

async function seedChunks(fileId: number, texts: string[]) {
  await db.chunks.bulkAdd(
    texts.map((text, i) => ({ fileId, source: 'test.md', page: 1, text, chunkIndex: i })),
  )
}

// ─── Setup ────────────────────────────────────────────────────────────────────

beforeEach(async () => {
  await db.files.clear()
  await db.chunks.clear()
  await db.topics.clear()
})

// ─── getTopicsForFile ─────────────────────────────────────────────────────────

describe('getTopicsForFile', () => {
  it('throws when there are no chunks for the file', async () => {
    await expect(getTopicsForFile(999, makeClient())).rejects.toThrow(/no text chunks/i)
  })

  it('extracts and persists topics on first call', async () => {
    await seedChunks(1, ['Heap data structure. A heap is a complete binary tree.'])
    const result = await getTopicsForFile(1, makeClient())

    expect(result.topics.length).toBeGreaterThan(0)
    expect(result.fromCache).toBe(false)
    expect(result.status).toBe('ready')

    // Verify persisted
    const stored = await db.topics.where({ fileId: 1 }).first()
    expect(stored).toBeDefined()
    expect(stored!.topics).toEqual(result.topics)
  })

  it('returns cached result on second call without re-extracting', async () => {
    await seedChunks(1, ['Some content about heaps.'])

    const first = await getTopicsForFile(1, makeClient())
    expect(first.fromCache).toBe(false)

    const second = await getTopicsForFile(1, makeClient())
    expect(second.fromCache).toBe(true)
    expect(second.topics).toEqual(first.topics)
  })

  it('re-extracts when content hash changes (chunk text modified)', async () => {
    await seedChunks(1, ['Original content.'])
    const first = await getTopicsForFile(1, makeClient())
    expect(first.fromCache).toBe(false)

    // Simulate content change: clear and re-seed with different text
    await db.chunks.where({ fileId: 1 }).delete()
    await seedChunks(1, ['Completely different content about graphs.'])

    const second = await getTopicsForFile(1, makeClient())
    expect(second.fromCache).toBe(false) // hash changed → re-extracted
  })

  it('stores the content hash with the topics', async () => {
    await seedChunks(1, ['Content to hash.'])
    await getTopicsForFile(1, makeClient())

    const chunks = await db.chunks.where({ fileId: 1 }).toArray()
    const expectedHash = await hashChunks(chunks)
    const stored = await db.topics.where({ fileId: 1 }).first()
    expect(stored!.contentHash).toBe(expectedHash)
  })

  it('replaces a stale entry rather than inserting a duplicate', async () => {
    await seedChunks(1, ['Version one.'])
    await getTopicsForFile(1, makeClient())

    await db.chunks.where({ fileId: 1 }).delete()
    await seedChunks(1, ['Version two.'])
    await getTopicsForFile(1, makeClient())

    const all = await db.topics.where({ fileId: 1 }).toArray()
    expect(all).toHaveLength(1) // only one entry, updated in-place
  })
})

// ─── getCachedTopics ──────────────────────────────────────────────────────────

describe('getCachedTopics', () => {
  it('returns null when no topics have been extracted', async () => {
    expect(await getCachedTopics(42)).toBeNull()
  })

  it('returns the stored topics after extraction', async () => {
    await seedChunks(5, ['Some content.'])
    await getTopicsForFile(5, makeClient())
    const cached = await getCachedTopics(5)
    expect(cached).not.toBeNull()
    expect(cached!.length).toBeGreaterThan(0)
  })
})

// ─── invalidateTopics ─────────────────────────────────────────────────────────

describe('invalidateTopics', () => {
  it('removes cached topics so the next call re-extracts', async () => {
    await seedChunks(7, ['Content here.'])
    await getTopicsForFile(7, makeClient())

    await invalidateTopics(7)
    expect(await getCachedTopics(7)).toBeNull()

    const fresh = await getTopicsForFile(7, makeClient())
    expect(fresh.fromCache).toBe(false)
  })

  it('is a no-op when no topics exist for the file', async () => {
    await expect(invalidateTopics(999)).resolves.not.toThrow()
  })
})
