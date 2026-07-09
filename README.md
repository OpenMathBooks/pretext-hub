# pretext-hub

A hosting service for PreTeXt-authored private instructor materials
(solutions manuals, activity guides, …) with per-book instructor
allowlists managed by book authors.

Live pieces: Firebase Hosting + Cloud Functions (v2, Node 22) +
Firestore + Cloud Storage, all in project `pretext-hub`.

## How a request flows

Every materials URL goes through the **gatekeeper**
(`functions/src/serveMaterials.ts`):

```
/b/{book}/files/{name}     → Storage: books/{book}/files/{name}
/b/{book}/{slot}/{...rest} → Storage: books/{book}/builds/{slot}/{ts}/{...rest}
                             where ts = books/{book}.currentBuilds[slot]
```

Auth is a 14-day HttpOnly `__session` cookie minted by `/api/sessionLogin`
from a fresh Firebase sign-in (`/signin/`, Google popup or email magic
link). After minting, the browser signs out of the Firebase SDK — the
cookie is the only credential, so **clients can never talk to Firestore or
Storage directly** and both rulesets stay deny-all permanently.

Access to a book (`functions/src/access.ts`) is granted to:

1. **admins** — the `admin` custom claim (grant with
   `node functions/scripts/set-admin.mjs someone@example.com`),
2. **authors** — verified email listed in `books/{id}.authorEmails`,
3. **instructors** — a doc exists at `books/{id}/instructors/{email}`.

All email comparisons use `normalizeEmail` (trim + lowercase + Gmail-dot
strip) on both sides; anything writing emails must use the same function.

## Pages and API

- `/book/{bookId}` — materials index for anyone with access: build slots
  and standalone files, request-access message otherwise.
- `/dashboard/` — authors manage instructor allowlists, book settings,
  standalone files, and publish builds; admins additionally create books
  and assign authors.
- `/api/**` (`functions/src/api.ts`) — cookie-authenticated JSON API
  behind the dashboard and book pages: `me`, book get/patch, instructor
  list/add/remove, admin book list/create, and the publish endpoints.

## Publishing

From the dashboard, an author picks a slot name (e.g. `solutions`) and the
folder of built HTML. The browser uploads every file straight to
`books/{id}/builds/{slot}/{buildId}/` using short-lived signed PUT URLs
(`publish/start` → `publish/sign` → `publish/finish`); nothing is visible
until `finish` verifies an `index.html` exists and flips
`currentBuilds[slot]`. The replaced build is kept for manual rollback
(repoint `currentBuilds` in the Firestore console); older ones are pruned.
Standalone files (PDFs etc.) upload the same way into `files/`.

## Data model (Firestore)

```
books/{bookId}:
  title, contactEmail, authorEmails[], currentBuilds{slot: ts},
  createdAt, createdBy
books/{bookId}/instructors/{normalizedEmail}:
  email (duplicated for the collection-group query), addedBy, addedAt
```

## Phase history

| Phase | Scope | Status |
| --- | --- | --- |
| 0–1 | Firebase setup, gatekeeper, session auth, sign-in page | done |
| 2 | Cookie-authed API, instructor management, author dashboard | done |
| 3 | `/book/{bookId}` materials index | done |
| 4 | Admin tools (create books, assign authors, admin bootstrap) | done |
| 5 | Publish pipeline via signed upload URLs | done |

## Development

```sh
cd functions
npm ci
npm run build        # tsc
firebase deploy      # hosting + functions + rules + indexes
```
