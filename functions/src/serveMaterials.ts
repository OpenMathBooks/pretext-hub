import type { Request } from "firebase-functions/v2/https";
import type { Response } from "express";
import { getAuth } from "firebase-admin/auth";
import { getStorage } from "firebase-admin/storage";
import type { DecodedIdToken } from "firebase-admin/auth";
import { parse as parseCookies } from "cookie";
import { lookup as mimeLookup } from "mime-types";
import { createHash } from "node:crypto";
import { getBook, checkAccess } from "./access";
import { notFoundPage, deniedPage } from "./pages";
import { buildTitle } from "./layout";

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
export async function serveMaterials(req: Request, res: Response): Promise<void> {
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
  let bannerTag: string | null = null;
  if (first === "files") {
    objectPath = `books/${bookId}/files/${segments.slice(1).join("/")}`;
  } else if (book.currentBuilds[first]) {
    objectPath = `books/${bookId}/builds/${first}/${book.currentBuilds[first]}/${segments
      .slice(1)
      .join("/")}`;
    bannerTag = bannerScriptTag(bookId, book.title, first, buildTitle(book.layout, first));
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

  const contentType = String(mimeLookup(objectPath) || meta.contentType || "application/octet-stream");
  const inject = bannerTag !== null && contentType.startsWith("text/html");
  res.setHeader("Content-Type", contentType);
  res.setHeader("Cache-Control", "private, max-age=3600");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (meta.etag) {
    // Injected pages change when the banner's text does (book or build
    // renamed), so fold the tag into the validator.
    const etag = inject
      ? `"${meta.etag}-${createHash("sha1").update(bannerTag as string).digest("hex").slice(0, 10)}"`
      : String(meta.etag);
    res.setHeader("ETag", etag);
    if (req.headers["if-none-match"] === etag) {
      res.status(304).end();
      return;
    }
  }

  if (inject) {
    const [buf] = await file.download();
    res.send(injectBanner(buf.toString("utf8"), bannerTag as string));
    return;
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
}

function escAttr(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * The <script> that draws the "instructor resources" bar on build pages.
 * The script itself is static (public/omb-banner.js, served by Hosting);
 * everything page-specific rides along in data- attributes.
 */
function bannerScriptTag(bookId: string, bookTitle: string, slot: string, buildTitle: string): string {
  return `<script src="/omb-banner.js" defer data-book-id="${escAttr(bookId)}" ` +
    `data-book-title="${escAttr(bookTitle)}" data-slot="${escAttr(slot)}" ` +
    `data-build-title="${escAttr(buildTitle)}"></script>`;
}

/** Insert `tag` before </head>, else after <body ...>, else at the start. */
function injectBanner(html: string, tag: string): string {
  const head = html.search(/<\/head\s*>/i);
  if (head !== -1) return html.slice(0, head) + tag + html.slice(head);
  const body = html.match(/<body[^>]*>/i);
  if (body && body.index !== undefined) {
    const at = body.index + body[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }
  return tag + html;
}
