import type { ChunkInput, ParsedPage } from './types'

const DEFAULT_MAX_CHARS = 1200

export interface ChunkOptions {
  maxChars?: number
  /**
   * When true, lines starting with `#` are treated as Markdown headings:
   * the heading text is stripped from the chunk body and stored in the
   * `heading` field instead. This avoids sending bare heading lines as
   * chunks while preserving the section context as metadata.
   *
   * Defaults to false so existing callers are unaffected.
   */
  detectHeadings?: boolean
}

/**
 * Split extracted pages into chunks that stay under `maxChars`, preserving the
 * source filename and page/slide number so citations survive.
 *
 * Splitting prefers paragraph boundaries, falls back to sentence boundaries for
 * oversized paragraphs, and hard-slices as a last resort so no chunk is wildly
 * larger than the limit.
 *
 * When detectHeadings is true, Markdown-style heading lines (`# … ` through
 * `###### …`) are removed from the text body and their content is recorded in
 * the `heading` field of every following chunk, until the next heading.
 */
export function chunkPages(
  pages: ParsedPage[],
  source: string,
  opts: ChunkOptions = {},
): ChunkInput[] {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS
  const detectHeadings = opts.detectHeadings ?? false
  const chunks: ChunkInput[] = []
  let currentHeading: string | undefined

  for (const { page, text } of pages) {
    const clean = normalize(text)
    if (!clean) continue

    let buf = ''
    let bufHeading: string | undefined

    const flush = () => {
      const t = buf.trim()
      if (t) {
        const chunk: ChunkInput = { source, page, text: t }
        if (bufHeading !== undefined) chunk.heading = bufHeading
        chunks.push(chunk)
      }
      buf = ''
      bufHeading = undefined
    }

    for (const para of clean.split(/\n{2,}/)) {
      const p = para.trim()
      if (!p) continue

      if (detectHeadings) {
        const headingMatch = p.match(/^(#{1,6})\s+(.+)/)
        if (headingMatch) {
          // Extract the heading text without the `#` markers
          const newHeading = headingMatch[2].trim()
          // Check if this paragraph contains only the heading line
          const bodyLines = p.split('\n').slice(1).join('\n').trim()
          if (!bodyLines) {
            // Pure heading line — flush any pending buffer, update tracker, skip as chunk
            flush()
            currentHeading = newHeading
            bufHeading = currentHeading
            continue
          }
          // Heading line followed by body text — update heading then process body
          flush()
          currentHeading = newHeading
          const bodyChunk = bodyLines
          if (bodyChunk.length > maxChars) {
            for (const piece of splitLong(bodyChunk, maxChars)) {
              const c: ChunkInput = { source, page, text: piece }
              if (currentHeading !== undefined) c.heading = currentHeading
              chunks.push(c)
            }
          } else {
            bufHeading = currentHeading
            buf = bodyChunk
          }
          continue
        }
      }

      if (p.length > maxChars) {
        flush()
        for (const piece of splitLong(p, maxChars)) {
          const c: ChunkInput = { source, page, text: piece }
          if (detectHeadings && currentHeading !== undefined) c.heading = currentHeading
          chunks.push(c)
        }
      } else if (buf && buf.length + 2 + p.length > maxChars) {
        flush()
        bufHeading = detectHeadings ? currentHeading : undefined
        buf = p
      } else {
        if (!buf) bufHeading = detectHeadings ? currentHeading : undefined
        buf = buf ? `${buf}\n\n${p}` : p
      }
    }
    flush()
  }

  return chunks
}

function normalize(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Split an oversized paragraph on sentence boundaries, hard-slicing if needed. */
function splitLong(para: string, maxChars: number): string[] {
  const out: string[] = []
  let buf = ''
  for (const sentence of para.split(/(?<=[.!?])\s+/)) {
    if (sentence.length > maxChars) {
      if (buf.trim()) out.push(buf.trim())
      buf = ''
      for (let i = 0; i < sentence.length; i += maxChars) {
        out.push(sentence.slice(i, i + maxChars))
      }
      continue
    }
    if (buf && buf.length + 1 + sentence.length > maxChars) {
      out.push(buf.trim())
      buf = sentence
    } else {
      buf = buf ? `${buf} ${sentence}` : sentence
    }
  }
  if (buf.trim()) out.push(buf.trim())
  return out
}
