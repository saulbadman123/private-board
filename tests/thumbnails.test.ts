import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { createApp } from '../server/app.ts';
import { digestToken, newToken } from '../server/crypto.ts';
import { checksum } from '../server/images.ts';
import { MemoryStore } from './memory-store.ts';

const config = { origin: 'https://board.example', supabaseUrl: 'http://unused', secretKey: 'x', rateSecret: 's'.repeat(64), production: true };

test('the feed can ask for a small picture; the stored one is unchanged and still private', async () => {
  const store = new MemoryStore(), id = randomUUID(), token = newToken();
  store.credentials.set(id, { id, title: 'Private', password_hash: 'unused', created_at: new Date().toISOString() });
  await store.grant(digestToken(token), id, new Date(Date.now() + 86400000).toISOString());
  const app = createApp(store, config), path = `/api/boards/${id}/entries`;
  const headers = (member: boolean) => ({ origin: config.origin, 'x-board-request': '1', 'sec-fetch-site': 'same-origin', 'x-vercel-forwarded-for': '203.0.113.1', ...(member ? { cookie: `__Host-board_session=${token}` } : {}) });
  const post = async (width: number, height: number) => {
    const bytes = await sharp({ create: { width, height, channels: 3, background: '#3050d0' } }).jpeg().toBuffer();
    const data = new FormData();
    for (const [key, value] of Object.entries({ kind: 'photo', requestId: randomUUID(), title: '', caption: '', tags: '[]', image: new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }) })) data.set(key, value);
    const response = await app(new Request(config.origin + path, { method: 'POST', headers: headers(true), body: data }));
    return (await response.json()).entry.id as string;
  };
  const get = async (entry: string, query = '', member = true) => {
    const response = await app(new Request(`${config.origin}${path}/${entry}/image${query}`, { headers: headers(member) }));
    return { status: response.status, type: response.headers.get('content-type'), length: Number(response.headers.get('content-length')), bytes: Buffer.from(await response.arrayBuffer()) };
  };
  const size = async (bytes: Buffer) => { const { width, height } = await sharp(bytes).metadata(); return [width, height]; };

  const large = await post(1200, 1600), tiny = await post(100, 100);
  const stored = [...store.files.values()].map(file => Buffer.from(file.bytes));
  const small = await get(large, '?size=small');
  assert.deepEqual([small.status, small.type, small.length, await size(small.bytes)], [200, 'image/webp', small.bytes.length, [720, 960]]);
  assert.deepEqual((await get(large)).bytes, stored[0]);
  // Nothing to shrink: the stored bytes are sent as they are, not re-compressed.
  assert.deepEqual((await get(tiny, '?size=small')).bytes, stored[1]);
  assert.equal((await get(large, '?size=small', false)).status, 401);

  // A picture that cannot be resized is still served.
  const entry = [...store.drawings.values()].find(item => item.id === large)!;
  const broken = new TextEncoder().encode('not an image');
  store.files.get(entry.objectKey)!.bytes = broken; entry.sha256 = checksum(broken);
  const fallback = await get(large, '?size=small');
  assert.deepEqual([fallback.status, fallback.bytes.toString()], [200, 'not an image']);
});
