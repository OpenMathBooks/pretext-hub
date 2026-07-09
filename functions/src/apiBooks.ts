import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import type { DecodedIdToken } from "firebase-admin/auth";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { normalizeEmail } from "./utils";
import { invalidateBook } from "./access";
import { requireBookRole, jsonBody } from "./api";
import { parseEmailList } from "./apiAdmin";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_TITLE_LEN = 200;

/**
 * The verified, normalized email for this session, or null. Every
 * email-based lookup in the API must start here — same rule as access.ts.
 */
function verifiedEmail(claims: DecodedIdToken): string | null {
  return claims.email_verified === true && claims.email ? normalizeEmail(claims.email) : null;
}

/**
 * GET /api/me — who am I and which books can I see?
 *
 * authorBooks comes from books.authorEmails (array-contains); instructorBooks
 * from a collection-group query on instructors.email (indexed via
 * firestore.indexes.json fieldOverrides).
 */
export async function handleMe(
  req: Request,
  res: Response,
  claims: DecodedIdToken
): Promise<void> {
  const db = getFirestore();
  const email = verifiedEmail(claims);

  const authorBooks: Array<{ id: string; title: string }> = [];
  const instructorBooks: Array<{ id: string; title: string }> = [];

  if (email) {
    const authorSnap = await db
      .collection("books")
      .where("authorEmails", "array-contains", email)
      .get();
    for (const doc of authorSnap.docs) {
      authorBooks.push({ id: doc.id, title: (doc.data().title ?? doc.id) as string });
    }

    const instrSnap = await db.collectionGroup("instructors").where("email", "==", email).get();
    const authorIds = new Set(authorBooks.map((b) => b.id));
    const bookRefs = instrSnap.docs
      .map((d) => d.ref.parent.parent)
      .filter((ref): ref is FirebaseFirestore.DocumentReference => ref !== null)
      .filter((ref) => !authorIds.has(ref.id));
    if (bookRefs.length > 0) {
      const bookDocs = await db.getAll(...bookRefs);
      for (const doc of bookDocs) {
        if (doc.exists) {
          instructorBooks.push({ id: doc.id, title: (doc.data()?.title ?? doc.id) as string });
        }
      }
    }
  }

  res.json({
    email: claims.email ?? null,
    admin: claims.admin === true,
    authorBooks,
    instructorBooks,
  });
}

/**
 * GET /api/books/{bookId} — metadata + live builds for anyone with access.
 * Powers the /book/{bookId} materials index and the dashboard book cards.
 */
export async function handleGetBook(
  req: Request,
  res: Response,
  claims: DecodedIdToken,
  bookId: string
): Promise<void> {
  const ok = await requireBookRole(res, claims, bookId, ["admin", "author", "instructor"]);
  if (!ok) return;
  const { book, role } = ok;

  // Standalone files live flat under books/{id}/files/ and are served at
  // /b/{id}/files/{name}. 1000 is a sanity cap, not pagination.
  const prefix = `books/${bookId}/files/`;
  const [objects] = await getStorage().bucket().getFiles({ prefix, maxResults: 1000 });
  const files = objects
    .filter((f) => f.name !== prefix)
    .map((f) => ({
      name: f.name.slice(prefix.length),
      size: Number(f.metadata.size ?? 0),
      updated: f.metadata.updated ?? null,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  res.json({
    id: bookId,
    title: book.title,
    contactEmail: book.contactEmail,
    role,
    builds: Object.entries(book.currentBuilds)
      .map(([slot, ts]) => ({ slot, published: ts }))
      .sort((a, b) => a.slot.localeCompare(b.slot)),
    files,
  });
}

/**
 * PATCH /api/books/{bookId}  { title?, contactEmail? } — authors and admins.
 * contactEmail: null clears it.
 */
export async function handlePatchBook(
  req: Request,
  res: Response,
  claims: DecodedIdToken,
  bookId: string
): Promise<void> {
  const ok = await requireBookRole(res, claims, bookId, ["admin", "author"]);
  if (!ok) return;

  const body = jsonBody(req);
  const updates: Record<string, unknown> = {};

  if ("title" in body) {
    if (typeof body.title !== "string" || body.title.trim() === "" ||
        body.title.length > MAX_TITLE_LEN) {
      res.status(400).json({ error: "invalid title" });
      return;
    }
    updates.title = body.title.trim();
  }
  if ("contactEmail" in body) {
    if (body.contactEmail === null || body.contactEmail === "") {
      updates.contactEmail = null;
    } else if (typeof body.contactEmail === "string" && EMAIL_RE.test(body.contactEmail.trim())) {
      updates.contactEmail = body.contactEmail.trim();
    } else {
      res.status(400).json({ error: "invalid contactEmail" });
      return;
    }
  }
  if ("authorEmails" in body) {
    // Changing who counts as an author is an admin action, not an author one.
    if (claims.admin !== true) {
      res.status(403).json({ error: "only admins can change authors" });
      return;
    }
    const authorEmails = parseEmailList(body.authorEmails);
    if (authorEmails === null) {
      res.status(400).json({ error: "invalid authorEmails" });
      return;
    }
    updates.authorEmails = authorEmails;
  }
  if (Object.keys(updates).length === 0) {
    res.status(400).json({ error: "nothing to update" });
    return;
  }

  await getFirestore().doc(`books/${bookId}`).update(updates);
  invalidateBook(bookId);
  res.json({ status: "ok" });
}

/** GET /api/books/{bookId}/instructors — authors and admins. */
export async function handleListInstructors(
  req: Request,
  res: Response,
  claims: DecodedIdToken,
  bookId: string
): Promise<void> {
  const ok = await requireBookRole(res, claims, bookId, ["admin", "author"]);
  if (!ok) return;

  const snap = await getFirestore().collection(`books/${bookId}/instructors`).get();
  res.json({
    instructors: snap.docs
      .map((d) => ({
        email: d.id,
        addedBy: (d.data().addedBy ?? null) as string | null,
        addedAt: d.data().addedAt?.toDate?.()?.toISOString() ?? null,
      }))
      .sort((a, b) => a.email.localeCompare(b.email)),
  });
}

/**
 * POST /api/books/{bookId}/instructors  { email } — authors and admins.
 *
 * The doc ID is the normalized email (trim + lowercase + Gmail-dot strip):
 * the gatekeeper looks instructors up by that exact ID, so anything that
 * writes here MUST normalize the same way.
 */
export async function handleAddInstructor(
  req: Request,
  res: Response,
  claims: DecodedIdToken,
  bookId: string
): Promise<void> {
  const ok = await requireBookRole(res, claims, bookId, ["admin", "author"]);
  if (!ok) return;

  const raw = jsonBody(req).email;
  if (typeof raw !== "string" || !EMAIL_RE.test(raw.trim())) {
    res.status(400).json({ error: "invalid email" });
    return;
  }
  const email = normalizeEmail(raw);

  await getFirestore().doc(`books/${bookId}/instructors/${email}`).set({
    // Duplicated into a field so /api/me can collection-group query it.
    email,
    addedBy: claims.email ? normalizeEmail(claims.email) : null,
    addedAt: FieldValue.serverTimestamp(),
  });
  invalidateBook(bookId);
  res.json({ status: "ok", email });
}

/** POST /api/books/{bookId}/instructors/remove  { email } — authors and admins. */
export async function handleRemoveInstructor(
  req: Request,
  res: Response,
  claims: DecodedIdToken,
  bookId: string
): Promise<void> {
  const ok = await requireBookRole(res, claims, bookId, ["admin", "author"]);
  if (!ok) return;

  const raw = jsonBody(req).email;
  if (typeof raw !== "string" || raw.trim() === "") {
    res.status(400).json({ error: "invalid email" });
    return;
  }
  const email = normalizeEmail(raw);

  await getFirestore().doc(`books/${bookId}/instructors/${email}`).delete();
  invalidateBook(bookId);
  res.json({ status: "ok" });
}
