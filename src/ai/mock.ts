import { LlmError } from './provider'
import type {
  LlmClient,
  LlmCapabilities,
  LlmErrorType,
  GenerateJsonRequest,
  GenerateJsonResult,
  HealthResult,
} from './provider'

// ─── Sample data ──────────────────────────────────────────────────────────────

const QUIZ_SAMPLE = {
  questions: [
    {
      question: 'What is the time complexity of inserting into a max-heap?',
      options: ['O(1)', 'O(log n)', 'O(n)', 'O(n log n)'],
      answerIndex: 1,
      explanation:
        'Insertion appends to the end of the array then bubbles up, taking at most O(log n) steps equal to the tree height.',
    },
    {
      question: 'Which property must every node in a min-heap satisfy?',
      options: [
        'Its value is greater than both children',
        'Its value is less than or equal to both children',
        'Its left child is always smaller',
        'The tree is a complete binary search tree',
      ],
      answerIndex: 1,
      explanation:
        'The min-heap property: each node ≤ its children, so the minimum is always at the root.',
    },
    {
      question: 'What operation restores heap order after removing the root?',
      options: ['Bubble-up', 'Heapify-down (sift-down)', 'Rotate', 'Merge'],
      answerIndex: 1,
      explanation:
        'The last element replaces the root, then heapify-down swaps it with its smallest child until the heap property holds.',
    },
    {
      question: 'How is a binary heap typically stored in memory?',
      options: [
        'As a doubly-linked list',
        'As a balanced BST with parent pointers',
        'As a contiguous array where children of i are at 2i+1 and 2i+2',
        'As a hash map from value to index',
      ],
      answerIndex: 2,
      explanation:
        'The array representation is cache-friendly. Children of index i are at 2i+1 (left) and 2i+2 (right).',
    },
  ],
}

const FLASHCARDS_SAMPLE = {
  cards: [
    {
      front: 'Max-heap property',
      back: 'Every node is ≥ its children; the maximum element is always at the root.',
    },
    {
      front: 'Min-heap property',
      back: 'Every node is ≤ its children; the minimum element is always at the root.',
    },
    {
      front: 'Heap insert — time complexity',
      back: 'O(log n) — insert at the last position then bubble up.',
    },
    {
      front: 'Heap extract-min / extract-max — time complexity',
      back: 'O(log n) — swap root with last element, remove last, sift down.',
    },
    {
      front: 'Build-heap from an unsorted array',
      back: 'O(n) — apply heapify-down from index ⌊n/2⌋ − 1 down to 0.',
    },
  ],
}

const CONTENT_WRAPPER_SAMPLE = {
  content: `# Heap Data Structure

## Core Concepts

A **heap** is a complete binary tree stored as an array. Every parent node satisfies
the heap property relative to its children.

## Types

| Type | Property |
|------|----------|
| Max-heap | Parent ≥ children; root is maximum |
| Min-heap | Parent ≤ children; root is minimum |

## Array Representation

For a node at index \`i\`:
- Left child: \`2i + 1\`
- Right child: \`2i + 2\`
- Parent: \`⌊(i − 1) / 2⌋\`

## Complexity

| Operation | Time |
|-----------|------|
| Insert | O(log n) |
| Extract min/max | O(log n) |
| Peek min/max | O(1) |
| Build heap | O(n) |

## Applications

- Priority queues
- Heap sort — O(n log n) in-place
- Dijkstra / A* shortest-path algorithms
- Median maintenance with two heaps
`,
}

// ─── Config ───────────────────────────────────────────────────────────────────

export interface MockConfig {
  /** Artificial delay before responding (ms). Default 0. */
  delayMs?: number
  /** Throw a simulated error instead of returning data. */
  simulateError?: boolean
  /** Type of error to simulate when simulateError is true. Default 'unreachable'. */
  errorType?: LlmErrorType
  /** Message for the simulated error. */
  errorMessage?: string
  /** Return this exact object instead of the built-in sample — must pass the caller's Zod schema. */
  fixedResponse?: unknown
}

// ─── MockLlmClient ────────────────────────────────────────────────────────────

/**
 * Drop-in LlmClient that returns instant sample output without a running model.
 * Intended for development and Vitest tests only — never ships as the default provider.
 */
export class MockLlmClient implements LlmClient {
  readonly capabilities: LlmCapabilities = {
    maxContextTokens: 8192,
    structuredOutput: true,
  }

  private config: MockConfig

  constructor(config: MockConfig = {}) {
    this.config = config
  }

  async generateJson<T>(req: GenerateJsonRequest<T>): Promise<GenerateJsonResult<T>> {
    if (req.signal?.aborted) throw new LlmError('aborted', 'Aborted')

    if (this.config.delayMs) {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, this.config.delayMs)
        req.signal?.addEventListener('abort', () => {
          clearTimeout(t)
          reject(new LlmError('aborted', 'Aborted'))
        })
      })
    }

    if (req.signal?.aborted) throw new LlmError('aborted', 'Aborted')

    if (this.config.simulateError) {
      throw new LlmError(
        this.config.errorType ?? 'unreachable',
        this.config.errorMessage ?? 'Mock: simulated error',
      )
    }

    const candidates = [
      ...(this.config.fixedResponse !== undefined ? [this.config.fixedResponse] : []),
      QUIZ_SAMPLE,
      FLASHCARDS_SAMPLE,
      CONTENT_WRAPPER_SAMPLE,
    ]

    for (const candidate of candidates) {
      const result = req.schema.safeParse(candidate)
      if (result.success) return { data: result.data }
    }

    throw new LlmError('bad-json', 'Mock: no built-in sample matched the requested schema')
  }

  async checkHealth(): Promise<HealthResult> {
    return { ok: true, model: 'mock', latencyMs: 0 }
  }
}
