// SQL helpers shared by every module.

/** Database-clock milliseconds. julianday works on every SQLite version, so the
 *  design doesn't depend on unixepoch('subsec') (design §2.2, review 1 M6). */
export const NOW_MS = "CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)";

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Server-generated IDs may be inlined into SQL only after this check. */
export function sqlId(id: string): string {
  if (!uuidPattern.test(id)) throw new Error("Refusing to inline a non-UUID identifier");
  return `'${id}'`;
}

export function newId(): string {
  return crypto.randomUUID();
}
