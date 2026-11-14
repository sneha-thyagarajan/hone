import { describe, expect, it } from 'vitest'
import { chunkPages } from '../chunker'
import type { ParsedPage } from '../types'

describe('chunkPages', () => {
  it('returns no chunks for empty input', () => {
    expect(chunkPages([], 'f.pdf')).toEqual([])
  })

  it('skips blank pages', () => {
    const pages: ParsedPage[] = [
      { page: 1, text: '   \n\n  ' },
      { page: 2, text: 'Real content' },
    ]
    const chunks = chunkPages(pages, 'f.pdf')
    expect(chunks).toHaveLength(1)
    expect(chunks[0].page).toBe(2)
  })

  it('keeps source and page on every chunk', () => {
    const chunks = chunkPages([{ page: 7, text: 'Heaps are complete binary trees.' }], 'ds.pdf')
    expect(chunks).toMatchObject([{ source: 'ds.pdf', page: 7, text: 'Heaps are complete binary trees.' }])
  })

  it('normalizes CRLF and collapses blank lines', () => {
    const chunks = chunkPages([{ page: 1, text: 'a\r\n\r\n\r\n\r\nb' }], 'f.txt')
    expect(chunks).toHaveLength(1)
    expect(chunks[0].text).toBe('a\n\nb')
  })

  it('splits long text into multiple chunks under the limit', () => {
    const para = Array.from({ length: 20 }, (_, i) => `Sentence number ${i} here.`).join(' ')
    const chunks = chunkPages([{ page: 1, text: para }], 'f.pdf', { maxChars: 80 })
    expect(chunks.length).toBeGreaterThan(1)
    for (const c of chunks) {
      expect(c.text.length).toBeLessThanOrEqual(80)
      expect(c.page).toBe(1)
    }
  })

  it('preserves page numbers across multiple pages', () => {
    const chunks = chunkPages(
      [
        { page: 1, text: 'one' },
        { page: 2, text: 'two' },
        { page: 3, text: 'three' },
      ],
      'f.pdf',
    )
    expect(chunks.map((c) => c.page)).toEqual([1, 2, 3])
    expect(chunks.map((c) => c.text)).toEqual(['one', 'two', 'three'])
  })

  it('hard-slices a single oversized word', () => {
    const chunks = chunkPages([{ page: 1, text: 'x'.repeat(250) }], 'f.pdf', { maxChars: 100 })
    expect(chunks).toHaveLength(3)
    expect(chunks.every((c) => c.text.length <= 100)).toBe(true)
  })

  it('packs multiple short paragraphs into one chunk', () => {
    const chunks = chunkPages([{ page: 1, text: 'a\n\nb\n\nc' }], 'f.md', { maxChars: 1000 })
    expect(chunks).toHaveLength(1)
    expect(chunks[0].text).toBe('a\n\nb\n\nc')
  })

  it('does not add heading property without detectHeadings', () => {
    const chunks = chunkPages([{ page: 1, text: '# Title\n\nBody text here.' }], 'f.md')
    // Default: detectHeadings=false — heading line is kept in the text, no heading metadata
    expect(chunks.some((c) => c.heading !== undefined)).toBe(false)
  })
})

describe('chunkPages — detectHeadings', () => {
  it('extracts a heading-only line as metadata and skips it as chunk text', () => {
    const chunks = chunkPages(
      [{ page: 1, text: '# Introduction\n\nSome body text here.' }],
      'f.md',
      { detectHeadings: true },
    )
    expect(chunks).toHaveLength(1)
    expect(chunks[0].text).toBe('Some body text here.')
    expect(chunks[0].heading).toBe('Introduction')
  })

  it('attaches heading to all following chunks until the next heading', () => {
    const text = '## Chapter One\n\nFirst paragraph.\n\nSecond paragraph.\n\n## Chapter Two\n\nThird paragraph.'
    const chunks = chunkPages([{ page: 1, text }], 'notes.md', { detectHeadings: true })
    const ch1 = chunks.filter((c) => c.heading === 'Chapter One')
    const ch2 = chunks.filter((c) => c.heading === 'Chapter Two')
    expect(ch1.length).toBeGreaterThan(0)
    expect(ch2.length).toBeGreaterThan(0)
    expect(ch1.every((c) => c.text !== 'Chapter One')).toBe(true)
    expect(ch2.every((c) => c.text !== 'Chapter Two')).toBe(true)
  })

  it('handles a heading followed immediately by another heading', () => {
    const text = '# Alpha\n\n# Beta\n\nBeta content.'
    const chunks = chunkPages([{ page: 1, text }], 'f.md', { detectHeadings: true })
    // Alpha has no body → no chunk for it; Beta has body → one chunk
    expect(chunks).toHaveLength(1)
    expect(chunks[0].heading).toBe('Beta')
    expect(chunks[0].text).toBe('Beta content.')
  })

  it('handles documents with no headings — no heading property set', () => {
    const chunks = chunkPages(
      [{ page: 1, text: 'Just plain text with no headings at all.' }],
      'f.txt',
      { detectHeadings: true },
    )
    expect(chunks).toHaveLength(1)
    expect(chunks[0].heading).toBeUndefined()
  })

  it('preserves page numbers alongside heading metadata', () => {
    const pages = [
      { page: 3, text: '## Deep Dive\n\nDetailed content on page three.' },
    ]
    const chunks = chunkPages(pages, 'lecture.md', { detectHeadings: true })
    expect(chunks[0].page).toBe(3)
    expect(chunks[0].heading).toBe('Deep Dive')
  })
})
