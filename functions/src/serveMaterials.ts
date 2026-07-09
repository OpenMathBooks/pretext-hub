import { onRequest } from "firebase-functions/v2/https";
import { getAuth } from "firebase-admin/auth";
import { getStorage } from "firebase-admin/storage";
import type { DecodedIdToken } from "firebase-admin/auth";
import { parse as parseCookies } from "cookie";
import { lookup as mimeLookup } from "mime-types";
import { getBook, checkAccess } from "./access";
import { notFoundPage, deniedPage } from "./pages";

// Hosting rewrites cap function responses at 32 MB; anything bigger gets a
// short-lived signed URL instead of a stream.
const MAX_STREAM_BYTES = 25 * 1024 * 1024;
const SIGNED_URL_TTL_MS = 15 * 60 * 1000;

/**
 * GET /b/{bookId}/{...path} — every materials request flows through here.
 *
 * URL → Storage object mapping:
 *   /b/{book}/files/{name}      → books/{book}/files/{name}          (standalone files)
 *   /b/{book}/{slot}/{...rest}  → books/{book}/builds/{slot}/{ts}/{...rest}
 *                                 where ts = book.currentBuilds[slot] (HTML builds)
 */
export const serveMaterials = onRequest({ memory: "256MiB" }, async (req, res) => {
  const match = req.path.match(/^\/b\/([A-Za-z0-9_-]+)(\/.*)?$/);
  if (!match) {
    notFoundPage(res);
    return;
  }
  const bookId = match[1].toLowerCase();
  let rest = match[2] ?? "";

  // --- Authenticate ---------------------------------------------------
  const sessionCookie = parseCookies(req.headers.cookie ?? "")["__session"];
  let claims: DecodedIdToken;
  try {
    claims = await getAuth().verifySessionCookie(sessionCookie ?? "");
  } catch {
    res.setHeader("Cache-Control", "private");
    res.redirect(302, `/signin/?next=${encodeURIComponent(req.originalUrl)}`);
    return;
  }

  // --- Authorize --------------------------------------------------------
  const book = await getBook(bookId);
  if (!book.exists) {
    notFoundPage(res);
    return;
  }
  const decision = await checkAccess(claims, bookId, book);
  if (!decision.allowed) {
    deniedPage(res, {
      email: claims.email ?? "(no email)",
      bookId,
      contactEmail: book.contactEmail,
    });
    return;
  }

  // --- Resolve URL to a Storage object ---------------------------------
  if (rest === "" || rest === "/") {
    // Book root: send to the SPA's materials index for this book.
    res.setHeader("Cache-Control", "private");
    res.redirect(302, `/book/${bookId}`);
    return;
  }
  if (rest.includes("..")) {
    notFoundPage(res);
    return;
  }
  if (rest.endsWith("/")) rest += "index.html";
  const lastSegment = rest.split("/").pop() ?? "";
  if (!lastSegment.includes(".")) {
    // Extensionless path: treat as a directory, redirect to add the slash
    // so the build's relative links resolve correctly.
    res.setHeader("Cache-Control", "private");
    res.redirect(302, `${req.path}/`);
    return;
  }

  const segments = rest.slice(1).split("/");
  const first = segments[0];
  let objectPath: string;
  if (first === "files") {
    objectPath = `books/${bookId}/files/${segments.slice(1).join("/")}`;
  } else if (book.currentBuilds[first]) {
    objectPath = `books/${bookId}/builds/${first}/${book.currentBuilds[first]}/${segments
      .slice(1)
      .join("/")}`;
  } else {
    notFoundPage(res);
    return;
  }

  // --- Serve ------------------------------------------------------------
  const file = getStorage().bucket().file(objectPath);
  let meta;
  try {
    [meta] = await file.getMetadata();
  } catch (err) {
    if ((err as { code?: number }).code === 404) {
      notFoundPage(res);
      return;
    }
    throw err;
  }

  if (Number(meta.size ?? 0) > MAX_STREAM_BYTES) {
    const [url] = await file.getSignedUrl({
      version: "v4",
      action: "read",
      expires: Date.now() + SIGNED_URL_TTL_MS,
    });
    res.setHeader("Cache-Control", "private, no-store");
    res.redirect(302, url);
    return;
  }

  const contentType = mimeLookup(objectPath) || meta.contentType || "application/octet-stream";
  res.setHeader("Content-Type", String(contentType));
  res.setHeader("Cache-Control", "private, max-age=3600");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (meta.etag) {
    res.setHeader("ETag", String(meta.etag));
    if (req.headers["if-none-match"] === meta.etag) {
      res.status(304).end();
      return;
    }
  }

  await new Promise<void>((resolve, reject) => {
    file
      .createReadStream()
      .on("error", reject)
      .on("end", resolve)
      .pipe(res);
  }).catch(() => {
    if (!res.headersSent) notFoundPage(res);
    else res.end();
  });
});
