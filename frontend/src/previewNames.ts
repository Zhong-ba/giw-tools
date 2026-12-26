/* What an uploaded preview shows, judged by its file name. The name itself is used on the wiki unchanged. */

export type PreviewType = 'character' | 'enemy'
/** Something files are named after: they start with `start` when they show `name`. */
export interface Named { type: PreviewType; name: string; start: string }

/** A file's name without its extension. */
export const uploadName = (file: string) => file.replace(/\.[^.]*$/, '')

// Quotes, colons and the like cannot be in file names, so talents and enemies are compared without them.
const words = (name: string) => name.replace(/[_\s]+/g, ' ').replace(/[#<>[\]|{}:/\\?*"“”]/g, '').replace(/ +/g, ' ').replace(/[‘’]/g, "'").trim().toLowerCase()

/** The character or enemy a file is named after: the longest known start its name has. */
export function detectSubject(file: string, known: Named[]): Named | null {
  const stem = words(uploadName(file))
  let best: Named | null = null, length = 0
  for (const item of known) {
    const start = words(item.start)
    if (start.length > length && (stem === start || stem.startsWith(`${start} `))) { best = item; length = start.length }
  }
  return best
}

/** The extension of a still image as the file has it, or '' for anything else. */
export const imageExtension = (file: string) => /\.(png|jpe?g)$/i.exec(file)?.[1] ?? ''

/** What is wrong when a file's contents are not what its extension says; the wiki refuses those. */
export const formatProblem = (file: string, image: 'png' | 'jpeg' | undefined) => {
  const extension = imageExtension(file), named = extension ? extension.toLowerCase() === 'png' ? 'png' : 'jpeg' : undefined
  if (named === image) return ''
  return image ? `This is a ${image.toUpperCase()} image. Give it the right extension and add it again.` : 'This is a video, not an image. Give it the right extension and add it again.'
}

export const guessKind = (file: string): 'preview' | 'idle' => /(^|[\s_])idle([\s_]|$)/i.test(uploadName(file)) ? 'idle' : 'preview'

export const nameProblem = (name: string) =>
  // eslint-disable-next-line no-control-regex
  !name.replace(/[ ._]/g, '') ? 'The file has no name.' : /[#<>[\]|{}:/\\?*"\x00-\x1f]/.test(name)
    ? 'The wiki does not allow # < > [ ] | { } : / \\ ? * or quotes in file names. Rename the file and add it again.' : ''
