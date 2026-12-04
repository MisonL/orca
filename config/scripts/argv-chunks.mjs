// Split a path list into chunks that fit a command line: Windows caps one near 32K characters,
// and a large change set can name thousands of files.
export const MAX_PATH_ARGUMENT_CHARS = 24_000

export function chunkPaths(files, maxChars = MAX_PATH_ARGUMENT_CHARS) {
  const chunks = []
  let current = []
  let size = 0
  for (const file of files) {
    const cost = file.length + 1
    if (current.length > 0 && size + cost > maxChars) {
      chunks.push(current)
      current = []
      size = 0
    }
    current.push(file)
    size += cost
  }
  if (current.length > 0) {
    chunks.push(current)
  }
  return chunks
}
