import { db } from '@/db'
import type { HoneFile, GenerationMeta } from '@/db/types'
import { buildClientFromSettings, selectSectionsToFit } from '@/ai'
import type { LlmClient } from '@/ai'
import { LlmError } from '@/ai/provider'
import { FlashcardsSchema, MarkdownContentSchema, QuizSchema } from './schemas'
import { buildPrompt } from './prompts'
import { defaultFileName } from './sources'
import { TYPE_META, type AiOptions, type AiType, type GenerationStage } from './types'
import { getCachedTopics, getTopicsForFile } from '@/features/intelligence/documentIntelligence'
import { planGeneration } from './generationPlanner'
import { runMapReduce, type MapReduceHooks } from './mapReducePipeline'

// ─── Types ────────────────────────────────────────────────────────────────────

/** A labelled piece of text drawn from a source file. Passed to generateContent. */
export interface Section {
  fileId: number
  fileName: string
  page?: number
  text: string
}

/** Raw generation result before it is saved to the database. */
export interface ContentResult {
  content: string
}

export interface GenerateHooks {
  signal?: AbortSignal
  /** Dev-only: throw before the LLM call so the error UI can be exercised. */
  simulateError?: boolean
  /** Called as the pipeline advances through stages. */
  onProgress?: (stage: GenerationStage, batchDone?: number, batchTotal?: number) => void
}

// ─── generateContent ──────────────────────────────────────────────────────────

/**
 * Generate content for an AI file from the given sections using the provided client.
 * Pure with respect to the database — all DB work happens in the callers.
 */
export async function generateContent(
  type: AiType,
  sections: Section[],
  options: AiOptions,
  client: LlmClient,
  hooks: GenerateHooks = {},
): Promise<ContentResult> {
  if (hooks.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  if (hooks.simulateError) throw new Error('Generation failed (simulated).')

  const totalChars = sections.reduce((sum, s) => sum + s.text.length, 0)
  if (totalChars === 0) {
    throw new Error('No readable text found in the selected sources.')
  }

  // Build a draft prompt to learn the output budget, then select sections that fit
  const draftPrompt = buildPrompt(type, sections, options)
  const fittedSections = selectSectionsToFit(sections, client.capabilities, draftPrompt.maxOutputTokens)
  const { system, user, maxOutputTokens } = buildPrompt(type, fittedSections, options)

  if (type === 'quiz') {
    const { data } = await client.generateJson({
      system, user, schema: QuizSchema, maxOutputTokens, signal: hooks.signal,
    })
    return { content: JSON.stringify(data) }
  }

  if (type === 'flashcards') {
    const { data } = await client.generateJson({
      system, user, schema: FlashcardsSchema, maxOutputTokens, signal: hooks.signal,
    })
    return { content: JSON.stringify(data) }
  }

  // ai_notes, cheatsheet: model wraps Markdown in a JSON envelope
  const { data } = await client.generateJson({
    system, user, schema: MarkdownContentSchema, maxOutputTokens, signal: hooks.signal,
  })
  return { content: data.content }
}

// ─── saveGeneratedFile ────────────────────────────────────────────────────────

/**
 * Persist a ContentResult to the database as a named HoneFile.
 * Resolves the folder from the first source file and avoids duplicate names.
 */
export async function saveGeneratedFile(
  type: AiType,
  result: ContentResult,
  sourceFileIds: number[],
  options: AiOptions,
  generationMeta?: GenerationMeta,
): Promise<HoneFile> {
  if (sourceFileIds.length === 0) throw new Error('Pick at least one source file')
  const first = await db.files.get(sourceFileIds[0])
  if (!first) throw new Error('Source file not found')

  const folderId = first.folderId
  const folder = await db.folders.get(folderId)
  const existing = (await db.files.where({ folderId }).toArray()).map((f) => f.name)
  const name = defaultFileName(type, folder?.name ?? 'Folder', existing)

  const now = Date.now()
  const id = await db.files.add({
    folderId,
    type: TYPE_META[type].fileType,
    name,
    content: result.content,
    meta: {
      sources: sourceFileIds,
      options,
      ...(generationMeta ? { generationMeta } : {}),
    },
    createdAt: now,
    updatedAt: now,
  })
  return (await db.files.get(id))!
}

// ─── generateFile ─────────────────────────────────────────────────────────────

/**
 * Generate an AI file using the map-reduce pipeline:
 * 1. Analyse — auto-extract topic intelligence for each source file (if not cached).
 * 2. Plan — group source chunks by topic, allocate the requested count.
 * 3. Map — one LLM call per topic batch.
 * 4. Reduce — merge, deduplicate, trim to the exact requested count.
 * 5. Save — persist the result as a HoneFile with generation metadata.
 */
export async function generateFile(
  type: AiType,
  sourceFileIds: number[],
  options: AiOptions,
  hooks: GenerateHooks = {},
): Promise<HoneFile> {
  if (sourceFileIds.length === 0) throw new Error('Pick at least one source file')

  hooks.onProgress?.('preparing')
  if (hooks.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  if (hooks.simulateError) throw new Error('Generation failed (simulated).')

  const [client, sourceFiles] = await Promise.all([
    buildClientFromSettings(),
    Promise.all(sourceFileIds.map((id) => db.files.get(id))),
  ])

  const validFiles = sourceFiles.filter((f): f is HoneFile => f !== undefined)

  // Validate upload files before running the expensive pipeline
  for (const file of validFiles) {
    if (file.type === 'upload') {
      const parseError = file.meta?.parseError as string | undefined
      if (parseError) {
        throw new Error(
          `"${file.name}" could not be parsed: ${parseError}. Try re-uploading the file.`,
        )
      }
      const parsedAt = file.meta?.parsedAt as number | undefined
      if (!parsedAt) {
        throw new Error(
          `"${file.name}" is still being processed. Wait for the upload to complete before generating.`,
        )
      }
    }
  }

  // ── Phase: Analyze — auto-extract topics for uploads without cached intelligence
  hooks.onProgress?.('analyzing')

  let topicExtractionFailed = false
  const uploadFiles = validFiles.filter((f) => f.type === 'upload')

  for (const file of uploadFiles) {
    if (hooks.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    try {
      const cached = await getCachedTopics(file.id!)
      if (!cached) {
        await getTopicsForFile(file.id!, client)
      }
    } catch (err) {
      if (
        (err instanceof DOMException && err.name === 'AbortError') ||
        (err instanceof LlmError && err.type === 'aborted')
      ) {
        throw err
      }
      // Topic extraction failed — continue without topic intelligence for this file
      topicExtractionFailed = true
    }
  }

  // ── Phase: Plan
  hooks.onProgress?.('planning')

  const plan = await planGeneration(
    sourceFileIds,
    type,
    options,
    client.capabilities,
    topicExtractionFailed,
  )

  if (plan.batches.length === 0) {
    throw new Error('No readable text found in the selected sources.')
  }

  // ── Phase: Generate (map) + Combine (reduce)
  hooks.onProgress?.('generating', 0, plan.batches.length)

  const llmQuality = ((await db.settings.get('llmQualityValidation'))?.value as boolean) ?? false

  const mrHooks: MapReduceHooks = {
    signal: hooks.signal,
    onBatchComplete: (done, total) => hooks.onProgress?.('generating', done, total),
    onCombining: () => hooks.onProgress?.('combining'),
    onValidating: () => hooks.onProgress?.('validating'),
    llmQualityClient: llmQuality ? client : undefined,
  }

  const result = await runMapReduce(plan, client, mrHooks)

  // ── Phase: Save
  hooks.onProgress?.('saving')

  const generationMeta: GenerationMeta = {
    status: result.status,
    completedBatches: result.completedBatches,
    totalBatches: result.totalBatches,
    hasTopicIntelligence: result.hasTopicIntelligence,
    topicExtractionFailed,
    retriedBatches: result.retriedBatches,
    qualityReport: result.qualityReport,
  }

  return saveGeneratedFile(type, { content: result.content }, sourceFileIds, options, generationMeta)
}
