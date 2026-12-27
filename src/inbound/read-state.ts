import { readFile } from "node:fs/promises";

/**
 * Preserve the empty-state fallback for missing or invalid JSON without
 * depending on the removed json-store.readJsonFileWithFallback export.
 * Both the recording index and the cursor file are top-level objects.
 */
export async function readStateObject<T extends object>(path: string): Promise<T | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as T;
  } catch (err) {
    if (!(err instanceof SyntaxError) && (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return undefined;
}
