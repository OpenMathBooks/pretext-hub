import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import type { DecodedIdToken } from "firebase-admin/auth";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { normalizeEmail } from "./utils";
import { invalidateBook } from "./access";
import { requireBookRole, jsonBody } from "./api";
import { parseEmailList } from "./apiAdmin";
import { parseLayout } from "./layout";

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
  const fileMeta = new Map<string, { size: number; updated: string | null }>();
  for (const f of objects) {
    if (f.name === prefix) continue;
    fileMeta.set(f.name.slice(prefix.length), {
      size: Number(f.metadata.size ?? 0),
      updated: (f.metadata.updated as string | undefined) ?? null,
    });
  }

  // The author's ordering first (skipping entries whose build/file is gone),
  // then anything published but not yet placed: builds, then files.
  const items: Array<Record<string, unknown>> = [];
  const placedBuilds = new Set<string>();
  const placedFiles = new Set<string>();
  for (const e of book.layout) {
    if (e.kind === "build") {
      if (!book.currentBuilds[e.key]) continue;
      placedBuilds.add(e.key);
      items.push({ ...e, published: book.currentBuilds[e.key] });
    } else if (e.kind === "file") {
      const meta = fileMeta.get(e.key);
      if (!meta) continue;
      placedFiles.add(e.key);
      items.push({ ...e, ...meta });
    } else {
      items.push({ ...e });
    }
  }
  for (const slot of Object.keys(book.currentBuilds).sort()) {
    if (placedBuilds.has(slot)) continue;
    items.push({ kind: "build", key: slot, title: "", description: "", published: book.currentBuilds[slot] });
  }
  for (const name of [...fileMeta.keys()].sort()) {
    if (placedFiles.has(name)) continue;
    items.push({ kind: "file", key: name, title: "", description: "", ...fileMeta.get(name) });
  }

  res.json({
    id: bookId,
    title: book.title,
    contactEmail: book.contactEmail,
    role,
    items,
  });
}

/**
 * PUT /api/books/{bookId}/layout  { layout: [...] } — authors and admins.
 *
 * Replaces the whole ordered list (headings, links, and the titles,
 * descriptions and positions of builds/files). Builds and files themselves
 * are only created/removed by the publish and delete endpoints.
 */
export async function handlePutLayout(
  req: Request,
  res: Response,
  claims: DecodedIdToken,
  bookId: string
): Promise<void> {
  const ok = await requireBookRole(res, claims, bookId, ["admin", "author"]);
  if (!ok) return;

  const layout = parseLayout(jsonBody(req).layout);
  if (!layout) {
    res.status(400).json({ error: "invalid layout" });
    return;
  }
  await getFirestore().doc(`books/${bookId}`).update({ layout });
  invalidateBook(bookId);
  res.json({ status: "ok" });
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
