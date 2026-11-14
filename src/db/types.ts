/** All plain data types for the Hone database. */

export type FolderKind = 'theory' | 'coding' | 'mixed'

export interface Folder {
  id?: number
  name: string
  kind: FolderKind
  examDate?: string // ISO date string, e.g. "2026-11-13"
  createdAt: number // Date.now()
}

export type FileType =
  | 'note'
  | 'upload'
  | 'notes_ai'
  | 'ai_notes'
  | 'cheatsheet'
  | 'flashcards'
  | 'quiz'
  | 'code'
  | 'plan'

export interface HoneFile {
  id?: number
  folderId: number
  type: FileType
  name: string
  /** Inline content (Markdown text, JSON for structured types) */
  content?: string
  /** Key into a separate blob store (for uploaded binary files – future) */
  blobId?: string
  /** Type-specific metadata (card count, question count, language, etc.) */
  meta?: Record<string, unknown>
  /** Source citations: [{ label, fileId, page }] */
  sources?: SourceRef[]
  createdAt: number
  updatedAt: number
  /** When the file was last opened (for "Continue studying"). */
  openedAt?: number
}

export interface SourceRef {
  label: string
  fileId: number
  page?: number
}

export interface Chunk {
  id?: number
  fileId: number
  /** Human-readable label shown as citation, e.g. "Lecture 4 – Trees.pdf, p. 9" */
  source: string
  page?: number
  /** Section heading this chunk belongs to, when detectable from the source format. */
  heading?: string
  /** 0-based insertion order within the file, for reliable ordered retrieval. */
  chunkIndex?: number
  text: string
}

export interface Attempt {
  id?: number
  fileId: number
  /** "quiz" | "flashcard" | "mock" | "code" */
  kind: string
  score: number
  detail?: Record<string, unknown>
  at: number
}

export type CalEventKind = 'exam' | 'deadline' | 'study'

export interface CalEvent {
  id?: number
  folderId?: number
  title: string
  date: string // ISO date string
  kind: CalEventKind
}

export interface Task {
  id?: number
  folderId?: number
  title: string
  done: boolean
  date?: string // ISO date string
}

export interface Setting {
  key: string
  value: unknown
}

/** Original uploaded file bytes, referenced by HoneFile.blobId. */
export interface BlobRecord {
  id: string
  name: string
  type: string
  data: Blob
}

// ─── Document intelligence ─────────────────────────────────────────────────

/** A topic extracted from a document, with its subtopics. */
export interface TopicItem {
  name: string
  subtopics: string[]
}

/**
 * Extracted topic hierarchy for an uploaded file, stored in IndexedDB.
 * status='partial' means only the first N chunks were analysed (large document).
 */
export interface DocTopics {
  id?: number
  fileId: number
  /** SHA-256 hex hash of the concatenated chunk texts — used for change detection. */
  contentHash: string
  topics: TopicItem[]
  extractedAt: number
  status: 'ready' | 'partial'
}

// ─── Generation metadata ──────────────────────────────────────────────────────

export type QualityIssueCode =
  | 'structural'
  | 'near-duplicate'
  | 'no-source'
  | 'trivial-content'
  | 'topic-gap'
  | 'coverage-imbalance'
  | 'placeholder'
  | 'missing-structure'

export interface QualityIssue {
  code: QualityIssueCode
  severity: 'warning' | 'error'
  /** Whether this finding came from a rule-based check or an LLM call. */
  validationSource: 'deterministic' | 'llm-assisted'
  /** 0-based index of the affected item (quiz question or flashcard card). */
  itemIndex?: number
  topicName?: string
  message: string
}

export interface QualityReport {
  totalItems: number
  /** Items that passed all checks (and LLM confirmed, if enabled). */
  validatedItems: number
  /** Items kept but flagged with at least one warning. */
  reviewItems: number
  /** Items removed due to error-severity structural failures. */
  invalidItems: number
  duplicateCount: number
  topicsMissingCoverage: string[]
  /** Items where a source-text keyword match confirmed grounding. */
  sourceGrounded: number
  /** Whether LLM-assisted validation ran for this generation. */
  llmValidated: boolean
  issues: QualityIssue[]
}

/** Stored in HoneFile.meta.generationMeta for AI-generated files. */
export interface GenerationMeta {
  status: 'ready' | 'partial'
  completedBatches: number
  totalBatches: number
  hasTopicIntelligence: boolean
  topicExtractionFailed: boolean
  retriedBatches: number
  qualityReport?: QualityReport
}
