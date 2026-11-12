import { getFirestore } from "firebase-admin/firestore";
import { normalizeEmail } from "./utils";
import { readLayout } from "./layout";
import type { LayoutEntry } from "./layout";
import type { DecodedIdToken } from "firebase-admin/auth";


/** Book metadata needed per request (fetched once, cached per instance). */
export interface BookInfo {
  exists: boolean;
  title: string;
  authorEmails: string[];
  contactEmail: string | null;
  /** buildSlot -> timestamp directory of the live build, e.g. { solutions: "2026-07-01T..." } */
  currentBuilds: Record<string, string>;
  /** Ordered materials list with titles/descriptions (see layout.ts). */
  layout: LayoutEntry[];
}

export interface AccessDecision {
  allowed: boolean;
  role: "admin" | "author" | "instructor" | null;
}

// Per-instance caches. An HTML page load pulls dozens of assets; without
// this, every asset would cost Firestore reads. 60s also bounds how long a
// removed instructor keeps access.
const TTL_MS = 60_000;
const bookCache = new Map<string, { value: BookInfo; expires: number }>();
const decisionCache = new Map<string, { value: AccessDecision; expires: number }>();

export async function getBook(bookId: string): Promise<BookInfo> {
  const cached = bookCache.get(bookId);
  if (cached && cached.expires > Date.now()) return cached.value;

  const snap = await getFirestore().doc(`books/${bookId}`).get();
  const data = snap.data();
  const value: BookInfo = snap.exists && data
    ? {
        exists: true,
        title: (data.title ?? bookId) as string,
        authorEmails: ((data.authorEmails ?? []) as string[]).map(normalizeEmail),
        contactEmail: (data.contactEmail ?? null) as string | null,
        currentBuilds: (data.currentBuilds ?? {}) as Record<string, string>,
        layout: readLayout(data.layout),
      }
    : {
        exists: false, title: "", authorEmails: [], contactEmail: null,
        currentBuilds: {}, layout: [],
      };

  bookCache.set(bookId, { value, expires: Date.now() + TTL_MS });
  return value;
}

/**
 * Drop cached state for a book on THIS instance. Called after the API
 * mutates a book so the writer sees their change immediately; other
 * instances converge within TTL_MS.
 */
export function invalidateBook(bookId: string): void {
  bookCache.delete(bookId);
  for (const key of decisionCache.keys()) {
    if (key.endsWith(`:${bookId}`)) decisionCache.delete(key);
  }
}

/** Cached wrapper — the actual decision logic lives in decideAccess below. */
export async function checkAccess(
  claims: DecodedIdToken,
  bookId: string,
  book: BookInfo
): Promise<AccessDecision> {
  const key = `${claims.uid}:${bookId}`;
  const cached = decisionCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;

  const value = await decideAccess(claims, bookId, book);
  decisionCache.set(key, { value, expires: Date.now() + TTL_MS });
  return value;
}

/**
 * The trust model of the whole site, in one function.
 *
 * A signed-in user may access a book's materials if ANY of:
 *   1. They are an admin — session claims carry a custom claim
 *      `admin: true` (set once by the bootstrap script).
 *   2. They are an author of this book — their verified email appears in
 *      `book.authorEmails` (admin-assigned, already fetched for you).
 *   3. They are an allowlisted instructor — a doc exists at
 *      `books/{bookId}/instructors/{email}` where the doc ID is the
 *      normalized (trimmed, lowercased) email.
 *
 * Relevant facts about `claims` (a verified session cookie's payload):
 *   - `claims.email` — may be undefined; NOT normalized.
 *   - `claims.email_verified` — boolean; design doc requires this to be
 *     true before any email-based match (rules out spoofed emails from
 *     exotic providers).
 *   - `claims.admin` — custom claim, only present for admins.
 *
 * Normalization matters: authors type these emails into a dashboard, so
 * both sides of every comparison go through normalizeEmail (trim +
 * lowercase + Gmail-dot stripping). Anything that WRITES emails to
 * Firestore (dashboard, seed scripts) must use the same function.
 */
async function decideAccess(
  claims: DecodedIdToken,
  bookId: string,
  book: BookInfo
): Promise<AccessDecision> {
  // If the user is an admin, they have access to everything.
  if (claims.admin) {
    return { allowed: true, role: "admin" };
  }
  // If they are the author of the book, they have access to everything.
  if (claims.email_verified && claims.email) {
    const normalizedEmail = normalizeEmail(claims.email);
    if (book.authorEmails.includes(normalizedEmail)) {
      return { allowed: true, role: "author" };
    }
  }
  // If they are an allowlisted instructor, they have access to everything.
  if (claims.email_verified && claims.email) {
    const normalizedEmail = normalizeEmail(claims.email);
    const snap = await getFirestore()
      .doc(`books/${bookId}/instructors/${normalizedEmail}`)
      .get();
    if (snap.exists) {
      return { allowed: true, role: "instructor" };
    }
  }
  // Otherwise, they are not allowed to access this book.
  return { allowed: false, role: null };
}
