# Stage 10 Implementation Plan: safety net, lighter feed, export, replies, saved drafts

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run tests on every push, back up and restore the board, serve small pictures in the feed, export a board, reply to posts, and keep a note draft across a reload.

**Architecture:** Six independent tasks on the existing Vite client, single API function and Supabase. Each one ships on its own. Only Task 2 (one trigger) and Task 5 (one column) need a migration. No new dependency.

**Tech Stack:** As today: TypeScript, Vite, Node 24, sharp, Supabase, `node --test`, JSDOM, PGlite.

**Spec:** No separate spec. This covers items 10, 11, 9, 8, 6 and 2 of the improvement list, in that order: protect the code and the data before changing the schema.

| Task | List item | Migration | Size |
|---|---|---|---|
| 1. Tests on every push | 10 | no | very small |
| 2. Backups and restore | 11 | yes | medium |
| 3. Small preview images | 9 | no | small |
| 4. Export a whole board | 8 | no | medium |
| 5. Replies | 6 | yes | large |
| 6. Saved note drafts | 2 | no | medium |

## Decisions for the owner

The plan assumes the first column. Change any before building.

| Assumed | Alternative |
|---|---|
| Backups go to a folder on your computer, daily, through Windows Task Scheduler. They run only when the computer is on. | A cloud job. It runs reliably, but your server key and private content then pass through another service. |
| Only notes can be replies. They can answer any post. | Drawings and photos can be replies too (two more posting functions and screens). |
| Draft saving is off until ticked, covers notes only, and is dropped after 7 days. | On by default, or include drawings and photos (needs IndexedDB). |
| A failed test run is reported by GitHub. Vercel still deploys. | Work through pull requests with branch protection, so a failure blocks the merge. |
| Small images are made on each request. | Store them at posting time (less server work, but needs a backfill for old posts). |
| Export is one `.zip` of the whole board, built in the browser, ignoring filters. | Export only what the current filters show. |

## Global Constraints

- Browser budgets unchanged: shell JS 40 KiB, all JS 100 KiB, CSS 15 KiB (`scripts/check-bundle.mjs`). New screens load with dynamic `import()`.
- No browser-side database credentials, no public or signed URLs, private responses stay `no-store`.
- The application role never gains UPDATE or DELETE on `entries` or `boards`.
- Apply each migration before deploying the code that needs it; the previous build must keep working against the migrated database.
- Test first: watch each new test fail, then `npm run verify` passes at the end of every task.
- Commit only when the owner asks.

## Review Focus

1. A restored post keeps its original date and is still found by search (Task 2).
2. A post deleted by the owner stays in the backup folder, and a second backup downloads nothing already there (Task 2).
3. An export that hits the rate limit waits and finishes; it never produces a zip with posts silently missing (Task 4).
4. A reply whose parent was deleted still opens and says so; the owner can still delete a post that has replies (Task 5).
5. After a reload, retrying an unconfirmed note does not post it twice (Task 6).

---

### Task 1: Tests on every push

**Files:** Create `.github/workflows/verify.yml`. Modify `README.md`.

- [ ] **Step 1:** Create the workflow: trigger on `push` and `pull_request`; `permissions: contents: read`; one `ubuntu-latest` job running checkout, setup-node (Node 24, `cache: npm`), `npm ci`, `npm run verify`. Use the current major version of each action. No secrets: the live Supabase test skips itself.
- [ ] **Step 2:** Push (owner's go-ahead needed) and read the run. Expected: success, with 1 skipped test. The tests have only run on Windows, so fix any Linux path or line-ending failure here. `package-lock.json` already lists the Linux builds of sharp and Vite's bundler.

### Task 2: Backups and restore

**Why a migration:** `prepare_entry` sets `created_at := now()` on every insert, so putting rows back into the migrated schema would rewrite every date.

**Files:**
- Create: `supabase/migrations/202612240001_restore_dates.sql`, `tests/backup.test.ts`
- Modify: `scripts/ops.mjs`, `package.json`, `docs/RUNBOOK.md` sections 2 and 3

**Interfaces — produces:**
- `ops.mjs backup <folder>`: writes `snapshots/<UTC time>.json` as `{boards,entries}` (all columns except `search_document` and `title_search`), downloads each `files/<object_key>` that is not already there, checks its `image_sha256`, then writes `last-success.txt`. Never deletes.
- `ops.mjs restore-sql <snapshot.json>`: no credentials; writes numbered `.sql` files of at most about 1 MB using `json_populate_recordset(null::public.<table>, $tag$…$tag$)` and `on conflict do nothing`, with a random dollar-quote tag.
- `ops.mjs restore-files <folder>`: uploads files that are missing from the bucket.
- Migration: `prepare_entry` overwrites `created_at` only when `current_user = 'service_role'`.

- [ ] **Step 1: Failing tests** in `tests/backup.test.ts`, using a local fake HTTP server as `tests/photos.test.ts` does for `integrity`, and PGlite for SQL:
  - an insert as `service_role` with `created_at = '2020-01-01'` stores the current time; the same insert as owner stores 2020;
  - run `backup`, remove one entry from the fake server, run it again: the second run requests no file already on disk and the removed entry's file is still there;
  - a file whose bytes do not match `image_sha256` makes `backup` exit non-zero and leaves `last-success.txt` unchanged;
  - `restore-sql` output applied to a freshly migrated PGlite reproduces both tables, `created_at` included, and a full-text query finds the restored note; a note containing `$$`, quotes and backslashes survives byte for byte.
- [ ] **Step 2:** Run `node --test tests/backup.test.ts`. Expected: FAIL, unknown command.
- [ ] **Step 3:** Implement. Page through tables 500 rows at a time, as `integrity` does.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5:** In `RUNBOOK.md`, document: a `.env.backup` with production `SUPABASE_URL` and `SUPABASE_SECRET_KEY`; a destination on an encrypted or separately protected drive (the files are not encrypted and include password hashes); this schedule (replace `D:\board-backups`), with "Run task as soon as possible after a scheduled start is missed" ticked in Task Scheduler:

```powershell
schtasks /Create /TN "Private Board backup" /SC DAILY /ST 20:00 /TR "cmd /c cd /d E:\projetos\atuais\private-board-main && node --env-file=.env.backup scripts\ops.mjs backup D:\board-backups"
```

  Restore order: new project → all migrations → the `.sql` files in order → `restore-files` → `after-restore.sql` → `ops:integrity`.
- [ ] **Step 6 (owner):** Rehearse one restore into an empty Supabase project. A backup that has never been restored is unproven.

### Task 3: Small preview images

**Files:** Modify `server/images.ts`, `server/app.ts`, `src/board.ts`. Test `tests/thumbnails.test.ts`.

**Interfaces — produces:** `thumbnail(bytes: Uint8Array): Promise<Buffer>` (WebP quality 80, `resize({width: 720, withoutEnlargement: true})`); `GET /api/boards/{id}/entries/{entryId}/image?size=small`.

- [ ] **Step 1: Failing tests:** for a 1200 × 1600 photo, `?size=small` returns `image/webp` 720 × 960 and the plain URL returns the stored bytes; a 100 × 100 picture stays 100 × 100; no session still gives 401; a thumbnail failure returns the original with 200; in the client, the feed card's `src` ends in `?size=small` and the reader's does not.
- [ ] **Step 2:** Run `node --test tests/thumbnails.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. The full image is still read and checksum-verified first. Do not put this behind the two-slot posting gate in `images.ts`: a feed requests many at once and would get 503s. Mark it `// ponytail: resized on every request; store thumbnails if function time becomes a cost`.
- [ ] **Step 4:** In `drawingMarkup`, add the query only when `link` is passed (the feed). The reader, viewer and download keep the original.
- [ ] **Step 5:** `npm run verify`. Expected: PASS.

### Task 4: Export a whole board

**Files:** Create `src/zip.ts`, `src/board-export.ts`, `tests/export-board.test.ts`. Modify `src/board.ts` (an **Export** button beside Refresh), `README.md`, `docs/SECURITY.md`.

**Interfaces — produces:**
- `makeZip(files: {name: string; data: Uint8Array}[]): Blob`: stored (uncompressed) entries, CRC-32, UTF-8 name flag. `// ponytail: no ZIP64, so under 4 GB and 65,535 files`.
- `exportBoard(input: {boardId: string; signal: AbortSignal; progress: (done: number, total: number) => void; wait?: (ms: number) => Promise<void>}): Promise<Blob>`.

**Zip layout:** `index.md` (every post, oldest first, with date, title, description, tags and a link to its file), `notes/<date>-<id8>.md`, `images/<date>-<id8>.<ext>`.

- [ ] **Step 1: Failing tests:** two feed pages with a note, a drawing and a photo give one file each plus `index.md`, the note's Markdown unchanged; each CRC matches `zlib.crc32`; a 429 on the third request calls `wait` and the result is still complete; a failure that is not 429 rejects and saves nothing; aborting stops further requests.
- [ ] **Step 2:** Run `node --test tests/export-board.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement: page `entries?sort=oldest` to the end, then fetch each note and image one at a time through the existing routes. On 429 wait 15 seconds and retry, at most 8 times in a row. The feed returns only excerpts, and reads are limited to 120 a minute, so about 500 posts take five minutes: show progress and a Cancel button.
- [ ] **Step 4:** Lazy-load on click; save with `saveBlob` as `board-<yyyy-mm-dd>.zip`; say in the button's confirmation that the file is private content leaving the password protection.
- [ ] **Step 5:** `npm run verify`, then export a board in the browser and open the zip with `Expand-Archive`. Expected: it opens and the images display.

### Task 5: Replies

**Files:**
- Create: `supabase/migrations/202612240002_replies.sql`, `tests/replies.test.ts`
- Modify: `server/notes.ts`, `server/app.ts`, `server/store.ts`, `server/types.ts`, `server/search.ts`, `shared/contracts.ts`, `src/board.ts`, `src/note-composer.ts`, `src/drafts.ts`, `src/main.ts`, `tests/memory-store.ts`, `supabase/ops/after-restore.sql`, docs

**Migration:**
- `entries.reply_to uuid`, **with no foreign key**: `on delete set null` is an UPDATE, which the immutability trigger rejects, and `cascade` would delete replies with their parent. Partial index on `(board_id, reply_to)`.
- Drop `post_note` and recreate it with `p_reply_to uuid default null` last, so the current build keeps working. It raises `23503` when a new note's parent is not on the same board; a replay of a saved note succeeds even if the parent has since been deleted.
- Recreate `search_board_entries` returning `reply_to` as well.
- Same revokes and grants as the functions replaced.

**Interfaces — produces:**
- `prepareNote` accepts optional `replyTo` (UUID) and adds it to the hash **only when present**, so unconfirmed posts from before the upgrade still match.
- `GET …/entries/{id}` returns `{entry, parent: Related | null, replies: Related[]}`, `Related = {id, title, excerpt, created_at}`; oldest first, at most 50 (`// ponytail: no paging of replies`).
- `server/store.ts` turns the database's `23503` into a 400, which the composer treats as definitive.
- `NoteDraft.replyTo: string | null`; `/b/{id}/new?mode=write&reply={entryId}`.

- [ ] **Step 1: Failing database tests:** reply saved and returned; parent on another board rejected; same request ID with a different parent conflicts; owner deletes a parent that has replies; replay after that deletion still succeeds; `service_role` still cannot update.
- [ ] **Step 2: Failing API and screen tests:** bad `replyTo` gives 400 and unlocks the draft; reader shows a **Reply** button, "Replying to …" with a link, or "Replying to a post that was removed", and the replies list; the composer shows the parent with a **Remove** control and sends `replyTo`; feed cards of replies show "Reply".
- [ ] **Step 3:** Run `node --test tests/replies.test.ts`. Expected: FAIL.
- [ ] **Step 4:** Implement. A long reply that is split marks only its first part; say so beside the split.
- [ ] **Step 5:** `npm run verify`. Expected: PASS. Update the migration count in the docs.

### Task 6: Saved note drafts

**Files:** Create `src/draft-storage.ts`, `tests/draft-storage.test.ts`. Modify `src/drafts.ts`, `src/note-composer.ts`, `README.md`, `docs/SECURITY.md` (it currently says drafts are never stored).

**Interfaces — produces:** `keepDraft(boardId: string, draft: NoteDraft, on?: boolean): void`, `restoreDraft(boardId: string, draft: NoteDraft): boolean`, `forgetDraft(boardId: string): void`. Key `private-board:draft:<boardId>`, holding `title, markdown, tags, replyTo, remainder, split, continuation, attempt, savedAt`. The key existing means the box is ticked. Without `continuation`, a restored remainder would have no **Continue** button.

- [ ] **Step 1: Failing tests:** unticked writes nothing; ticked, then a new in-memory draft restores every field including `attempt`, and posting sends the same `requestId`; a confirmed post and **Discard draft** empty the stored text and keep the box ticked, while **Lock** and unticking remove the key; a long note split in two, first part posted, reloaded, still offers **Continue with remaining text**; an entry older than 7 days is deleted and ignored; broken JSON or unavailable storage leaves the composer working.
- [ ] **Step 2:** Run `node --test tests/draft-storage.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. Add the unticked box "Keep this draft on this device" with the hint "Anyone using this browser profile could read it." Call `keepDraft` from the composer's `render()` and straight after `saved()` and `failed()`, which can happen after the screen is gone. Restore inside `draftFor`; remove inside `clearDraft`.
- [ ] **Step 4:** `npm run verify`. Expected: PASS.
- [ ] **Step 5:** In the browser: tick, type, reload, unlock. Expected: the text is back. Lock. Expected: no `private-board:draft:` key remains.

Known limits to document: two tabs on one board overwrite each other's saved copy (last one wins); the 7-day expiry only deletes when the board is next opened on that device.
