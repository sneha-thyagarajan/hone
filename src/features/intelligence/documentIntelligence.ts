import { db } from '@/db'
import type { LlmClient } from '@/ai/provider'
import type { TopicItem } from '@/db/types'
import { hashChunks, extractTopics } from './topicExtractor'

export interface IntelligenceResult {
  topics: TopicItem[]
  /** true when topics were served from the cache rather than re-extracted. */
  fromCache: boolean
  status: 'ready' | 'partial'
}

/**
 * Return topics for a file, extracting them via the LLM only when the content
 * has changed (detected by SHA-256 hash of chunk texts).
 *
 * - If a cached result exists for the same content hash, it is returned immediately.
 * - Otherwise, topics are extracted, stored, and returned.
 * - Throws if the file has no chunks (not parsed yet or parse failed).
 */
export async function getTopicsForFile(
  fileId: number,
  client: LlmClient,
): Promise<IntelligenceResult> {
  const chunks = await db.chunks.where({ fileId }).toArray()
  if (chunks.length === 0) {
    throw new Error(
      `No text chunks found for file ${fileId}. Ensure the file has been uploaded and parsed before extracting topics.`,
    )
  }

  const contentHash = await hashChunks(chunks)

  // Check the cache
  const cached = await db.topics
    .where({ fileId })
    .first()

  if (cached && cached.contentHash === contentHash) {
    return { topics: cached.topics, fromCache: true, status: cached.status }
  }

  // Extract fresh
  const { topics, status } = await extractTopics(chunks, client)

  // Persist (replace any stale entry for this fileId)
  if (cached) {
    await db.topics.update(cached.id!, {
      contentHash,
      topics,
      status,
      extractedAt: Date.now(),
    })
  } else {
    await db.topics.add({
      fileId,
      contentHash,
      topics,
      status,
      extractedAt: Date.now(),
    })
  }

  return { topics, fromCache: false, status }
}

/**
 * Return the most recently extracted topics for a file without re-running extraction.
 * Returns null if no topics have been extracted yet.
 */
export async function getCachedTopics(fileId: number): Promise<TopicItem[] | null> {
  const record = await db.topics.where({ fileId }).first()
  return record ? record.topics : null
}

/**
 * Invalidate the cached topics for a file so the next call to getTopicsForFile
 * triggers a fresh extraction.
 */
export async function invalidateTopics(fileId: number): Promise<void> {
  await db.topics.where({ fileId }).delete()
}
