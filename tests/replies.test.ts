import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { JSDOM } from 'jsdom';
import { mountBoard } from '../src/board.ts';
import { clearDraft } from '../src/drafts.ts';
import { createApp } from '../server/app.ts';
import { digestToken, newToken } from '../server/crypto.ts';
import { NoteStoreError, prepareNote } from '../server/notes.ts';
import { createStore } from '../server/store.ts';
import { MemoryStore } from './memory-store.ts';

test('the database keeps a reply on its own board, survives the parent being removed, and stays append-only', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create schema storage;
      create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
      create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text,name text);
      grant usage on schema public, storage to anon, authenticated, service_role;
    `);
    const folder = new URL('../supabase/migrations/', import.meta.url);
    for (const file of (await readdir(folder)).sort()) await db.exec(await readFile(new URL(file, folder), 'utf8'));
    const hash = 'scrypt$1$131072$8$1$' + '11'.repeat(16) + '$' + '22'.repeat(32), token = 'c'.repeat(64);
    const board = async () => {
      const id = (await db.query<{ id: string }>(`insert into public.boards(title,password_hash) values('Replies',$1) returning id`, [hash])).rows[0].id;
      await db.query(`insert into public.board_sessions(token_hash,board_id,expires_at) values($1,$2,now()+interval '1 day')`, [token, id]);
      return id;
    };
    const home = await board(), other = await board();
    await db.exec('set role service_role');
    type Saved = { entry: { id: string; reply_to: string | null }; replayed: boolean };
    const post = async (boardId: string, request: string, replyTo?: string | null) => (await db.query<Saved>(
      `select * from public.post_note($1,$2,$3,$4,null,'Text','{}','Text'${replyTo === undefined ? '' : ',$5'})`,
      [boardId, token, request, 'a'.repeat(64), ...(replyTo === undefined ? [] : [replyTo])])).rows[0];

    // The previous build calls without a parent.
    const parent = (await post(home, randomUUID())).entry;
    assert.equal(parent.reply_to, null);
    const request = randomUUID(), reply = (await post(home, request, parent.id)).entry;
    assert.equal(reply.reply_to, parent.id);

    const elsewhere = randomUUID();
    await assert.rejects(post(other, elsewhere, parent.id), { code: '23503' });
    await assert.rejects(post(home, randomUUID(), randomUUID()), { code: '23503' });
    assert.equal((await db.query('select 1 from public.entries where request_id=$1', [elsewhere])).rows.length, 0);
    // The same submission with a different parent is not the same submission.
    await assert.rejects(post(home, request, null), { code: 'P0001' });

    const found = (await db.query<{ id: string; reply_to: string | null }>(`select id,reply_to from public.search_board_entries($1)`, [home])).rows;
    assert.deepEqual(found.map(row => row.reply_to), [parent.id, null]);
    await assert.rejects(db.query('update public.entries set reply_to=null where id=$1', [reply.id]), /permission denied/);

    await db.exec('reset role');
    await db.query('delete from public.entries where id=$1', [parent.id]);
    await db.exec('set role service_role');
    const replayed = await post(home, request, parent.id);
    assert.deepEqual([replayed.replayed, replayed.entry.id, replayed.entry.reply_to], [true, reply.id, parent.id]);
    // Only notes can be replies.
    await db.exec('reset role');
    await assert.rejects(db.query(`insert into public.entries(board_id,kind,object_key,image_mime,width,height,image_bytes,image_sha256,request_id,request_hash,reply_to)
      values($1::uuid,'photo',$1::text||'/'||gen_random_uuid()||'/'||$2||'.webp','image/webp',1,1,1,$2,gen_random_uuid(),$2,$3)`, [home, 'b'.repeat(64), reply.id]), /entries_reply_is_note/);
  } finally { await db.close(); }
});

test('a submission without a parent hashes as it did before replies existed', () => {
  const input = { kind: 'note', requestId: randomUUID(), title: null, markdown: 'Unconfirmed before the upgrade', tags: [] };
  const before = createHash('sha256').update(JSON.stringify(['note', null, input.markdown, []])).digest('hex');
  assert.equal(prepareNote(input).hash, before);
  assert.equal(prepareNote({ ...input, replyTo: null }).hash, before);
  assert.notEqual(prepareNote({ ...input, replyTo: randomUUID() }).hash, before);
  assert.throws(() => prepareNote({ ...input, replyTo: 'not-an-id' }));
});

test('replies are posted and read through the API, and a removed parent is reported', async () => {
  const config = { origin: 'https://board.example', supabaseUrl: 'http://unused', secretKey: 'x', rateSecret: 's'.repeat(64), production: true };
  const store = new MemoryStore(), id = randomUUID(), token = newToken();
  store.credentials.set(id, { id, title: 'Private', password_hash: 'unused', created_at: new Date().toISOString() });
  await store.grant(digestToken(token), id, new Date(Date.now() + 86400000).toISOString());
  const app = createApp(store, config), path = `/api/boards/${id}/entries`;
  const headers = { origin: config.origin, 'x-board-request': '1', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-vercel-forwarded-for': '203.0.113.1', cookie: `__Host-board_session=${token}` };
  const post = async (markdown: string, replyTo?: string, title: string | null = null) => {
    const response = await app(new Request(config.origin + path, { method: 'POST', headers, body: JSON.stringify({ kind: 'note', requestId: randomUUID(), title, markdown, tags: [], ...(replyTo ? { replyTo } : {}) }) }));
    return { status: response.status, ...await response.json() };
  };
  const read = async (entry: string) => (await app(new Request(`${config.origin}${path}/${entry}`, { headers }))).json();

  const parent = (await post('The **first** post', undefined, 'Start')).entry;
  const reply = (await post('An answer', parent.id)).entry;
  assert.equal(reply.reply_to, parent.id);
  const refused = await post('Nobody there', randomUUID());
  assert.deepEqual([refused.status, refused.error.code], [400, 'REPLY']);
  assert.equal((await post('Bad', 'nonsense')).status, 400);

  const top = await read(parent.id);
  assert.equal(top.parent, null);
  assert.deepEqual(top.replies, [{ id: reply.id, kind: 'note', title: null, excerpt: 'An answer', created_at: reply.created_at }]);
  const child = await read(reply.id);
  assert.deepEqual([child.entry.reply_to, child.parent.id, child.parent.title, child.replies], [parent.id, parent.id, 'Start', []]);
  const listed = await (await app(new Request(config.origin + path, { headers }))).json();
  assert.deepEqual(listed.entries.map((entry: { reply_to?: string }) => entry.reply_to ?? null).sort(), [parent.id, null].sort());

  for (const [key, value] of store.notes) if (value.id === parent.id) store.notes.delete(key);
  const orphan = await read(reply.id);
  assert.deepEqual([orphan.entry.reply_to, orphan.parent], [parent.id, null]);
});

test('the database client asks for one board only, and reports a missing parent as such', async () => {
  const seen: string[] = [], bodies: Record<string, unknown>[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      seen.push(decodeURIComponent(request.url!));
      response.setHeader('content-type', 'application/json');
      if (request.method === 'POST') { bodies.push(JSON.parse(Buffer.concat(chunks).toString())); response.statusCode = 409; return response.end(JSON.stringify({ code: '23503', message: 'no parent' })); }
      response.end('[]');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const store = createStore({ supabaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, secretKey: 'test-key', origin: 'https://board.example', rateSecret: 's'.repeat(64), production: true });
    assert.deepEqual(await store.related('board-1', { id: 'entry-1', reply_to: 'entry-0' }), { parent: null, replies: [] });
    assert.equal(seen.length, 2);
    assert(seen.every(url => url.includes('board_id=eq.board-1')), seen.join(' '));
    assert(seen.some(url => url.includes('id=eq.entry-0')));
    assert(seen.some(url => url.includes('reply_to=eq.entry-1') && url.includes('order=created_at.asc,id.asc') && url.includes('limit=50')), seen.join(' '));
    const note = { boardId: 'board-1', tokenHash: 't', requestId: 'r', hash: 'h', title: null, markdown: 'm', tags: [], excerpt: 'm' };
    await assert.rejects(store.postNote({ ...note, replyTo: 'entry-0' }), (error: unknown) => error instanceof NoteStoreError && error.code === 'PARENT');
    assert.equal(bodies[0].p_reply_to, 'entry-0');
    await assert.rejects(store.postNote(note));
    // Left out entirely, so posting still works on a database that has not been migrated yet.
    assert(!('p_reply_to' in bodies[1]));
  } finally { server.close(); }
});

async function screen() {
  const dom = new JSDOM('<!doctype html><div id="board"></div>', { url: 'https://board.example', pretendToBeVisual: true });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, location: dom.window.location, navigator: dom.window.navigator, Event: dom.window.Event, DOMException: dom.window.DOMException, requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  const oldFetch = globalThis.fetch, root = dom.window.document.querySelector<HTMLElement>('#board')!;
  const until = async (condition: () => boolean) => { for (let i = 0; i < 200 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 10)); assert(condition(), `UI did not settle: ${root.textContent}`); };
  const paths: string[] = [];
  const mount = (boardId: string, extra: object) => mountBoard({ container: root, response: { board: { id: boardId, title: 'T', created_at: new Date().toISOString() }, expiresAt: new Date(Date.now() + 60000).toISOString() }, signal: new AbortController().signal, navigate: path => { paths.push(path); }, expired: () => {}, toast: () => {}, ...extra });
  const type = (selector: string, value: string) => { const field = root.querySelector<HTMLTextAreaElement>(selector)!; field.value = value; field.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  const $ = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const restore = () => { globalThis.fetch = oldFetch; for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } dom.window.close(); };
  return { dom, root, until, paths, mount, type, $, restore, submit: () => $('#note-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })) };
}
const note = (boardId: string, id: string, extra: object = {}) => ({ id, board_id: boardId, kind: 'note', title: 'Start', markdown: 'Body', tags: [], created_at: '2026-12-01T10:00:00.000Z', ...extra });

test('the reader offers a reply, links both ways, and says when the parent is gone', async () => {
  const ui = await screen(), board = randomUUID(), parent = randomUUID(), child = randomUUID();
  let dispose = () => {};
  try {
    let answer: object = { entry: note(board, parent), parent: null, replies: [{ id: child, kind: 'note', title: null, excerpt: 'An <b>answer</b> that runs on and on until it is much too long to be a label for a link', created_at: '2026-12-02T10:00:00.000Z' }] };
    globalThis.fetch = async () => Response.json(answer);
    dispose = ui.mount(board, { entryId: parent });
    await ui.until(() => !!ui.root.querySelector('#reply-entry'));
    const link = ui.$<HTMLAnchorElement>('.replies a');
    assert.equal(link.getAttribute('href'), `/b/${board}/e/${child}`);
    assert.match(link.textContent!, /^An <b>answer<\/b> that runs.*…$/);
    assert.equal(ui.root.querySelector('.replies b'), null);
    assert.equal(ui.root.querySelector('.reply-to-line'), null);
    ui.$('#reply-entry').click();
    assert.deepEqual(ui.paths, [`/b/${board}/new?mode=write&reply=${parent}`]);

    dispose(); answer = { entry: note(board, child, { title: null, reply_to: parent }), parent: { id: parent, kind: 'note', title: 'Start', excerpt: 'Body', created_at: '2026-12-01T10:00:00.000Z' }, replies: [] };
    dispose = ui.mount(board, { entryId: child });
    await ui.until(() => !!ui.root.querySelector('.reply-to-line a'));
    assert.match(ui.$('.reply-to-line').textContent!, /^Replying to Start$/);
    assert.equal(ui.$('.reply-to-line a').getAttribute('href'), `/b/${board}/e/${parent}`);
    assert.equal(ui.root.querySelector('.replies'), null);

    dispose(); answer = { entry: note(board, child, { reply_to: parent }), parent: null, replies: [] };
    dispose = ui.mount(board, { entryId: child });
    await ui.until(() => !!ui.root.querySelector('.reply-to-line'));
    assert.equal(ui.$('.reply-to-line').textContent, 'Replying to a post that was removed');

    dispose(); globalThis.fetch = async () => Response.json({ entries: [{ ...note(board, child, { reply_to: parent }), excerpt: 'Body' }], pageCursor: null, nextCursor: null });
    dispose = ui.mount(board, {});
    await ui.until(() => !!ui.root.querySelector('.note-card'));
    assert.match(ui.$('.note-card .entry-meta').textContent!, /REPLY$/);
  } finally { dispose(); clearDraft(board); ui.restore(); }
});

test('the composer names the post being answered, sends it, and lets it be removed', async () => {
  const ui = await screen(), board = randomUUID(), parent = randomUUID();
  const sent: Record<string, unknown>[] = [];
  let dispose = () => {}, dropped = 0, refuse = true;
  try {
    globalThis.fetch = async (url, init) => {
      if (init?.method !== 'POST') return Response.json({ entry: note(board, parent), parent: null, replies: [] });
      const payload = JSON.parse(String(init.body)); sent.push(payload);
      if (refuse) return Response.json({ error: { code: 'REPLY', message: 'The post you are replying to is no longer on this board.' } }, { status: 400 });
      return Response.json({ entry: note(board, randomUUID(), { markdown: payload.markdown }), replayed: false }, { status: 201 });
    };
    const open = () => ui.mount(board, { view: 'compose', replyTo: parent, replyDropped: () => { dropped++; } });
    dispose = open();
    await ui.until(() => ui.$('#reply-banner').textContent!.includes('Replying to Start'));
    ui.type('#note-body', 'My answer'); ui.submit();
    await ui.until(() => !ui.$('#post-error').hidden);
    assert.equal(sent[0].replyTo, parent);
    // A refused reply stays editable, and can be turned into an ordinary post.
    assert(!ui.$<HTMLTextAreaElement>('#note-body').readOnly);
    ui.$('#remove-reply').click();
    assert(ui.$('#reply-banner').hidden); assert.equal(dropped, 1);
    refuse = false; ui.submit();
    await ui.until(() => ui.paths.length === 1);
    assert(!('replyTo' in sent[1]));

    // A long reply split in two marks only the first part.
    dispose(); dispose = open();
    ui.type('#note-body', `${'word '.repeat(3000)}\n\n${'more '.repeat(1500)}`);
    ui.$('#review-split').click();
    assert.match(ui.$('#split-note').textContent!, /Only the first part will be a reply/);
    ui.$('#use-first').click(); ui.submit();
    await ui.until(() => !ui.$('#continue-panel').hidden);
    assert.equal(sent[2].replyTo, parent); assert(ui.$('#reply-banner').hidden); assert.equal(dropped, 2);
    ui.$('#continue-remainder').click(); ui.submit();
    await ui.until(() => sent.length === 4);
    assert(!('replyTo' in sent[3]));

    // An abandoned Reply that was never typed into does not turn the next new note into a reply.
    await ui.until(() => ui.paths.length === 2);
    dispose(); dispose = open(); dispose(); dispose = ui.mount(board, { view: 'compose' });
    assert(ui.$('#reply-banner').hidden);
  } finally { dispose(); clearDraft(board); ui.restore(); }
});
