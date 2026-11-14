import { z } from 'zod'
import type { LlmClient } from '@/ai/provider'
import { selectSectionsToFit } from '@/ai/tokenEstimator'
import type { Section } from '@/features/agent/generateFile'
import type { Chunk, TopicItem } from '@/db/types'

// ─── Schema ───────────────────────────────────────────────────────────────────

const TopicItemSchema = z.object({
  name: z.string().min(1).max(100),
  subtopics: z.array(z.string().min(1).max(100)).default([]),
})

type TopicItemRaw = z.infer<typeof TopicItemSchema>

export const TopicResponseSchema = z.preprocess((v) => {
  if (typeof v !== 'object' || v === null) return v
  const obj = v as Record<string, unknown>
  if (!obj.topics) {
    const alt = obj.topic_list ?? obj.topics_list ?? obj.items ?? obj.data
    if (Array.isArray(alt)) return { topics: alt }
  }
  return v
}, z.object({
  topics: z.array(z.unknown())
    .transform((items): TopicItemRaw[] => {
      const valid: TopicItemRaw[] = []
      for (const item of items) {
        const r = TopicItemSchema.safeParse(item)
        if (r.success) valid.push(r.data)
      }
      return valid
    })
    .refine((ts) => ts.length > 0, { message: 'No valid topics in response' }),
}))

// ─── Prompts ──────────────────────────────────────────────────────────────────

const TOPIC_SYSTEM = [
  'You are an expert at analyzing educational content and identifying its topics.',
  'Return ONLY a single valid JSON object — no markdown fences, no prose.',
  'The JSON must use exactly this structure:',
  '{ "topics": [ { "name": "Main Topic", "subtopics": ["Subtopic A", "Subtopic B"] } ] }',
  'subtopics is an array of strings (not objects).',
].join('\n')

function buildTopicPrompt(material: string): string {
  return [
    'Analyze the following study material. Extract the main topics and their subtopics.',
    'Rules:',
    '- Each topic should be a meaningful subject area, not a generic label like "Introduction".',
    '- Subtopics are short noun phrases drawn directly from the text.',
    '- Avoid duplicating topics with different names for the same concept.',
    '- Produce 2–8 top-level topics with 0–6 subtopics each.',
    '',
    material,
    '',
    'Return only the JSON object.',
  ].join('\n')
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Compute a SHA-256 hex digest of the concatenated chunk texts. */
export async function hashChunks(chunks: Chunk[]): Promise<string> {
  const sorted = [...chunks].sort((a, b) => (a.chunkIndex ?? a.id ?? 0) - (b.chunkIndex ?? b.id ?? 0))
  const text = sorted.map((c) => c.text).join('\x00')
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Normalize a topic name for deduplication comparison. */
function normalizeName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim()
}

/**
 * Merge topic lists from multiple batches.
 * Topics with the same normalized name have their subtopics unioned.
 */
export function deduplicateTopics(all: TopicItem[]): TopicItem[] {
  const map = new Map<string, TopicItem>()
  for (const topic of all) {
    const key = normalizeName(topic.name)
    if (!key) continue
    const existing = map.get(key)
    if (existing) {
      const mergedSubs = [...new Set([...existing.subtopics, ...topic.subtopics])]
      map.set(key, { name: existing.name, subtopics: mergedSubs })
    } else {
      map.set(key, { ...topic })
    }
  }
  return [...map.values()]
}

/**
 * Greedily partition sections into batches that each fit in the LLM context.
 * Returns the batches and how many sections were successfully partitioned.
 */
function batchSections(
  sections: Section[],
  client: LlmClient,
  reserveForOutput: number,
): { batches: Section[][]; processedCount: number } {
  const batches: Section[][] = []
  let remaining = [...sections]
  while (remaining.length > 0) {
    const batch = selectSectionsToFit(remaining, client.capabilities, reserveForOutput)
    if (batch.length === 0) break // model context too small even for one section
    batches.push(batch)
    remaining = remaining.slice(batch.length)
  }
  const processedCount = sections.length - remaining.length
  return { batches, processedCount }
}

// ─── Main extraction ──────────────────────────────────────────────────────────

export interface ExtractTopicsResult {
  topics: TopicItem[]
  /** 'partial' when the document was too large to analyse all chunks. */
  status: 'ready' | 'partial'
}

/**
 * Extract a topic hierarchy from the provided chunks using the LLM.
 * Large documents are processed in batches; results are merged and deduplicated.
 */
export async function extractTopics(
  chunks: Chunk[],
  client: LlmClient,
): Promise<ExtractTopicsResult> {
  if (chunks.length === 0) return { topics: [], status: 'ready' }

  const RESERVE_FOR_OUTPUT = 600 // tokens: enough for 2–8 topics with subtopics

  const sections: Section[] = chunks.map((c) => ({
    fileId: c.fileId,
    fileName: c.source,
    page: c.page,
    // Prepend heading so the model sees the section context
    text: c.heading ? `${c.heading}\n${c.text}` : c.text,
  }))

  const { batches, processedCount } = batchSections(sections, client, RESERVE_FOR_OUTPUT)
  if (batches.length === 0) return { topics: [], status: 'partial' }

  const allTopics: TopicItem[] = []
  for (const batch of batches) {
    const material = batch
      .map((s) => {
        const label = s.page != null ? `${s.fileName} (p. ${s.page})` : s.fileName
        return `=== ${label} ===\n${s.text}`
      })
      .join('\n\n')

    const { data } = await client.generateJson({
      system: TOPIC_SYSTEM,
      user: buildTopicPrompt(material),
      schema: TopicResponseSchema,
      maxOutputTokens: RESERVE_FOR_OUTPUT,
    })
    allTopics.push(...data.topics)
  }

  const topics = deduplicateTopics(allTopics)
  const status: 'ready' | 'partial' = processedCount >= sections.length ? 'ready' : 'partial'

  return { topics, status }
}
