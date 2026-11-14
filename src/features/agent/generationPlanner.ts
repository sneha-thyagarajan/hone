import { db } from '@/db'
import type { LlmCapabilities } from '@/ai/provider'
import type { Chunk } from '@/db/types'
import { selectSectionsToFit } from '@/ai/tokenEstimator'
import { getCachedTopics } from '@/features/intelligence/documentIntelligence'
import type { Section } from './generateFile'
import type { AiType, AiOptions } from './types'
import type { QuizQuestion, FlashcardCard } from './schemas'

// ─── Public types ─────────────────────────────────────────────────────────────

export interface ChunkSourceRef {
  fileId: number
  fileName: string
  chunkId?: number
  page?: number
  topicName?: string
}

export interface TopicBatch {
  topicName: string
  subtopics: string[]
  sections: Section[]
  /** Number of items to generate for this batch. 0 for notes/cheatsheet (no count concept). */
  allocatedCount: number
  sourceRefs: ChunkSourceRef[]
}

export interface GenerationPlan {
  batches: TopicBatch[]
  /** Total items requested (0 for notes/cheatsheet). */
  totalRequested: number
  type: AiType
  options: AiOptions
  hasTopicIntelligence: boolean
  topicExtractionFailed: boolean
}

/** The result of generating a single topic batch in the map phase. */
export interface BatchMapResult {
  topicName: string
  questions?: QuizQuestion[]
  cards?: FlashcardCard[]
  content?: string
  allocatedCount: number
  failed: boolean
  error?: string
  sourceRefs: ChunkSourceRef[]
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Largest-remainder proportional allocation.
 * Guarantees sum(result) === total exactly.
 */
export function allocateCounts(volumes: number[], total: number): number[] {
  if (total === 0 || volumes.length === 0) return volumes.map(() => 0)

  const totalVol = volumes.reduce((a, b) => a + b, 0)
  const n = volumes.length
  const exact = volumes.map((v) => (totalVol > 0 ? (v / totalVol) * total : total / n))
  const floors = exact.map((e) => Math.floor(e))
  const fracs = exact
    .map((e, i) => ({ i, frac: e - Math.floor(e) }))
    .sort((a, b) => b.frac - a.frac)

  let sum = floors.reduce((a, b) => a + b, 0)
  for (let k = 0; sum < total && k < n; k++, sum++) {
    floors[fracs[k].i]++
  }
  return floors
}

function normalizeName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim()
}

/**
 * Match a chunk heading to one of the provided topics.
 * Returns the canonical topic name or null if no match.
 */
function matchHeadingToTopic(
  heading: string | undefined,
  topics: { name: string }[],
): string | null {
  if (!heading) return null
  const normH = normalizeName(heading)
  if (!normH) return null

  for (const t of topics) {
    const normT = normalizeName(t.name)
    if (normH === normT) return t.name
    // Substring containment, but only for names long enough to avoid false positives
    if (normH.length >= 4 && normT.length >= 4) {
      if (normT.includes(normH) || normH.includes(normT)) return t.name
    }
  }
  return null
}

function chunkToSection(c: Chunk): Section {
  return { fileId: c.fileId, fileName: c.source, page: c.page, text: c.text }
}

function chunkToRef(c: Chunk, topicName?: string): ChunkSourceRef {
  return { fileId: c.fileId, fileName: c.source, chunkId: c.id, page: c.page, topicName }
}

// Reserve budget for model output when computing fallback batch sizes
const FALLBACK_RESERVE_TOKENS = 800

/**
 * Split sections into context-window-sized batches using selectSectionsToFit.
 * Used when topic intelligence is unavailable.
 */
function createFallbackBatches(
  allSections: Section[],
  allRefs: ChunkSourceRef[],
  totalRequested: number,
  capabilities: LlmCapabilities,
): TopicBatch[] {
  if (allSections.length === 0) return []

  const batches: TopicBatch[] = []
  let start = 0
  let batchIndex = 0

  while (start < allSections.length) {
    const remaining = allSections.slice(start)
    const batch = selectSectionsToFit(remaining, capabilities, FALLBACK_RESERVE_TOKENS)
    if (batch.length === 0) break

    batches.push({
      topicName: `Content (part ${++batchIndex})`,
      subtopics: [],
      sections: batch,
      allocatedCount: 0, // filled in below
      sourceRefs: allRefs.slice(start, start + batch.length),
    })
    start += batch.length
  }

  if (batches.length === 0) return []

  // Distribute requested count evenly across batches
  const counts = allocateCounts(batches.map(() => 1), totalRequested)
  batches.forEach((b, i) => { b.allocatedCount = counts[i] })

  return batches
}

// ─── planGeneration ───────────────────────────────────────────────────────────

/**
 * Build a generation plan from source files.
 * If topic intelligence is available, groups chunks by topic and allocates the
 * requested count proportionally by content volume.
 * If not, falls back to context-window-sized batches.
 *
 * Does NOT call the LLM — topic extraction must be run beforehand.
 */
export async function planGeneration(
  fileIds: number[],
  type: AiType,
  options: AiOptions,
  capabilities: LlmCapabilities,
  topicExtractionFailed = false,
): Promise<GenerationPlan> {
  const totalRequested =
    type === 'quiz' || type === 'flashcards'
      ? Math.max(1, Number(options.count ?? (type === 'quiz' ? 10 : 20)))
      : 0

  // Load chunks and cached topics per file.
  // Notes have no db.chunks rows — synthesise a single chunk from file.content.
  const perFile = await Promise.all(
    fileIds.map(async (fileId) => {
      const file = await db.files.get(fileId)
      let chunks: Chunk[]

      if (file?.type === 'note' && file.content?.trim()) {
        chunks = [{
          fileId,
          source: file.name,
          text: file.content,
          page: undefined,
          heading: undefined,
          chunkIndex: 0,
        }]
      } else {
        chunks = await db.chunks.where({ fileId }).sortBy('chunkIndex')
      }

      const topics = await getCachedTopics(fileId)
      return { fileId, chunks, topics }
    }),
  )

  const hasAnyTopics = perFile.some((f) => f.topics && f.topics.length > 0)

  // ── Fallback path: no topic intelligence ──────────────────────────────────
  if (!hasAnyTopics) {
    const allSections: Section[] = []
    const allRefs: ChunkSourceRef[] = []
    for (const { chunks } of perFile) {
      for (const c of chunks) {
        if (!c.text.trim()) continue
        allSections.push(chunkToSection(c))
        allRefs.push(chunkToRef(c))
      }
    }

    const batches = createFallbackBatches(allSections, allRefs, totalRequested, capabilities)
    return { batches, totalRequested, type, options, hasTopicIntelligence: false, topicExtractionFailed }
  }

  // ── Topic-aware path ──────────────────────────────────────────────────────
  // Accumulate sections per topic across all files.
  const topicMap = new Map<string, { subtopics: string[]; sections: Section[]; refs: ChunkSourceRef[] }>()
  const generalSections: Section[] = []
  const generalRefs: ChunkSourceRef[] = []

  for (const { chunks, topics } of perFile) {
    if (!topics || topics.length === 0) {
      for (const c of chunks) {
        if (!c.text.trim()) continue
        generalSections.push(chunkToSection(c))
        generalRefs.push(chunkToRef(c, 'General'))
      }
      continue
    }

    for (const topic of topics) {
      if (!topicMap.has(topic.name)) {
        topicMap.set(topic.name, { subtopics: topic.subtopics, sections: [], refs: [] })
      }
    }

    for (const c of chunks) {
      if (!c.text.trim()) continue
      const matched = matchHeadingToTopic(c.heading, topics)
      if (matched) {
        const entry = topicMap.get(matched)!
        entry.sections.push(chunkToSection(c))
        entry.refs.push(chunkToRef(c, matched))
      } else {
        generalSections.push(chunkToSection(c))
        generalRefs.push(chunkToRef(c, 'General'))
      }
    }
  }

  // Merge uncategorised chunks into an existing or new "General" topic
  if (generalSections.length > 0) {
    const existing = topicMap.get('General')
    if (existing) {
      existing.sections.push(...generalSections)
      existing.refs.push(...generalRefs)
    } else {
      topicMap.set('General', { subtopics: [], sections: generalSections, refs: generalRefs })
    }
  }

  // Filter empty topics
  const nonEmpty = [...topicMap.entries()]
    .map(([name, entry]) => ({ name, ...entry }))
    .filter((e) => e.sections.length > 0)

  if (nonEmpty.length === 0) {
    return { batches: [], totalRequested, type, options, hasTopicIntelligence: true, topicExtractionFailed }
  }

  // Proportional count allocation
  const volumes = nonEmpty.map((e) => e.sections.reduce((sum, s) => sum + s.text.length, 0))
  const counts = allocateCounts(volumes, totalRequested)

  const batches: TopicBatch[] = nonEmpty
    .map((entry, i) => ({
      topicName: entry.name,
      subtopics: entry.subtopics,
      sections: entry.sections,
      allocatedCount: counts[i],
      sourceRefs: entry.refs,
    }))
    // Remove topics that received 0 allocation for counted types
    .filter((b) => type === 'ai_notes' || type === 'cheatsheet' || b.allocatedCount > 0)

  return { batches, totalRequested, type, options, hasTopicIntelligence: true, topicExtractionFailed }
}
