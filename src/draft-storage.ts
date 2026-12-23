// Opt-in copy of a note draft in this browser, so a reload does not lose it. Off until the person ticks the box.
// The key existing means the box is ticked. Every access is guarded: blocked or full storage must never break writing.
// ponytail: two tabs on one board overwrite each other's copy (last one wins), and the expiry only deletes on the next visit.
import type { NoteDraft } from './drafts.ts';

const WEEK = 7 * 86_400_000;
const FIELDS = ['title', 'markdown', 'tags', 'replyTo', 'remainder', 'split', 'continuation', 'attempt'] as const;
const keyFor = (boardId: string) => `private-board:draft:${boardId}`;

export function isKept(boardId: string): boolean {
  try { return localStorage.getItem(keyFor(boardId)) !== null; } catch { return false; }
}
export function forgetDraft(boardId: string): void {
  try { localStorage.removeItem(keyFor(boardId)); } catch { /* nothing stored, nothing to remove */ }
}
// `on` ticks or unticks the box; without it, the copy is only refreshed where the box is already ticked.
export function keepDraft(boardId: string, draft: NoteDraft, on?: boolean): void {
  if (on === false) return forgetDraft(boardId);
  if (on === undefined && !isKept(boardId)) return;
  try { localStorage.setItem(keyFor(boardId), JSON.stringify({ ...Object.fromEntries(FIELDS.map(field => [field, draft[field]])), savedAt: Date.now() })); }
  // A full store must not leave an older copy behind to be restored as if it were current.
  catch { forgetDraft(boardId); }
}
export function restoreDraft(boardId: string, draft: NoteDraft): boolean {
  try {
    const text = localStorage.getItem(keyFor(boardId));
    if (text === null) return false;
    const kept = JSON.parse(text);
    const strings = [kept.title, kept.markdown, kept.tags, kept.remainder];
    if (Date.now() - kept.savedAt <= WEEK && strings.every(value => typeof value === 'string')) {
      Object.assign(draft, Object.fromEntries(FIELDS.map(field => [field, kept[field] ?? null])));
      return true;
    }
  } catch { /* unreadable: drop it below */ }
  forgetDraft(boardId);
  return false;
}
