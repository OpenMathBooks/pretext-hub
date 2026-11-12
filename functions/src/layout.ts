import { getFirestore, FieldPath } from "firebase-admin/firestore";
import { SLOT_RE, validRelativePath } from "./utils";

/**
 * A book's materials page is one ordered list, stored as books/{id}.layout.
 *
 * build/file entries reference things that exist elsewhere (a slot in
 * currentBuilds, an object under files/); their entry only adds a title,
 * description and position. Builds and files with no entry still show up —
 * readers append them at the end — so uploads never go missing.
 */
export type LayoutEntry =
  | { kind: "heading"; id: string; title: string }
  | { kind: "build"; key: string; title: string; description: string }
  | { kind: "file"; key: string; title: string; description: string }
  | { kind: "link"; id: string; title: string; url: string; description: string };

export const MAX_TITLE_LEN = 200;
const MAX_DESCRIPTION_LEN = 500;
const MAX_URL_LEN = 2000;
const MAX_ENTRIES = 500;
const ID_RE = /^[a-z0-9]{4,24}$/;

function str(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.length > max) return null;
  return value.trim();
}

function httpUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_URL_LEN) return null;
  try {
    const u = new URL(value.trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

/** Validate one entry; null when malformed. Output has no undefined fields. */
function sanitizeEntry(raw: unknown): LayoutEntry | null {
  if (typeof raw !== "object" || raw === null) return null;
  const e = raw as Record<string, unknown>;
  const title = str(e.title, MAX_TITLE_LEN);
  const description = str(e.description, MAX_DESCRIPTION_LEN);
  if (title === null || description === null) return null;

  switch (e.kind) {
    case "heading":
      if (typeof e.id !== "string" || !ID_RE.test(e.id) || title === "") return null;
      return { kind: "heading", id: e.id, title };
    case "build":
      if (typeof e.key !== "string" || !SLOT_RE.test(e.key)) return null;
      return { kind: "build", key: e.key, title, description };
    case "file":
      if (!validRelativePath(e.key)) return null;
      return { kind: "file", key: e.key, title, description };
    case "link": {
      const url = httpUrl(e.url);
      if (typeof e.id !== "string" || !ID_RE.test(e.id) || title === "" || url === null) return null;
      return { kind: "link", id: e.id, title, url, description };
    }
    default:
      return null;
  }
}

function entryKey(e: LayoutEntry): string {
  return e.kind === "build" || e.kind === "file" ? `${e.kind}:${e.key}` : `id:${e.id}`;
}

/** Strict parse of a client-submitted layout: null if anything is invalid. */
export function parseLayout(value: unknown): LayoutEntry[] | null {
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) return null;
  const out: LayoutEntry[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    const e = sanitizeEntry(raw);
    if (!e) return null;
    const k = entryKey(e);
    if (seen.has(k)) return null;
    seen.add(k);
    out.push(e);
  }
  return out;
}

/** Lenient read of a stored layout: drops anything malformed. */
export function readLayout(value: unknown): LayoutEntry[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  return value
    .map(sanitizeEntry)
    .filter((e): e is LayoutEntry => {
      if (!e || seen.has(entryKey(e))) return false;
      seen.add(entryKey(e));
      return true;
    });
}

/** Title an author gave a build slot, or "" if none. */
export function buildTitle(layout: LayoutEntry[], slot: string): string {
  const e = layout.find((x) => x.kind === "build" && x.key === slot);
  return e && e.kind === "build" ? e.title : "";
}

/**
 * Read-modify-write the layout in a transaction, optionally alongside other
 * field updates (e.g. clearing currentBuilds[slot] when a build is deleted).
 */
export async function mutateLayout(
  bookId: string,
  fn: (layout: LayoutEntry[]) => LayoutEntry[],
  extra: Array<[FieldPath, unknown]> = []
): Promise<void> {
  const db = getFirestore();
  const ref = db.doc(`books/${bookId}`);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return;
    const layout = fn(readLayout(snap.data()?.layout));
    tx.update(ref, "layout", layout, ...extra.flat());
  });
}
