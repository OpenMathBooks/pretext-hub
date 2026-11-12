import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import type { DecodedIdToken } from "firebase-admin/auth";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import * as logger from "firebase-functions/logger";
import { normalizeEmail } from "./utils";
import { invalidateBook } from "./access";
import { jsonBody } from "./api";

const BOOK_ID_RE = /^[a-z0-9_-]{1,60}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Sends 403 and returns false unless the session carries the admin claim. */
export function requireAdmin(res: Response, claims: DecodedIdToken): boolean {
  if (claims.admin === true) return true;
  res.status(403).json({ error: "admin only" });
  return false;
}

/** GET /api/admin/books — every book, for the admin dashboard section. */
export async function handleAdminListBooks(
  req: Request,
  res: Response,
  claims: DecodedIdToken
): Promise<void> {
  if (!requireAdmin(res, claims)) return;

  const snap = await getFirestore().collection("books").get();
  res.json({
    books: snap.docs
      .map((d) => ({
        id: d.id,
        title: (d.data().title ?? d.id) as string,
        authorEmails: (d.data().authorEmails ?? []) as string[],
        contactEmail: (d.data().contactEmail ?? null) as string | null,
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  });
}

/**
 * POST /api/admin/books  { id, title, authorEmails?, contactEmail? }
 *
 * Creates the book document — the one admin action every book starts with.
 * Author emails are normalized on write so the gatekeeper's comparisons
 * (which normalize the session email) always line up.
 */
export async function handleAdminCreateBook(
  req: Request,
  res: Response,
  claims: DecodedIdToken
): Promise<void> {
  if (!requireAdmin(res, claims)) return;

  const body = jsonBody(req);
  const id = typeof body.id === "string" ? body.id.trim().toLowerCase() : "";
  if (!BOOK_ID_RE.test(id)) {
    res.status(400).json({ error: "invalid book id (lowercase letters, digits, - and _)" });
    return;
  }
  const title = typeof body.title === "string" && body.title.trim() !== ""
    ? body.title.trim()
    : id;

  const authorEmails = parseEmailList(body.authorEmails);
  if (authorEmails === null) {
    res.status(400).json({ error: "invalid authorEmails" });
    return;
  }
  let contactEmail: string | null = null;
  if (typeof body.contactEmail === "string" && body.contactEmail.trim() !== "") {
    if (!EMAIL_RE.test(body.contactEmail.trim())) {
      res.status(400).json({ error: "invalid contactEmail" });
      return;
    }
    contactEmail = body.contactEmail.trim();
  }

  const ref = getFirestore().doc(`books/${id}`);
  try {
    await ref.create({
      title,
      authorEmails,
      contactEmail,
      currentBuilds: {},
      createdAt: FieldValue.serverTimestamp(),
      createdBy: claims.email ? normalizeEmail(claims.email) : null,
    });
  } catch (err) {
    if ((err as { code?: number }).code === 6 /* ALREADY_EXISTS */) {
      res.status(409).json({ error: "book already exists" });
      return;
    }
    throw err;
  }
  res.json({ status: "ok", id });
}

/**
 * Validate and normalize a list of author emails from a request body.
 * Returns null when the value is malformed. Exported for the PATCH
 * handler, which lets admins change a book's authors.
 */
export function parseEmailList(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") return null;
    const trimmed = item.trim();
    if (trimmed === "") continue;
    if (!EMAIL_RE.test(trimmed)) return null;
    out.push(normalizeEmail(trimmed));
  }
  return [...new Set(out)];
}

/**
 * POST /api/admin/books/delete  { id, confirm }
 *
 * Permanently deletes a book: its Firestore doc (with the instructors
 * subcollection) and every stored build and file under books/{id}/.
 * `confirm` must repeat the id, so a stray request can't wipe a book.
 */
export async function handleAdminDeleteBook(
  req: Request,
  res: Response,
  claims: DecodedIdToken
): Promise<void> {
  if (!requireAdmin(res, claims)) return;

  const body = jsonBody(req);
  const id = body.id;
  if (typeof id !== "string" || !BOOK_ID_RE.test(id) || body.confirm !== id) {
    res.status(400).json({ error: "invalid id or confirmation" });
    return;
  }

  const ref = getFirestore().doc(`books/${id}`);
  if (!(await ref.get()).exists) {
    res.status(404).json({ error: "no such book" });
    return;
  }

  // Firestore first: access is revoked the moment the doc is gone, even if
  // the storage cleanup below fails partway.
  await getFirestore().recursiveDelete(ref);
  invalidateBook(id);
  logger.info("book deleted", { bookId: id, by: claims.email });

  try {
    await getStorage().bucket().deleteFiles({ prefix: `books/${id}/` });
  } catch (err) {
    logger.warn("book delete: storage cleanup failed", { bookId: id, err });
  }
  res.json({ status: "ok" });
}
