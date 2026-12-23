import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { hashPassword, verifyPassword } from '../server/crypto.ts';

// Runs the operator command with the two typed lines on stdin, and no server credentials.
function ops(args: string[], input: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const { SUPABASE_URL: _url, SUPABASE_SECRET_KEY: _key, ...env } = process.env;
  return new Promise(resolve => {
    const child = execFile(process.execPath, [fileURLToPath(new URL('../scripts/ops.mjs', import.meta.url)), ...args], { env },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }));
    child.stdin!.end(input);
  });
}

test('the password command prints one statement that replaces the password and signs everyone out', async () => {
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
    const old = await hashPassword('the old password');
    const board = async (token: string, listed: boolean) => (await db.query<{ id: string }>(`select id from public.create_board_with_session('Board',$1,$2,now()+interval '1 day',$3)`, [old, token.repeat(64), listed])).rows[0].id;
    const id = await board('a', false), listed = await board('c', true);
    const stored = async (of: string) => (await db.query<{ password_hash: string }>('select password_hash from public.boards where id=$1', [of])).rows[0].password_hash;
    const sessions = async (of: string) => (await db.query<{ n: number }>('select count(*)::int as n from public.board_sessions where board_id=$1', [of])).rows[0].n;

    const result = await ops(['password', id], 'a brand new passphrase\na brand new passphrase\n');
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /brand new/);
    await db.exec(result.stdout);
    assert.equal(await verifyPassword('a brand new passphrase', await stored(id)), true);
    assert.equal(await verifyPassword('the old password', await stored(id)), false);
    assert.deepEqual([await sessions(id), await sessions(listed)], [0, 1]);

    // Too short for a listed board: the statement is written so that it cannot touch one.
    const short = await ops(['password', listed], 'thirteen chars\nthirteen chars\n');
    assert.equal(short.code, 0, short.stderr);
    await db.exec(short.stdout);
    assert.equal(await stored(listed), old);

    for (const [args, input] of [[['password', id], 'one long password\ntwo long password\n'], [['password', id], 'short\nshort\n'], [['password', "x' or true"], 'a long password ok\na long password ok\n']] as [string[], string][]) {
      const refused = await ops(args, input);
      assert.notEqual(refused.code, 0); assert.equal(refused.stdout, '');
    }

    // Everything else about a board stays fixed, and the application itself still cannot change a password.
    await assert.rejects(db.exec(`update public.boards set title='x' where id='${id}'`), /immutable/);
    await assert.rejects(db.exec(`update public.boards set listed=true where id='${id}'`), /immutable/);
    await db.exec('set role service_role');
    await assert.rejects(db.query('update public.boards set password_hash=$1 where id=$2', [old, randomUUID()]), /permission denied/);
    await db.exec('reset role');
  } finally { await db.close(); }
});
