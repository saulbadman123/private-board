import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { JSDOM } from 'jsdom';
import { mountBoard } from '../src/board.ts';
import { exportBoard } from '../src/board-export.ts';

const board = '11111111-1111-4111-8111-111111111111';
const id = (n: number) => `${n}${n}${n}${n}${n}${n}${n}${n}-0000-4000-8000-000000000000`;
const summaries = [
  { id: id(1), board_id: board, kind: 'note', title: 'First [note]', excerpt: 'short', tags: ['idea'], created_at: '2026-01-02T03:04:05.000Z' },
  { id: id(2), board_id: board, kind: 'drawing', title: null, excerpt: '', drawing_caption: 'A boat', tags: [], created_at: '2026-02-03T04:05:06.000Z' },
  { id: id(3), board_id: board, kind: 'photo', title: 'Sea', excerpt: '', drawing_caption: null, tags: [], created_at: '2026-03-04T05:06:07.000Z' },
];
const markdown = '# Heading\n\n- çã 🌱 *kept* exactly\n';

// Reads a stored (uncompressed) zip from its central directory, the way an unzip tool does.
async function unzip(blob: Blob) {
  const data = Buffer.from(await blob.arrayBuffer()), end = data.length - 22;
  assert.equal(data.readUInt32LE(end), 0x06054b50);
  const files = new Map<string, Buffer>();
  let at = data.readUInt32LE(end + 16);
  for (let i = 0; i < data.readUInt16LE(end + 10); i++) {
    assert.equal(data.readUInt32LE(at), 0x02014b50);
    assert.equal(data.readUInt16LE(at + 8) & 0x800, 0x800, 'names are marked as UTF-8');
    assert.equal(data.readUInt16LE(at + 10), 0, 'stored');
    const size = data.readUInt32LE(at + 20), nameLength = data.readUInt16LE(at + 28), local = data.readUInt32LE(at + 42);
    const name = data.toString('utf8', at + 46, at + 46 + nameLength);
    assert.equal(data.readUInt32LE(local), 0x04034b50);
    const from = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    const content = data.subarray(from, from + size);
    assert.equal(data.readUInt32LE(at + 16), crc32(content), name);
    assert.equal(data.readUInt32LE(local + 14), crc32(content), name);
    files.set(name, content);
    at += 46 + nameLength;
  }
  return files;
}

// The board's own routes: a two-page feed, one note, two pictures.
function server(refuse: Record<number, number> = {}) {
  const requests: string[] = [];
  const old = globalThis.fetch;
  globalThis.fetch = async input => {
    const url = new URL(String(input), 'https://board.example');
    requests.push(url.pathname.split('/entries')[1] + url.search);
    const status = refuse[requests.length];
    if (status) return Response.json({ error: { code: status === 429 ? 'RATE_LIMIT' : 'BROKEN', message: 'Not now.' } }, { status });
    if (url.pathname.endsWith('/image')) return new Response(new Uint8Array([url.pathname.includes(id(2)) ? 2 : 3, 0, 255]), { headers: { 'Content-Type': url.pathname.includes(id(2)) ? 'image/png' : 'image/webp' } });
    if (url.pathname.endsWith(id(1))) return Response.json({ entry: { ...summaries[0], markdown } });
    const second = url.searchParams.get('cursor') === 'P2';
    return Response.json({ entries: second ? summaries.slice(2) : summaries.slice(0, 2), pageCursor: null, nextCursor: second ? null : 'P2' });
  };
  return { requests, restore: () => { globalThis.fetch = old; } };
}

test('an export holds every post from every page, pictures unchanged, with an index', async () => {
  const fake = server(), seen: string[] = [];
  try {
    const blob = await exportBoard({ boardId: board, title: 'Our board', signal: new AbortController().signal, progress: (done, total) => seen.push(`${done}/${total}`) });
    assert.equal(blob.type, 'application/zip');
    const files = await unzip(blob);
    assert.deepEqual([...files.keys()], ['notes/2026-01-02-11111111.md', 'images/2026-02-03-22222222.png', 'images/2026-03-04-33333333.webp', 'index.md']);
    assert.equal(files.get('notes/2026-01-02-11111111.md')!.toString('utf8'), markdown);
    assert.deepEqual([...files.get('images/2026-02-03-22222222.png')!], [2, 0, 255]);
    assert.equal(files.get('index.md')!.toString('utf8'), `# Our board

3 posts, oldest first. Times are UTC.

## 2026-01-02 03:04 · First [note]

[note](notes/2026-01-02-11111111.md) #idea

## 2026-02-03 04:05 · Untitled drawing

[drawing](images/2026-02-03-22222222.png)

A boat

## 2026-03-04 05:06 · Sea

[photo](images/2026-03-04-33333333.webp)
`);
    assert.deepEqual(fake.requests, ['?sort=oldest', '?sort=oldest&cursor=P2', `/${id(1)}`, `/${id(2)}/image`, `/${id(3)}/image`]);
    assert.deepEqual(seen, ['0/3', '1/3', '2/3', '3/3']);
  } finally { fake.restore(); }
});

test('the server’s rate limit is waited out; anything else stops the export', async () => {
  const run = async (refuse: Record<number, number>) => {
    const fake = server(refuse), waits: number[] = [];
    try {
      const blob = await exportBoard({ boardId: board, title: 'T', signal: new AbortController().signal, progress: () => {}, wait: async ms => { waits.push(ms); } });
      return { files: (await unzip(blob)).size, waits, requests: fake.requests.length, error: undefined };
    } catch (error) { return { files: 0, waits, requests: fake.requests.length, error: error as Error }; }
    finally { fake.restore(); }
  };
  const limited = await run({ 3: 429, 4: 429 });
  assert.deepEqual([limited.files, limited.waits, limited.requests], [4, [15000, 15000], 7]);
  const broken = await run({ 4: 500 });
  assert.deepEqual([broken.error?.message, broken.waits.length, broken.requests], ['Not now.', 0, 4]);
  // A limit that never lifts gives up instead of looping for ever.
  const stuck = await run(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [i + 1, 429])));
  assert.deepEqual([stuck.waits.length, stuck.requests], [8, 9]);
});

test('the index says what a reply answers, even when that post is gone', async () => {
  const old = globalThis.fetch;
  const note = (n: number, reply_to: string) => ({ id: id(n), board_id: board, kind: 'note', title: `N${n}`, excerpt: '', tags: [], created_at: `2026-04-0${n}T00:00:00.000Z`, reply_to });
  const notes = [{ ...note(1, ''), reply_to: null }, note(2, id(1)), note(3, id(9))];
  globalThis.fetch = async input => {
    const found = notes.find(item => String(input).endsWith(item.id));
    return Response.json(found ? { entry: { ...found, markdown: 'm' } } : { entries: notes, pageCursor: null, nextCursor: null });
  };
  try {
    const index = (await unzip(await exportBoard({ boardId: board, title: 'T', signal: new AbortController().signal, progress: () => {} }))).get('index.md')!.toString('utf8');
    assert.match(index, /N2\n\n\[note\]\(notes\/2026-04-02-22222222\.md\)\n\nReply to \[this post\]\(notes\/2026-04-01-11111111\.md\)/);
    assert.match(index, /N3\n\n\[note\]\(notes\/2026-04-03-33333333\.md\)\n\nReply to a post that was removed/);
  } finally { globalThis.fetch = old; }
});

test('cancelling stops further requests', async () => {
  const fake = server(), controller = new AbortController();
  try {
    await assert.rejects(exportBoard({ boardId: board, title: 'T', signal: controller.signal, progress: done => { if (done === 1) controller.abort(); } }), { name: 'AbortError' });
    assert.equal(fake.requests.length, 3);
  } finally { fake.restore(); }
});

test('the Export button asks first, saves one dated zip, and can be cancelled', async () => {
  const dom = new JSDOM('<!doctype html><div id="board"></div>', { url: 'https://board.example', pretendToBeVisual: true });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, location: dom.window.location, navigator: dom.window.navigator, Event: dom.window.Event, DOMException: dom.window.DOMException, requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  const fake = server(), downloads: string[] = [], questions: string[] = [];
  let answer = false, dispose = () => {};
  dom.window.confirm = (message?: string) => { questions.push(message!); return answer; };
  dom.window.document.addEventListener('click', event => { const link = (event.target as Element).closest?.('a[download]'); if (link) { downloads.push(link.getAttribute('download')!); event.preventDefault(); } }, true);
  const until = async (condition: () => boolean) => { for (let i = 0; i < 200 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 10)); assert(condition(), 'UI did not settle'); };
  try {
    const root = dom.window.document.querySelector<HTMLElement>('#board')!;
    dispose = mountBoard({ container: root, response: { board: { id: board, title: 'Our board', created_at: new Date().toISOString() }, expiresAt: new Date(Date.now() + 60000).toISOString() }, signal: new AbortController().signal, navigate: () => {}, expired: () => {}, toast: () => {} });
    await until(() => root.querySelectorAll('.note-card').length > 0);
    const button = root.querySelector<HTMLButtonElement>('#export-board')!, status = root.querySelector<HTMLElement>('#export-status')!;
    const before = fake.requests.length;
    button.click();
    assert.match(questions[0], /not protected by the board password/);
    assert.equal(fake.requests.length, before); assert(status.hidden);

    answer = true; button.click();
    assert(button.disabled); assert(!status.hidden);
    root.querySelector<HTMLButtonElement>('#cancel-export')!.click();
    await until(() => !button.disabled);
    assert.match(status.textContent!, /cancelled/i); assert.deepEqual(downloads, []);
    assert(root.querySelector<HTMLButtonElement>('#cancel-export')!.hidden);

    button.click();
    await until(() => downloads.length === 1);
    assert.match(downloads[0], /^board-\d{4}-\d\d-\d\d\.zip$/);
    await until(() => !button.disabled);
    assert.match(status.textContent!, /3 posts saved/);
  } finally {
    dispose(); fake.restore();
    for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
    dom.window.close();
  }
});
