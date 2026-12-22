# Photo Posts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** People with board access can post a photo with a title, description and tags, as its own post type.

**Architecture:** `photo` is a third `entries.kind` that reuses the drawing columns (`drawing_caption` holds the description), the private `drawings` bucket and the authorized image route. The browser shrinks the picture and sends JPEG; the server re-encodes it to WebP without metadata.

**Tech Stack:** Existing only: TypeScript, sharp, Supabase Postgres and Storage, canvas. No new dependencies.

**Spec:** This document (design agreed in chat, December 2026).

## Global Constraints

- Browser output: JPEG, longest side at most 1600 px, at most 3 MiB. JPEG because Safari's canvas cannot encode WebP.
- Server input: JPEG, PNG or WebP, one frame, within 1600 × 1600 px and 3 MiB; request body at most 3.5 MiB.
- Stored: `image/webp`, quality 80, no EXIF or GPS, orientation applied. The bucket's MIME list does not change.
- Photos are permanent in the app. Removal is a direct row delete plus the Storage file (`RUNBOOK.md` section 5), which requires migration `202612220001`.
- Apply the new migration **before** deploying the code.
- Budgets in `scripts/check-bundle.mjs` stay as they are.
- Out of scope: pictures inside notes, originals, thumbnails, albums, cropping, direct-to-Storage upload.
- Commit after each task; `npm run verify` passes before each commit.

## Review Focus

1. A portrait phone photo with an EXIF rotation tag must display upright (Task 2).
2. A photo with GPS data must be stored without it, even if a client skips browser processing (Task 2).
3. A file the browser cannot decode (HEIC on desktop, a renamed PDF) must show a message and keep the typed title, description and tags (Task 4).
4. Retry after a lost response must not create a second post: the same processed Blob and request ID are reused (Task 4).
5. A transparent PNG must get a white background, not black (Task 4).

## Downloads and storage

Images are served `no-store`, so every view downloads again. At about 400 KB per photo, 1 GB holds about 2,500 photos, and a 20-photo feed page costs about 8 MB of egress per visit. Thumbnails are the next step if that hurts.

---

### Task 1: Database accepts photo entries

**Files:**
- Create: `supabase/migrations/202612230001_photos.sql`
- Test: `tests/photos.test.ts` (load all migrations as `tests/removal.test.ts` does)
- Modify: `supabase/ops/after-restore.sql` (count photos), `README.md`, `docs/SETUP.md`, `docs/DEPLOYMENT.md`, `docs/RUNBOOK.md` (eight migrations)

**Interfaces:**
- Produces: `public.post_photo(...)` with the same parameters and return columns as `post_drawing`; object key `<board>/<request>/<sha256>.webp` in bucket `drawings`.

- [ ] **Step 1: Write failing tests:** `post_photo` stores a 1200 × 1600 WebP entry with kind `photo`; a replay returns `replayed = true`; `image/png` and width 1601 are rejected; a 1600 × 1600 *drawing* is still rejected; `search_board_entries(..., p_kind => 'photo')` returns only the photo; the owner can delete the row; `anon` cannot execute `post_photo`.
- [ ] **Step 2:** Run `node --test tests/photos.test.ts`. Expected: FAIL, `post_photo` does not exist.
- [ ] **Step 3: Write the migration.** Widen the `kind` check to include `photo`. Replace the unnamed cross-column check and the `width`/`height` checks with per-kind rules (drawing ≤ 1600 × 1200; photo ≤ 1600 × 1600 and `image/webp`). Look up the constraint names in `pg_constraint`. Grant `post_photo` to `service_role` only.
- [ ] **Step 4:** Run the test. Expected: PASS.

### Task 2: Server processes and serves photos

**Files:**
- Create: `server/photos.ts`
- Modify: `server/images.ts`, `server/drawings.ts` (export the multipart reader), `server/app.ts`, `server/store.ts`, `server/types.ts`, `server/search.ts`, `shared/contracts.ts`, `shared/browse.ts`, `shared/drawing-limits.ts`, `tests/memory-store.ts`, `scripts/ops.mjs`
- Test: `tests/photos.test.ts`

**Interfaces:**
- Consumes: `post_photo` from Task 1.
- Produces: `MAX_PHOTO_SIDE = 1600`; `optimizePhoto(input: Buffer, declaredMime: string)` returning the same shape as `optimizeDrawing`; `postPhoto(data: FormData, store: Store, boardId: string, tokenHash: string): Promise<PostResponse>`; `Store.postPhoto(input: DrawingInsert)` (`mime` is `'image/webp'`); `PhotoEntry = Omit<DrawingEntry,'kind'> & {kind:'photo'}`; `kind` unions gain `'photo'`. Multipart field `kind=photo`, other fields as for drawings.

- [ ] **Step 1: Write failing tests:** a JPEG with orientation 6 and GPS (made with sharp `withExif`) is stored as upright WebP with no `exif`; 1601 px, animated WebP, GIF bytes and a mismatched MIME are rejected; posting requires a board grant; the same request ID replays and changed bytes conflict; the image route serves a photo to a member and 401s others.
- [ ] **Step 2:** Run the test. Expected: FAIL.
- [ ] **Step 3: Implement.** `sharp(...).rotate()` then `webp({quality: 80})`; share the two-at-a-time gate and timeouts with drawings. `app.ts` reads the form once and dispatches on `kind`. `drawingImage` and `ops.mjs integrity` must include both `drawing` and `photo`, or photos are unserved and unverified.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.

### Task 3: Feed, reader and filters show photos

**Files:**
- Modify: `src/board.ts`, `src/browse.ts`, `src/drawing.css`
- Test: `tests/reading.test.ts`, `tests/search.test.ts`

**Interfaces:**
- Consumes: `PhotoEntry`, `kind: 'photo'`.

- [ ] **Step 1: Write failing tests:** a photo card is labelled `PHOTO` and shows the image and description; the reader offers Fit/100% and download as `photo.webp`; the type filter has Photos; `alt` is the description, or "Photo" without one.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3: Implement** by treating `drawing` and `photo` as one "image entry" branch. Size the frame from the entry's `width` and `height`; drawings' 4:3 styling must not apply to photos. Load feed images with `loading="lazy"`.
- [ ] **Step 4:** Run `npm test`. Expected: PASS.

### Task 4: Photo composer

**Files:**
- Create: `src/photo-composer.ts`
- Modify: `src/board.ts`, `src/compose-menu.ts`, `src/drafts.ts`, `src/main.ts`, `README.md`, `docs/SECURITY.md`
- Test: `tests/photo-composer.test.ts`

**Interfaces:**
- Consumes: the multipart contract from Task 2.
- Produces: `fitWithin(width: number, height: number, max: number): {width: number; height: number}` (never enlarges); compose mode `'photo'` at `/b/{id}/new?mode=photo`, loaded with a dynamic import like the drawing editor.

- [ ] **Step 1: Write failing tests:** `fitWithin(4000,3000,1600)` is `{1600,1200}` and `(800,600,1600)` is unchanged; an undecodable file shows "This file type is not supported. Use JPEG, PNG or WebP." and keeps the fields; an uncertain upload retries with the identical Blob and request ID; Lock warns while a photo draft exists.
- [ ] **Step 2:** Run them. Expected: FAIL.
- [ ] **Step 3: Implement:** `<input type="file" accept="image/*">`, `createImageBitmap(file, {imageOrientation:'from-image'})`, white fill, draw, `toBlob('image/jpeg', 0.85)`, preview from a blob URL (revoked on replace and dispose). Follow the draft and attempt handling in `src/drawing-editor.ts`.
- [ ] **Step 4:** Run `npm run verify`. Expected: PASS, budgets included.
- [ ] **Step 5: Check by hand** on a real iPhone and Android phone against a development Supabase project: camera photo, portrait orientation, an HEIC original, and deleting the row and its file.
