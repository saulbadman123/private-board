import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

test('the database owner can delete entries and boards directly; the app cannot, and edits stay blocked', async () => {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema storage;
    create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text,name text);
    alter table storage.objects enable row level security;
    grant usage on schema public, storage to anon, authenticated, service_role;
  `);
  try {
    const folder = new URL('../supabase/migrations/', import.meta.url);
    for (const file of (await readdir(folder)).sort()) await db.exec(await readFile(new URL(file, folder), 'utf8'));
    const hash = 'scrypt$1$131072$8$1$' + '11'.repeat(16) + '$' + '22'.repeat(32), digest = 'b'.repeat(64);
    const board = async (token: string) => (await db.query<{ id: string }>(`select id from public.create_board_with_session('Board',$1,$2,now()+interval '1 day')`, [hash, token.repeat(64)])).rows[0].id;
    const first = await board('a'), other = await board('c');
    const note = async (id: string) => (await db.query<{ id: string }>(`insert into public.entries(board_id,kind,markdown,request_id,request_hash) values($1,'note','Text',gen_random_uuid(),$2) returning id`, [id, digest])).rows[0].id;
    const removed = await note(first); await note(first); await note(other);
    const drawing = (await db.query<{ id: string }>(`insert into public.entries(board_id,kind,object_key,image_mime,width,height,image_bytes,image_sha256,request_id,request_hash)
      values($1,'drawing','key.png','image/png',10,10,10,$2,gen_random_uuid(),$2) returning id`, [first, digest])).rows[0].id;
    const count = async (table: string) => (await db.query<{ n: number }>(`select count(*)::int as n from public.${table}`)).rows[0].n;

    await db.exec('set role service_role');
    for (const sql of ['delete from public.entries', 'delete from public.boards']) await assert.rejects(db.exec(sql), /permission denied/);
    await db.exec('reset role');

    await db.query('delete from public.entries where id=$1', [removed]);
    assert.equal((await db.query<{ object_key: string }>('delete from public.entries where id=$1 returning object_key', [drawing])).rows[0].object_key, 'key.png');
    assert.equal(await count('entries'), 2);
    await db.query('delete from public.boards where id=$1', [first]);
    assert.deepEqual([await count('boards'), await count('entries'), await count('board_sessions')], [1, 1, 1]);
    await assert.rejects(db.exec("update public.entries set markdown='x'"), /immutable/);
    await assert.rejects(db.exec("update public.boards set title='x'"), /immutable/);
    await assert.rejects(db.exec('truncate public.entries'), /immutable/);
  } finally { await db.close(); }
});
