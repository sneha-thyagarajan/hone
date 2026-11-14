import type { LlmCapabilities } from './provider'
import type { Section } from '@/features/agent/generateFile'

// ~4 chars/token is accurate for English prose; slightly conservative for code-heavy content
const CHARS_PER_TOKEN = 4

// Budget for system prompt text, user-prompt wrapper, and JSON response scaffolding
const PROMPT_OVERHEAD_TOKENS = 300

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN)
}

export function estimateSectionsTokens(sections: Section[]): number {
  return sections.reduce((sum, s) => sum + estimateTokens(s.text), 0)
}

/**
 * Returns true when all sections fit inside the model's usable context budget.
 * reserveForOutput should match the maxOutputTokens you intend to pass to generateJson.
 */
export function fitsInContext(
  sections: Section[],
  capabilities: LlmCapabilities,
  reserveForOutput: number,
): boolean {
  const available = capabilities.maxContextTokens - reserveForOutput - PROMPT_OVERHEAD_TOKENS
  if (available <= 0) return false
  return estimateSectionsTokens(sections) <= available
}

/**
 * Select sections that fit within the context budget using a first-fit approach.
 * Sections are included whole, in order, until the next one would exceed the budget.
 * If the very first section alone already exceeds the budget it is included truncated,
 * so the model always receives at least some material.
 *
 * Prefer this over truncateSectionsToFit — it gives the model complete coherent text
 * rather than uniformly degraded fragments.
 */
export function selectSectionsToFit(
  sections: Section[],
  capabilities: LlmCapabilities,
  reserveForOutput: number,
): Section[] {
  if (sections.length === 0) return []

  const available = capabilities.maxContextTokens - reserveForOutput - PROMPT_OVERHEAD_TOKENS
  if (available <= 0) return []

  const availableChars = available * CHARS_PER_TOKEN
  const selected: Section[] = []
  let usedChars = 0

  for (const section of sections) {
    const needed = section.text.length
    if (usedChars + needed <= availableChars) {
      selected.push(section)
      usedChars += needed
    } else if (selected.length === 0) {
      // First section is too large — truncate it so we always send something
      selected.push({
        ...section,
        text: section.text.slice(0, availableChars) + '\n[…truncated to fit context window]',
      })
      break
    } else {
      break
    }
  }

  return selected
}

/**
 * Truncate each section proportionally so the total fits inside the context budget.
 * Returns the original array unchanged if everything already fits.
 *
 * @deprecated Prefer selectSectionsToFit which preserves whole sections.
 */
export function truncateSectionsToFit(
  sections: Section[],
  capabilities: LlmCapabilities,
  reserveForOutput: number,
): Section[] {
  if (fitsInContext(sections, capabilities, reserveForOutput)) return sections

  const available = capabilities.maxContextTokens - reserveForOutput - PROMPT_OVERHEAD_TOKENS
  if (available <= 0) return []

  const availableChars = available * CHARS_PER_TOKEN
  const totalChars = sections.reduce((sum, s) => sum + s.text.length, 0)
  if (totalChars === 0) return sections

  const ratio = availableChars / totalChars
  return sections.map((s) => {
    const maxChars = Math.floor(s.text.length * ratio)
    if (s.text.length <= maxChars) return s
    return { ...s, text: s.text.slice(0, maxChars) + '\n[…truncated to fit context window]' }
  })
}
