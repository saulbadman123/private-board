// Gathers a whole board into one zip, entirely in this browser, through the same authorized routes the page uses.
import { api, apiBlob, ApiError } from './api.ts';
import { extensionFor } from './export.ts';
import { makeZip } from './zip.ts';
import type { Entry, EntryPage, EntrySummary } from '../shared/contracts.ts';

type Input = { boardId: string; title: string; signal: AbortSignal; progress: (done: number, total: number) => void; wait?: (ms: number) => Promise<void> };
const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const stop = () => { clearTimeout(timer); reject(new DOMException('Cancelled', 'AbortError')); };
  const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
  signal.addEventListener('abort', stop, { once: true });
});

export async function exportBoard({ boardId, title, signal, progress, wait = ms => pause(ms, signal) }: Input): Promise<Blob> {
  const base = `/api/boards/${boardId}/entries`;
  // Reads are limited per minute, so a big board has to sit the limit out. Anything else stops the export.
  async function read<T>(request: () => Promise<T>): Promise<T> {
    for (let refused = 0; ; refused++) {
      signal.throwIfAborted();
      try { return await request(); }
      catch (error) {
        if (!(error instanceof ApiError && error.status === 429) || refused >= 8) throw error;
        await wait(15_000);
      }
    }
  }
  const entries: EntrySummary[] = [];
  let cursor: string | null = null;
  do {
    const page: EntryPage = await read(() => api<EntryPage>(`${base}?sort=oldest${cursor ? `&cursor=${cursor}` : ''}`, undefined, signal));
    entries.push(...page.entries); cursor = page.nextCursor;
  } while (cursor);

  const encoder = new TextEncoder(), files: { name: string; data: Uint8Array }[] = [], index: string[] = [];
  // Oldest first, so a parent has its file name before any reply to it.
  const saved = new Map<string, string>();
  progress(0, entries.length);
  for (const [position, entry] of entries.entries()) {
    const stem = `${entry.created_at.slice(0, 10)}-${entry.id.slice(0, 8)}`;
    let name: string;
    if (entry.kind === 'note') {
      const { entry: note } = await read(() => api<{ entry: Entry }>(`${base}/${entry.id}`, undefined, signal));
      if (note.kind !== 'note') throw new Error('A post changed while it was being exported. Please try again.');
      name = `notes/${stem}.md`; files.push({ name, data: encoder.encode(note.markdown) });
    } else {
      const blob = await read(() => apiBlob(`${base}/${entry.id}/image`, signal));
      name = `images/${stem}.${extensionFor(blob.type)}`; files.push({ name, data: new Uint8Array(await blob.arrayBuffer()) });
    }
    const heading = `## ${entry.created_at.slice(0, 16).replace('T', ' ')} · ${entry.title || `Untitled ${entry.kind}`}`;
    const link = `[${entry.kind}](${name})${entry.tags.map(tag => ` #${tag}`).join('')}`;
    const answers = entry.reply_to && (saved.has(entry.reply_to) ? `Reply to [this post](${saved.get(entry.reply_to)})` : 'Reply to a post that was removed');
    saved.set(entry.id, name);
    index.push([heading, link, ...(answers ? [answers] : []), ...(entry.drawing_caption ? [entry.drawing_caption] : [])].join('\n\n'));
    progress(position + 1, entries.length);
  }
  const count = `${entries.length} ${entries.length === 1 ? 'post' : 'posts'}, oldest first. Times are UTC.`;
  files.push({ name: 'index.md', data: encoder.encode([`# ${title}`, count, ...index].join('\n\n') + '\n') });
  signal.throwIfAborted();
  return makeZip(files);
}
