import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { PGlite } from '@electric-sql/pglite';
import { createApp } from '../server/app.ts';
import { digestToken, newToken } from '../server/crypto.ts';
import { checksum, optimizeDrawing, optimizePhoto } from '../server/images.ts';
import { MemoryStore } from './memory-store.ts';

test('the database stores photo posts under their own rules and leaves drawing rules unchanged', async () => {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema storage;
    create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text,name text);
    alter table storage.objects enable row level security;
    grant usage on schema public, storage to anon, authenticated, service_role;
    grant all on storage.objects to service_role;
  `);
  try {
    const folder = new URL('../supabase/migrations/', import.meta.url);
    for (const file of (await readdir(folder)).sort()) await db.exec(await readFile(new URL(file, folder), 'utf8'));
    const hash = 'scrypt$1$131072$8$1$' + '11'.repeat(16) + '$' + '22'.repeat(32), token = 'a'.repeat(64), digest = 'b'.repeat(64);
    const board = (await db.query<{ id: string }>(`select id from public.create_board_with_session('Board',$1,$2,now()+interval '1 day')`, [hash, token])).rows[0].id;
    const request = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    async function post(fn: 'post_photo' | 'post_drawing', n: number, { width = 1200, height = 1600, mime = 'image/webp' } = {}) {
      const key = `${board}/${request(n)}/${digest}.${mime === 'image/webp' ? 'webp' : 'png'}`;
      await db.query(`insert into storage.objects(bucket_id,name) values('drawings',$1)`, [key]);
      return (await db.query<{ entry: Record<string, unknown>; replayed: boolean }>(
        `select * from public.${fn}($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [board, token, request(n), digest, 'Sunset', 'Over the sea', ['trip'], key, width, height, mime, 10, digest])).rows[0];
    }

    await db.exec('set role service_role');
    const posted = await post('post_photo', 1);
    assert.deepEqual([posted.entry.kind, posted.entry.width, posted.entry.height, posted.entry.drawing_caption, posted.replayed], ['photo', 1200, 1600, 'Over the sea', false]);
    assert.equal((await post('post_photo', 1)).replayed, true);
    assert.equal((await post('post_photo', 2, { width: 1600, height: 1600 })).entry.kind, 'photo');
    await assert.rejects(post('post_photo', 3, { mime: 'image/png' }), /Invalid drawing path|check constraint/);
    await assert.rejects(post('post_photo', 4, { width: 1601, height: 10 }), /check constraint/);
    await assert.rejects(post('post_drawing', 5, { width: 1600, height: 1600 }), /check constraint/);
    // A request ID that already belongs to a photo cannot be replayed as a drawing.
    await assert.rejects(post('post_drawing', 1, { height: 1200 }), /Submission conflict/);
    await post('post_drawing', 6, { width: 1600, height: 1200, mime: 'image/png' });
    await db.query(`insert into public.entries(board_id,kind,markdown,request_id,request_hash) values($1,'note','Text',gen_random_uuid(),$2)`, [board, digest]);

    const found = async (kind: string, q = '') => (await db.query<{ kind: string }>(`select kind from public.search_board_entries($1,$2,$3)`, [board, q, kind])).rows.map(row => row.kind);
    assert.deepEqual(await found('photo'), ['photo', 'photo']);
    assert.deepEqual(await found('photo', 'sea'), ['photo', 'photo']);
    assert.equal((await found('all')).length, 4);
    await db.exec('reset role');

    for (const role of ['anon', 'authenticated']) {
      await db.exec(`set role ${role}`);
      await assert.rejects(post('post_photo', 7), /permission denied/);
      await db.exec('reset role');
    }
    await db.query(`delete from public.entries where kind='photo'`);
    assert.equal((await db.query<{ n: number }>('select count(*)::int as n from public.entries')).rows[0].n, 2);
  } finally { await db.close(); }
});

const config = { origin: 'https://board.example', supabaseUrl: 'https://test.supabase.co', secretKey: 'test', rateSecret: 's'.repeat(64), production: true };
const canvas = (width: number, height: number, background = 'white') => sharp({ create: { width, height, channels: 3, background } });

// 80 x 40, left half red and right half blue, tagged "rotate 90 degrees clockwise" and carrying a GPS position.
async function phoneJpeg() {
  const red = await canvas(40, 40, '#ff0000').png().toBuffer();
  return canvas(80, 40, '#0000ff').composite([{ input: red, left: 0, top: 0 }])
    .withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 30/1 0/1' } }).withMetadata({ orientation: 6 }).jpeg({ quality: 95 }).toBuffer();
}

test('a phone photo is stored upright as WebP with no EXIF or GPS', async () => {
  const input = await phoneJpeg(), before = await sharp(input).metadata();
  assert.equal(before.orientation, 6); assert(before.exif?.includes('N'), 'the fixture carries EXIF');
  const photo = await optimizePhoto(input, 'image/jpeg');
  assert.deepEqual([photo.mime, photo.extension, photo.width, photo.height], ['image/webp', 'webp', 40, 80]);
  assert.equal(photo.sha256, checksum(photo.bytes));
  const after = await sharp(photo.bytes).metadata();
  assert(!after.exif); assert(!after.xmp); assert(!after.icc); assert(!after.orientation);
  const { data, info } = await sharp(photo.bytes).raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => [...data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3)];
  const top = at(20, 10), bottom = at(20, 70);
  assert(top[0] > 200 && top[2] < 60, `top is red, got ${top}`); assert(bottom[2] > 200 && bottom[0] < 60, `bottom is blue, got ${bottom}`);
});

test('photo validation rejects oversize, animated, unknown and mislabelled files; drawings still refuse JPEG', async () => {
  const jpeg = await canvas(10, 10).jpeg().toBuffer();
  for (const [width, height] of [[1601, 10], [10, 1601]]) await assert.rejects(optimizePhoto(await canvas(width, height).jpeg().toBuffer(), 'image/jpeg'), { status: 400 });
  const square = await optimizePhoto(await canvas(1600, 1600).jpeg().toBuffer(), 'image/jpeg');
  assert.deepEqual([square.width, square.height], [1600, 1600]);
  for (const mime of ['image/png', 'image/webp'] as const) {
    const input = await canvas(10, 10)[mime === 'image/png' ? 'png' : 'webp']().toBuffer();
    assert.equal((await optimizePhoto(input, mime)).mime, 'image/webp');
  }
  const animated = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPANIM'), Buffer.alloc(4)]);
  await assert.rejects(optimizePhoto(animated, 'image/webp'), /Animated/);
  await assert.rejects(optimizePhoto(Buffer.from('GIF89a' + '\0'.repeat(40)), 'image/gif'), { status: 400 });
  await assert.rejects(optimizePhoto(jpeg, 'image/png'), { status: 400 });
  await assert.rejects(optimizePhoto(Buffer.from([0xff, 0xd8, 0xff, ...Array(40).fill(0)]), 'image/jpeg'), { status: 400 });
  await assert.rejects(optimizePhoto(Buffer.alloc(3 * 1024 * 1024 + 1), 'image/jpeg'), { status: 413 });
  await assert.rejects(optimizeDrawing(jpeg, 'image/jpeg'), { status: 400 });
});

test('posting a photo needs a board grant, replays safely, and serves the image to members only', async () => {
  const store = new MemoryStore(), id = randomUUID(), token = newToken(), requestId = randomUUID(), bytes = await phoneJpeg();
  store.credentials.set(id, { id, title: 'Private', password_hash: 'unused', created_at: new Date().toISOString() });
  await store.grant(digestToken(token), id, new Date(Date.now() + 86400000).toISOString());
  const app = createApp(store, config), path = `/api/boards/${id}/entries`;
  const form = (over: Record<string, string | Blob> = {}) => {
    const data = new FormData();
    for (const [key, value] of Object.entries({ kind: 'photo', requestId, title: 'Sunset', caption: 'Over the sea', tags: '["trip"]', image: new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }), ...over })) data.set(key, value);
    return data;
  };
  const request = (url: string, data?: FormData, member = true) => new Request(config.origin + url, { method: data ? 'POST' : 'GET', headers: { origin: config.origin, 'x-board-request': '1', 'sec-fetch-site': 'same-origin', 'x-vercel-forwarded-for': '203.0.113.1', ...(member ? { cookie: `__Host-board_session=${token}` } : {}) }, body: data });

  assert.equal((await app(request(path, form(), false))).status, 401);
  assert.equal(store.files.size, 0);
  const posted = await app(request(path, form())); assert.equal(posted.status, 201);
  const { entry } = await posted.json();
  assert.deepEqual([entry.kind, entry.width, entry.height, entry.image_mime, entry.drawing_caption], ['photo', 40, 80, 'image/webp', 'Over the sea']);
  assert([...store.files.keys()][0].endsWith('.webp'));
  const again = await app(request(path, form())); assert.equal(again.status, 200); assert.equal((await again.json()).replayed, true);
  const changed = await canvas(12, 12).jpeg().toBuffer();
  assert.equal((await app(request(path, form({ image: new Blob([new Uint8Array(changed)], { type: 'image/jpeg' }) })))).status, 409);
  assert.equal((await app(request(path, form({ kind: 'drawing' })))).status, 409);
  assert.equal((await app(request(path, form({ kind: 'video' })))).status, 400);
  assert.equal(store.files.size, 1);
  // Multipart sends each line break as two characters; the 280 limit counts it as one, as the field does.
  const lines = `${'a'.repeat(139)}\r\n${'b'.repeat(140)}`;
  const multiline = await app(request(path, form({ requestId: randomUUID(), caption: lines })));
  assert.equal(multiline.status, 201);
  assert.equal((await multiline.json()).entry.drawing_caption, `${'a'.repeat(139)}\n${'b'.repeat(140)}`);

  const page = await (await app(request(`${path}?kind=photo`))).json();
  assert.deepEqual(page.entries.map((item: { kind: string; width: number }) => [item.kind, item.width]), [['photo', 40], ['photo', 40]]);
  assert.equal((await (await app(request(`${path}?kind=drawing`))).json()).entries.length, 0);
  const image = await app(request(`${path}/${entry.id}/image`));
  assert.equal(image.status, 200); assert.equal(image.headers.get('content-type'), 'image/webp');
  assert.match(image.headers.get('content-disposition')!, /photo\.webp/); assert.match(image.headers.get('cache-control')!, /no-store/);
  assert.equal((await app(request(`${path}/${entry.id}/image`, undefined, false))).status, 401);
});

test('the integrity tool verifies photo files as well as drawings', async () => {
  const bytes = Buffer.from('stored image bytes'), sha256 = checksum(bytes);
  const entry = (kind: string, n: number) => ({ id: `id-${n}`, board_id: 'b', kind, created_at: '2026-12-01T00:00:00Z', object_key: kind === 'note' ? null : `b/${kind}.webp`, image_bytes: kind === 'note' ? null : bytes.length, image_sha256: kind === 'note' ? null : sha256 });
  const server = createServer((request, response) => {
    if (request.url!.startsWith('/rest/v1/entries')) { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify([entry('note', 1), entry('drawing', 2), entry('photo', 3)])); }
    else if (request.url!.includes('photo.webp')) response.end('corrupted');
    else response.end(bytes);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const run = promisify(execFile)(process.execPath, [fileURLToPath(new URL('../scripts/ops.mjs', import.meta.url)), 'integrity'], { env: { ...process.env, SUPABASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, SUPABASE_SECRET_KEY: 'test-key' } });
    const failure = await run.then(() => null, (error: { stdout: string }) => error);
    assert(failure, 'a corrupted photo makes the tool exit non-zero');
    assert.match(failure.stdout, /1 notes, 1 drawings, 1 photos/); assert.match(failure.stdout, /PROBLEM id-3/); assert.doesNotMatch(failure.stdout, /PROBLEM id-2/);
  } finally { server.close(); }
});
