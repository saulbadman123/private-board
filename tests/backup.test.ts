import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { checksum } from '../server/images.ts';

async function database() {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema storage;
    create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text,name text);
    alter table storage.objects enable row level security;
    grant usage on schema public, storage to anon, authenticated, service_role;
  `);
  const folder = new URL('../supabase/migrations/', import.meta.url);
  for (const file of (await readdir(folder)).sort()) await db.exec(await readFile(new URL(file, folder), 'utf8'));
  return db;
}
// Rows exactly as the REST API would return them.
const rows = async (db: PGlite, table: string) => (await db.query<{ row: Record<string, unknown> }>(`select to_jsonb(t) as row from public.${table} t order by created_at, id`)).rows.map(item => item.row);

// A stand-in for Supabase: two tables with paging, and the drawings bucket.
async function fakeSupabase() {
  const tables: Record<string, Record<string, unknown>[]> = { boards: [], entries: [] };
  const files = new Map<string, Buffer>();
  const requests: string[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://fake'), path = decodeURIComponent(url.pathname);
    requests.push(`${request.method} ${path}`);
    const reply = (status: number, body: unknown) => { response.statusCode = status; response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(body)); };
    const table = /^\/rest\/v1\/(\w+)$/.exec(path)?.[1];
    if (table) {
      const from = Number(url.searchParams.get('offset') ?? 0), limit = Number(url.searchParams.get('limit') ?? 1000);
      return reply(200, tables[table].slice(from, from + limit));
    }
    const key = path.replace('/storage/v1/object/drawings/', '');
    if (request.method === 'GET') return files.has(key) ? void response.end(files.get(key)) : reply(404, { message: 'Object not found' });
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', () => {
      if (files.has(key)) return reply(400, { statusCode: '409', message: 'The resource already exists' });
      files.set(key, Buffer.concat(chunks)); reply(200, { Key: key });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { tables, files, requests, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

function ops(args: string[], supabaseUrl?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const { SUPABASE_URL: _url, SUPABASE_SECRET_KEY: _key, ...env } = process.env;
  if (supabaseUrl) Object.assign(env, { SUPABASE_URL: supabaseUrl, SUPABASE_SECRET_KEY: 'test-key' });
  return new Promise(resolve => {
    execFile(process.execPath, [fileURLToPath(new URL('../scripts/ops.mjs', import.meta.url)), ...args], { env },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }));
  });
}
const snapshots = async (folder: string) => (await readdir(join(folder, 'snapshots'))).filter(name => name.endsWith('.json')).sort();
const newest = async (folder: string) => join(folder, 'snapshots', (await snapshots(folder)).at(-1)!);
const exists = (path: string) => stat(path).then(() => true, () => false);

test('the database keeps a restored date for the owner and still stamps its own for the application', async () => {
  const db = await database();
  try {
    const board = (await db.query<{ id: string }>(`insert into public.boards(title,password_hash) values('Dates',$1) returning id`, ['scrypt$1$131072$8$1$' + '11'.repeat(16) + '$' + '22'.repeat(32)])).rows[0].id;
    const insert = async () => (await db.query<{ year: number }>(`insert into public.entries(board_id,kind,markdown,request_id,request_hash,created_at)
      values($1,'note','Old',gen_random_uuid(),$2,'2020-01-01') returning extract(year from created_at)::int as year`, [board, 'a'.repeat(64)])).rows[0].year;
    assert.equal(await insert(), 2020);
    await db.exec('set role service_role');
    assert.equal(await insert(), new Date().getUTCFullYear());
  } finally { await db.close(); }
});

test('a backup restores into an empty project with the same rows, dates, search and files', async () => {
  const source = await database(), target = await database(), api = await fakeSupabase(), folder = await mkdtemp(join(tmpdir(), 'board-backup-'));
  try {
    const hash = 'scrypt$1$131072$8$1$' + '11'.repeat(16) + '$' + '22'.repeat(32);
    const board = (await source.query<{ id: string }>(`insert into public.boards(title,password_hash,listed) values('Kept',$1,true) returning id`, [hash])).rows[0].id;
    const tricky = `It's "quoted", \\backslashed\\, $$dollar$$ $tag$ and unicode: çã 🌱\nsecond line`;
    await source.query(`insert into public.entries(board_id,kind,title,markdown,tags,request_id,request_hash,created_at)
      values($1,'note','Zebra',$2,'{ideas,two}',gen_random_uuid(),$3,'2021-03-04 05:06:07.123456+00')`, [board, tricky, 'a'.repeat(64)]);
    // Enough rows to need two pages, and enough text to need several SQL files.
    await source.query(`insert into public.entries(board_id,kind,markdown,request_id,request_hash,created_at)
      select $1,'note',case when n<=70 then repeat('x',20000) else 'short' end,gen_random_uuid(),$2,timestamptz '2022-01-01'+n*interval '1 minute' from generate_series(1,600) n`, [board, 'b'.repeat(64)]);
    const image = Buffer.from('stored image bytes'), key = `${board}/request/${checksum(image)}.webp`;
    await source.query(`insert into public.entries(board_id,kind,object_key,image_mime,width,height,image_bytes,image_sha256,request_id,request_hash)
      values($1,'photo',$2,'image/webp',10,10,$3,$4,gen_random_uuid(),$4)`, [board, key, image.length, checksum(image)]);
    api.tables.boards = await rows(source, 'boards'); api.tables.entries = await rows(source, 'entries'); api.files.set(key, image);

    const backup = await ops(['backup', folder], api.url);
    assert.equal(backup.code, 0, backup.stderr);
    assert.match(backup.stdout, /602 entries, 1 boards/);
    assert.deepEqual(await readFile(join(folder, 'files', ...key.split('/'))), image);
    assert(await exists(join(folder, 'last-success.txt')));
    assert.doesNotMatch(await readFile(await newest(folder), 'utf8'), /search_document|title_search/);

    const snapshot = await newest(folder);
    const written = await ops(['restore-sql', snapshot]);
    assert.equal(written.code, 0, written.stderr);
    const out = snapshot.replace(/\.json$/, '-sql'), parts = (await readdir(out)).sort();
    assert(parts.length > 2, `${parts.length} files`);
    for (const part of parts) assert((await stat(join(out, part))).size < 1_300_000, part);
    // Running the files twice changes nothing the second time.
    for (let time = 0; time < 2; time++) for (const part of parts) await target.exec(await readFile(join(out, part), 'utf8'));
    for (const table of ['boards', 'entries']) assert.deepEqual(await rows(target, table), await rows(source, table));
    assert.equal((await target.query<{ n: number }>(`select count(*)::int as n from public.entries where search_document @@ plainto_tsquery('simple','zebra')`)).rows[0].n, 1);

    api.files.clear();
    const uploaded = await ops(['restore-files', snapshot], api.url);
    assert.equal(uploaded.code, 0, uploaded.stderr);
    assert.match(uploaded.stdout, /1 uploaded, 0 already there/);
    assert(api.files.get(key)!.includes(image));
    api.files.set(key, image);
    assert.match((await ops(['restore-files', snapshot], api.url)).stdout, /0 uploaded, 1 already there/);
  } finally { api.close(); await source.close(); await target.close(); await rm(folder, { recursive: true, force: true }); }
});

test('later backups download only what is new, keep what was deleted, and report a bad file', async () => {
  const api = await fakeSupabase(), folder = await mkdtemp(join(tmpdir(), 'board-backup-'));
  try {
    const entry = (n: number, bytes: Buffer) => ({ id: `id-${n}`, board_id: 'b', kind: 'photo', created_at: '2026-12-01T00:00:00Z', object_key: `b/${n}/${n}.webp`, image_mime: 'image/webp', image_bytes: bytes.length, image_sha256: checksum(bytes) });
    const first = Buffer.from('first'), second = Buffer.from('second');
    api.tables.boards = [{ id: 'b', title: 'T', created_at: '2026-12-01T00:00:00Z' }];
    api.tables.entries = [entry(1, first), entry(2, second)];
    api.files.set('b/1/1.webp', first); api.files.set('b/2/2.webp', second);
    assert.equal((await ops(['backup', folder], api.url)).code, 0);

    api.tables.entries = [entry(2, second)]; api.files.delete('b/1/1.webp'); api.requests.length = 0;
    assert.equal((await ops(['backup', folder], api.url)).code, 0);
    assert.deepEqual(api.requests.filter(request => request.includes('/storage/')), []);
    assert.equal((await readFile(join(folder, 'files', 'b', '1', '1.webp'), 'utf8')), 'first');
    assert.equal((await snapshots(folder)).length, 2);

    const good = await readFile(join(folder, 'last-success.txt'), 'utf8');
    api.tables.entries.push(entry(3, Buffer.from('what was posted')), { ...entry(4, first), object_key: '../../outside.webp' });
    api.files.set('b/3/3.webp', Buffer.from('something else'));
    const bad = await ops(['backup', folder], api.url);
    assert.notEqual(bad.code, 0); assert.match(bad.stdout, /PROBLEM id-3/); assert.match(bad.stdout, /PROBLEM id-4/);
    assert.equal(await readFile(join(folder, 'last-success.txt'), 'utf8'), good);
    assert.equal(await exists(join(folder, 'files', 'b', '3', '3.webp')), false);
    assert.equal(await exists(join(folder, '..', 'outside.webp')), false);
    assert.equal(api.requests.some(request => request.includes('outside')), false);
  } finally { api.close(); await rm(folder, { recursive: true, force: true }); }
});
