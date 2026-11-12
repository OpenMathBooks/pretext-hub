import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import type { DecodedIdToken } from "firebase-admin/auth";
import { getFirestore, FieldPath, FieldValue } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import * as logger from "firebase-functions/logger";
import { invalidateBook } from "./access";
import { requireBookRole, jsonBody } from "./api";
import { SLOT_RE, validRelativePath } from "./utils";
import { mutateLayout } from "./layout";

// Build IDs are server-generated ISO timestamps; clients echo them back.
const BUILD_ID_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;

const MAX_FILES_PER_SIGN = 500;
const MAX_TITLE_LEN = 200;
const UPLOAD_URL_TTL_MS = 60 * 60 * 1000;

interface SignRequestFile {
  path: string;
  contentType: string;
}

/** Parse and validate the files array of a sign request. Null = malformed. */
function parseSignFiles(value: unknown): SignRequestFile[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FILES_PER_SIGN) {
    return null;
  }
  const out: SignRequestFile[] = [];
  for (const item of value) {
    const path = (item as { path?: unknown })?.path;
    if (!validRelativePath(path)) return null;
    const ct = (item as { contentType?: unknown })?.contentType;
    out.push({
      path,
      contentType:
        typeof ct === "string" && ct.length > 0 && ct.length < 200
          ? ct
          : "application/octet-stream",
    });
  }
  return out;
}

/**
 * Sign a PUT URL per file under `prefix`. The URL is bound to the content
 * type, so the client must send exactly that Content-Type header.
 */
async function signUploadUrls(
  prefix: string,
  files: SignRequestFile[]
): Promise<Record<string, string>> {
  const bucket = getStorage().bucket();
  const expires = Date.now() + UPLOAD_URL_TTL_MS;
  const urls: Record<string, string> = {};
  await Promise.all(
    files.map(async (f) => {
      const [url] = await bucket.file(`${prefix}${f.path}`).getSignedUrl({
        version: "v4",
        action: "write",
        expires,
        contentType: f.contentType,
      });
      urls[f.path] = url;
    })
  );
  return urls;
}

/**
 * POST /api/books/{id}/publish/start  { slot }
 *
 * Begins a build upload. The returned buildId names the target directory
 * books/{id}/builds/{slot}/{buildId}/ — nothing is live until finish
 * flips currentBuilds[slot], so half-finished uploads are invisible.
 */
export async function handlePublishStart(
  req: Request,
  res: Response,
  claims: DecodedIdToken,
  bookId: string
): Promise<void> {
  const ok = await requireBookRole(res, claims, bookId, ["admin", "author"]);
  if (!ok) return;

  const slot = jsonBody(req).slot;
  if (typeof slot !== "string" || !SLOT_RE.test(slot)) {
    res.status(400).json({ error: "invalid slot (lowercase letters, digits, - and _; not 'files')" });
    return;
  }
  res.json({ status: "ok", buildId: new Date().toISOString() });
}

/** POST /api/books/{id}/publish/sign  { slot, buildId, files: [{path, contentType?}] } */
export async function handlePublishSign(
  req: Request,
  res: Response,
  claims: DecodedIdToken,
  bookId: string
): Promise<void> {
  const ok = await requireBookRole(res, claims, bookId, ["admin", "author"]);
  if (!ok) return;

  const body = jsonBody(req);
  const slot = body.slot;
  const buildId = body.buildId;
  if (typeof slot !== "string" || !SLOT_RE.test(slot) ||
      typeof buildId !== "string" || !BUILD_ID_RE.test(buildId)) {
    res.status(400).json({ error: "invalid slot or buildId" });
    return;
  }
  const files = parseSignFiles(body.files);
  if (!files) {
    res.status(400).json({ error: `invalid files (1-${MAX_FILES_PER_SIGN} relative paths)` });
    return;
  }

  const urls = await signUploadUrls(`books/${bookId}/builds/${slot}/${buildId}/`, files);
  res.json({ status: "ok", urls });
}

/**
 * POST /api/books/{id}/publish/finish  { slot, buildId, title? }
 *
 * Verifies the upload actually contains an index.html, atomically points
 * currentBuilds[slot] at it, then prunes stale build directories — keeping
 * the new build and the one it replaced (manual rollback: point
 * currentBuilds back via the Firestore console).
 */
export async function handlePublishFinish(
  req: Request,
  res: Response,
  claims: DecodedIdToken,
  bookId: string
): Promise<void> {
  const ok = await requireBookRole(res, claims, bookId, ["admin", "author"]);
  if (!ok) return;

  const body = jsonBody(req);
  const slot = body.slot;
  const buildId = body.buildId;
  if (typeof slot !== "string" || !SLOT_RE.test(slot) ||
      typeof buildId !== "string" || !BUILD_ID_RE.test(buildId)) {
    res.status(400).json({ error: "invalid slot or buildId" });
    return;
  }

  const title = parseTitle(body.title);
  if (title === undefined) {
    res.status(400).json({ error: "invalid title" });
    return;
  }

  const bucket = getStorage().bucket();
  const buildPrefix = `books/${bookId}/builds/${slot}/${buildId}/`;
  const [indexExists] = await bucket.file(`${buildPrefix}index.html`).exists();
  if (!indexExists) {
    res.status(400).json({ error: "build has no index.html at its root — nothing activated" });
    return;
  }

  const previous = ok.book.currentBuilds[slot];
  if (title) {
    // Name the slot in the layout (adding it at the end if it's new). A
    // blank title on republish keeps whatever name and place it already has.
    await mutateLayout(bookId, (layout) => {
      const existing = layout.find((e) => e.kind === "build" && e.key === slot);
      if (existing) {
        existing.title = title;
        return layout;
      }
      return [...layout, { kind: "build", key: slot, title, description: "" }];
    }, [[new FieldPath("currentBuilds", slot), buildId]]);
  } else {
    await getFirestore().doc(`books/${bookId}`).update(new FieldPath("currentBuilds", slot), buildId);
  }
  invalidateBook(bookId);

  // Best-effort prune; a failure here never un-publishes the build.
  try {
    const slotPrefix = `books/${bookId}/builds/${slot}/`;
    const [objects] = await bucket.getFiles({ prefix: slotPrefix });
    const stale = new Set<string>();
    for (const obj of objects) {
      const dir = obj.name.slice(slotPrefix.length).split("/")[0];
      if (dir && dir !== buildId && dir !== previous) stale.add(dir);
    }
    for (const dir of stale) {
      await bucket.deleteFiles({ prefix: `${slotPrefix}${dir}/` });
    }
  } catch (err) {
    logger.warn("build prune failed", { bookId, slot, err });
  }

  res.json({ status: "ok", slot, buildId });
}

/** POST /api/books/{id}/files/sign  { files: [{path, contentType?}] } */
export async function handleFilesSign(
  req: Request,
  res: Response,
  claims: DecodedIdToken,
  bookId: string
): Promise<void> {
  const ok = await requireBookRole(res, claims, bookId, ["admin", "author"]);
  if (!ok) return;

  const files = parseSignFiles(jsonBody(req).files);
  if (!files) {
    res.status(400).json({ error: `invalid files (1-${MAX_FILES_PER_SIGN} relative paths)` });
    return;
  }
  const urls = await signUploadUrls(`books/${bookId}/files/`, files);
  res.json({ status: "ok", urls });
}

/** POST /api/books/{id}/files/delete  { path } — idempotent. */
export async function handleFilesDelete(
  req: Request,
  res: Response,
  claims: DecodedIdToken,
  bookId: string
): Promise<void> {
  const ok = await requireBookRole(res, claims, bookId, ["admin", "author"]);
  if (!ok) return;

  const path = jsonBody(req).path;
  if (!validRelativePath(path)) {
    res.status(400).json({ error: "invalid path" });
    return;
  }
  try {
    await getStorage().bucket().file(`books/${bookId}/files/${path}`).delete();
  } catch (err) {
    if ((err as { code?: number }).code !== 404) throw err;
  }
  await mutateLayout(bookId, (layout) =>
    layout.filter((e) => !(e.kind === "file" && e.key === path)));
  invalidateBook(bookId);
  res.json({ status: "ok" });
}

/**
 * POST /api/books/{id}/builds/delete  { slot } — unpublish a build slot and
 * delete every stored build under it (including the rollback copy).
 */
export async function handleBuildDelete(
  req: Request,
  res: Response,
  claims: DecodedIdToken,
  bookId: string
): Promise<void> {
  const ok = await requireBookRole(res, claims, bookId, ["admin", "author"]);
  if (!ok) return;

  const slot = jsonBody(req).slot;
  if (typeof slot !== "string" || !SLOT_RE.test(slot)) {
    res.status(400).json({ error: "invalid slot" });
    return;
  }

  // Unpublish first so the slot stops serving even if storage cleanup fails.
  await mutateLayout(
    bookId,
    (layout) => layout.filter((e) => !(e.kind === "build" && e.key === slot)),
    [[new FieldPath("currentBuilds", slot), FieldValue.delete()]]
  );
  invalidateBook(bookId);

  try {
    await getStorage().bucket().deleteFiles({ prefix: `books/${bookId}/builds/${slot}/` });
  } catch (err) {
    logger.warn("build delete: storage cleanup failed", { bookId, slot, err });
  }
  res.json({ status: "ok" });
}

/**
 * Optional display title from a request body: null when absent or blank,
 * the trimmed string when valid, undefined when malformed.
 */
function parseTitle(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > MAX_TITLE_LEN) return undefined;
  const t = value.trim();
  return t === "" ? null : t;
}
