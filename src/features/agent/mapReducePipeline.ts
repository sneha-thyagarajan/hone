import type { LlmClient } from '@/ai/provider'
import { LlmError } from '@/ai/provider'
import { selectSectionsToFit } from '@/ai/tokenEstimator'
import {
  QuizSchema,
  FlashcardsSchema,
  MarkdownContentSchema,
  type QuizQuestion,
  type FlashcardCard,
} from './schemas'
import { buildTopicPrompt } from './prompts'
import type { GenerationPlan, TopicBatch, BatchMapResult } from './generationPlanner'
import { evaluateContent } from './qualityEngine'
import type { QualityReport } from '@/db/types'

// ─── Public types ─────────────────────────────────────────────────────────────

export interface MapReduceHooks {
  signal?: AbortSignal
  /** Called after each batch completes (including failed ones). */
  onBatchComplete?: (done: number, total: number) => void
  /** Called before the reduce phase starts. */
  onCombining?: () => void
  /** Called before quality evaluation starts. */
  onValidating?: () => void
  /** If provided, enables LLM-assisted quiz answer validation. */
  llmQualityClient?: LlmClient
}

export interface MapReduceResult {
  content: string
  status: 'ready' | 'partial'
  completedBatches: number
  totalBatches: number
  failedBatches: number
  retriedBatches: number
  hasTopicIntelligence: boolean
  qualityReport: QualityReport
}

export type { BatchMapResult }

// ─── Helpers ──────────────────────────────────────────────────────────────────

function normalizeText(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim()
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof LlmError && err.type === 'aborted')
  )
}

// ─── Map stage ────────────────────────────────────────────────────────────────

async function generateBatch(
  batch: TopicBatch,
  plan: GenerationPlan,
  client: LlmClient,
  signal?: AbortSignal,
): Promise<BatchMapResult> {
  const { type, options } = plan
  const maxOutputTokens =
    type === 'quiz' || type === 'flashcards'
      ? Math.max(200, batch.allocatedCount * 180)
      : 700

  const fittedSections = selectSectionsToFit(batch.sections, client.capabilities, maxOutputTokens)
  if (fittedSections.length === 0) {
    return {
      topicName: batch.topicName,
      allocatedCount: batch.allocatedCount,
      failed: true,
      error: 'No sections fit within model context',
      sourceRefs: batch.sourceRefs,
    }
  }

  const { system, user } = buildTopicPrompt(
    type,
    batch.topicName,
    batch.subtopics,
    fittedSections,
    batch.allocatedCount,
    options,
  )

  try {
    if (type === 'quiz') {
      const { data } = await client.generateJson({
        system, user, schema: QuizSchema, maxOutputTokens, signal,
      })
      return { topicName: batch.topicName, questions: data.questions, allocatedCount: batch.allocatedCount, failed: false, sourceRefs: batch.sourceRefs }
    }

    if (type === 'flashcards') {
      const { data } = await client.generateJson({
        system, user, schema: FlashcardsSchema, maxOutputTokens, signal,
      })
      return { topicName: batch.topicName, cards: data.cards, allocatedCount: batch.allocatedCount, failed: false, sourceRefs: batch.sourceRefs }
    }

    // ai_notes, cheatsheet
    const { data } = await client.generateJson({
      system, user, schema: MarkdownContentSchema, maxOutputTokens, signal,
    })
    return { topicName: batch.topicName, content: data.content, allocatedCount: batch.allocatedCount, failed: false, sourceRefs: batch.sourceRefs }
  } catch (err) {
    if (isAbortError(err)) throw err
    const error = err instanceof Error ? err.message : String(err)
    return { topicName: batch.topicName, allocatedCount: batch.allocatedCount, failed: true, error, sourceRefs: batch.sourceRefs }
  }
}

// ─── Reduce stage ─────────────────────────────────────────────────────────────

function reduceQuiz(results: BatchMapResult[], totalRequested: number): string {
  const seen = new Set<string>()
  const all: QuizQuestion[] = []

  for (const r of results) {
    if (r.failed || !r.questions) continue
    for (const q of r.questions) {
      const key = normalizeText(q.question)
      if (!seen.has(key)) {
        seen.add(key)
        all.push(q)
      }
    }
  }

  const trimmed = totalRequested > 0 ? all.slice(0, totalRequested) : all
  return JSON.stringify({ questions: trimmed })
}

function reduceFlashcards(results: BatchMapResult[], totalRequested: number): string {
  const seen = new Set<string>()
  const all: FlashcardCard[] = []

  for (const r of results) {
    if (r.failed || !r.cards) continue
    for (const c of r.cards) {
      const key = normalizeText(c.front)
      if (!seen.has(key)) {
        seen.add(key)
        all.push(c)
      }
    }
  }

  const trimmed = totalRequested > 0 ? all.slice(0, totalRequested) : all
  return JSON.stringify({ cards: trimmed })
}

function reduceText(results: BatchMapResult[]): string {
  return results
    .filter((r) => !r.failed && r.content)
    .map((r) => r.content!.trim())
    .join('\n\n')
}

// ─── runMapReduce ─────────────────────────────────────────────────────────────

/**
 * Execute the map-reduce generation pipeline.
 * Map: one LLM call per TopicBatch.
 * Reduce: merge, deduplicate, trim to exact requested count.
 */
export async function runMapReduce(
  plan: GenerationPlan,
  client: LlmClient,
  hooks: MapReduceHooks = {},
): Promise<MapReduceResult> {
  const { batches, type, totalRequested } = plan

  const emptyContent =
    type === 'quiz' ? JSON.stringify({ questions: [] })
    : type === 'flashcards' ? JSON.stringify({ cards: [] })
    : ''

  if (batches.length === 0) {
    const emptyReport = await evaluateContent(type, emptyContent, plan, [], {})
    return {
      content: emptyContent,
      status: 'partial',
      completedBatches: 0,
      totalBatches: 0,
      failedBatches: 0,
      retriedBatches: 0,
      hasTopicIntelligence: plan.hasTopicIntelligence,
      qualityReport: emptyReport.qualityReport,
    }
  }

  // Map stage — sequential to be safe with single-threaded model servers
  const mapResults: BatchMapResult[] = []
  let done = 0

  for (const batch of batches) {
    if (hooks.signal?.aborted) throw new DOMException('Aborted', 'AbortError')

    const result = await generateBatch(batch, plan, client, hooks.signal)
    mapResults.push(result)
    done++
    hooks.onBatchComplete?.(done, batches.length)
  }

  // Retry failed batches once
  let retriedBatches = 0
  for (let i = 0; i < batches.length; i++) {
    if (!mapResults[i].failed) continue
    if (hooks.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    mapResults[i] = await generateBatch(batches[i], plan, client, hooks.signal)
    retriedBatches++
  }

  // Reduce stage
  hooks.onCombining?.()

  const completedBatches = mapResults.filter((r) => !r.failed).length
  const failedBatches = mapResults.filter((r) => r.failed).length

  let reducedContent: string
  if (type === 'quiz') {
    reducedContent = reduceQuiz(mapResults, totalRequested)
  } else if (type === 'flashcards') {
    reducedContent = reduceFlashcards(mapResults, totalRequested)
  } else {
    reducedContent = reduceText(mapResults)
  }

  // Quality evaluation
  hooks.onValidating?.()
  const { content, qualityReport } = await evaluateContent(
    type,
    reducedContent,
    plan,
    mapResults,
    { llmClient: hooks.llmQualityClient, signal: hooks.signal },
  )

  // Determine status
  let status: 'ready' | 'partial' = 'ready'
  if (failedBatches > 0) {
    status = 'partial'
  } else if (type === 'quiz') {
    const count = (JSON.parse(content) as { questions: unknown[] }).questions.length
    if (totalRequested > 0 && count < totalRequested) status = 'partial'
  } else if (type === 'flashcards') {
    const count = (JSON.parse(content) as { cards: unknown[] }).cards.length
    if (totalRequested > 0 && count < totalRequested) status = 'partial'
  } else if (!content) {
    status = 'partial'
  }

  return {
    content,
    status,
    completedBatches,
    totalBatches: batches.length,
    failedBatches,
    retriedBatches,
    hasTopicIntelligence: plan.hasTopicIntelligence,
    qualityReport,
  }
}
