/**
 * Shared local-file intake for the training and tournament config importers:
 * bound the read before parsing and map every failure onto the caller's own
 * error class so UI `instanceof` dispatch stays unchanged.
 */

function readFileText(file: File): Promise<string> {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onabort = reader.onerror = () =>
      reject(reader.error ?? new Error('The file could not be read.'));
    reader.readAsText(file);
  });
}

/** Read a bounded local JSON file, rejecting oversized or unreadable input. */
export async function readConfigFileJson(
  file: File,
  maxBytes: number,
  createError: (message: string) => Error,
): Promise<unknown> {
  if (file.size > maxBytes) {
    throw createError('The configuration file is too large.');
  }
  let text: string;
  try {
    text = await readFileText(file);
  } catch {
    throw createError('The configuration file could not be read.');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw createError('The configuration is not valid JSON.');
  }
}
