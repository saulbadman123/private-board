// Operator tool. Run from a trusted machine with server credentials in .env.local:
//   node --env-file=.env.local scripts/ops.mjs integrity [--out manifest.json]
//   node --env-file=.env.local scripts/ops.mjs cleanup
//   node scripts/ops.mjs password <board-id>
//   node --env-file=.env.backup scripts/ops.mjs backup <folder>
//   node scripts/ops.mjs restore-sql <folder>/snapshots/<time>.json
//   node --env-file=<new project> scripts/ops.mjs restore-files <folder>/snapshots/<time>.json
// `integrity` is read-only. `cleanup` only removes expired sessions and rate-limit
// buckets (the database function cannot touch entries). Neither prints note text.
// `password` needs no credentials: it asks for a new board password and prints the
// SQL to paste into the Supabase SQL Editor. The password itself is never printed.
// `backup` only reads the project. It adds to the folder and never deletes from it.
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { createClient } from '@supabase/supabase-js';

const [command, ...args] = process.argv.slice(2);
const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SECRET_KEY;
const offline = ['password', 'restore-sql'].includes(command);
if (!offline && (!url || !key || !['integrity', 'cleanup', 'backup', 'restore-files'].includes(command))) {
  console.error('Usage: node --env-file=.env.local scripts/ops.mjs <integrity [--out file]|cleanup|backup <folder>|restore-files <snapshot>>\n       node scripts/ops.mjs <password <board-id>|restore-sql <snapshot>>');
  process.exit(2);
}
const db = offline ? null : createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Entries are append-only, so oldest-first offset paging is stable: new posts only land after the end.
async function allRows(table, columns) {
  const rows = [];
  for (let from = 0; ; from += 500) {
    const { data, error } = await db.from(table).select(columns).order('created_at').order('id').range(from, from + 499);
    if (error) throw new Error(`${table} read failed (${error.code ?? 'unknown'})`);
    rows.push(...data);
    if (data.length < 500) return rows;
  }
}

async function inParallel(items, work) {
  let next = 0;
  await Promise.all(Array.from({ length: 4 }, async () => { while (next < items.length) await work(items[next++]); }));
}

// A stored path is `board/request/checksum.ext`. Anything that could leave the backup folder is refused.
const safeKey = key => typeof key === 'string' && /^[\w-]+(\/[\w-]+(\.\w+)?)+$/.test(key);
const fileFor = (folder, key) => join(folder, 'files', ...key.split('/'));
const readIfPresent = path => readFile(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });

function report(problems) {
  for (const problem of problems) console.log(`PROBLEM ${problem.id}: ${problem.problem}`);
  if (problems.length) process.exitCode = 1;
}

async function backup() {
  if (args.length !== 1) throw new Error('Use: backup <folder>');
  const [folder] = args;
  // Entries first, so a board created in between is still read.
  const entries = (await allRows('entries', '*')).map(({ search_document: _, ...row }) => row);
  const boards = (await allRows('boards', '*')).map(({ title_search: _, ...row }) => row);
  await mkdir(join(folder, 'snapshots'), { recursive: true });
  // ponytail: every snapshot holds every row; store only changes if the folder grows too large.
  const snapshot = join(folder, 'snapshots', `${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  await writeFile(snapshot, JSON.stringify({ boards, entries }), { flag: 'wx' });
  let added = 0;
  const problems = [];
  await inParallel(entries.filter(entry => entry.kind !== 'note'), async entry => {
    const problem = text => { problems.push({ id: entry.id, problem: text }); };
    if (!safeKey(entry.object_key)) return problem('unsafe object path');
    const path = fileFor(folder, entry.object_key), kept = await readIfPresent(path);
    if (kept && sha256(kept) === entry.image_sha256) return;
    const download = await db.storage.from('drawings').download(entry.object_key);
    if (download.error || !download.data) return problem('object missing or unreadable');
    const bytes = new Uint8Array(await download.data.arrayBuffer());
    if (sha256(bytes) !== entry.image_sha256) return problem('checksum mismatch');
    await mkdir(dirname(path), { recursive: true });
    // Renamed into place so an interrupted run never leaves half a file under the real name.
    await writeFile(`${path}.part`, bytes);
    await rename(`${path}.part`, path);
    added++;
  });
  console.log(`Backed up: ${entries.length} entries, ${boards.length} boards, ${added} new files.`);
  console.log(`Snapshot: ${snapshot}`);
  report(problems);
  if (!problems.length) await writeFile(join(folder, 'last-success.txt'), `${new Date().toISOString()} ${snapshot}\n`);
}

async function readSnapshot() {
  if (args.length !== 1) throw new Error(`Use: ${command} <folder>/snapshots/<time>.json`);
  const data = JSON.parse(await readFile(args[0], 'utf8'));
  if (!Array.isArray(data?.boards) || !Array.isArray(data?.entries)) throw new Error('That file is not a backup snapshot.');
  return data;
}

// Statements of about 1 MB each, so that every file can be pasted into the SQL Editor.
function inserts(table, rows) {
  const columns = [...new Set(rows.flatMap(row => Object.keys(row)))];
  // Column names come from the file, so only plain identifiers are accepted.
  if (columns.some(name => !/^[a-z_][a-z0-9_]*$/.test(name))) throw new Error('Unexpected column name in the snapshot.');
  const list = columns.join(','), tag = `$r${randomBytes(12).toString('hex')}$`, statements = [];
  let batch = [], size = 0;
  const flush = () => {
    if (batch.length) statements.push(`insert into public.${table}(${list})\nselect ${list} from json_populate_recordset(null::public.${table}, ${tag}[${batch.join(',')}]${tag})\non conflict do nothing;\n`);
    batch = []; size = 0;
  };
  for (const row of rows) {
    const text = JSON.stringify(row), bytes = Buffer.byteLength(text);
    if (size + bytes > 1_000_000) flush();
    batch.push(text); size += bytes;
  }
  flush();
  return statements;
}

async function restoreSql() {
  const { boards, entries } = await readSnapshot();
  const statements = [...inserts('boards', boards), ...inserts('entries', entries)];
  const out = `${args[0].replace(/\.json$/, '')}-sql`;
  await mkdir(out, { recursive: true });
  for (const [index, sql] of statements.entries()) await writeFile(join(out, `${String(index + 1).padStart(3, '0')}.sql`), sql);
  console.log(`${statements.length} files written to ${out}`);
  console.log('Apply all migrations first, then run the files in order in the SQL Editor.');
}

async function restoreFiles() {
  const { entries } = await readSnapshot();
  const folder = dirname(dirname(resolve(args[0])));
  let uploaded = 0, present = 0;
  const problems = [];
  await inParallel(entries.filter(entry => entry.kind !== 'note'), async entry => {
    const problem = text => { problems.push({ id: entry.id, problem: text }); };
    if (!safeKey(entry.object_key)) return problem('unsafe object path');
    const bytes = await readIfPresent(fileFor(folder, entry.object_key));
    if (!bytes || sha256(bytes) !== entry.image_sha256) return problem('backup file missing or changed');
    const bucket = db.storage.from('drawings');
    const { error } = await bucket.upload(entry.object_key, bytes, { contentType: entry.image_mime, upsert: false, cacheControl: '0' });
    if (!error) { uploaded++; return; }
    const existing = await bucket.download(entry.object_key);
    if (existing.data && sha256(new Uint8Array(await existing.data.arrayBuffer())) === entry.image_sha256) present++;
    else problem('upload failed');
  });
  console.log(`Files: ${uploaded} uploaded, ${present} already there.`);
  report(problems);
}

async function cleanup() {
  const { error } = await db.rpc('cleanup_access_state');
  if (error) throw new Error(`cleanup failed (${error.code ?? 'unknown'})`);
  console.log('Expired sessions and rate-limit buckets removed.');
}

async function integrity() {
  const out = args[0] === '--out' ? args[1] : null;
  if (args.length && (args[0] !== '--out' || !out)) throw new Error('Use: integrity [--out file]');
  const entries = await allRows('entries', 'id,board_id,kind,created_at,object_key,image_bytes,image_sha256');
  // Drawings and photos both keep a file in the bucket.
  const drawings = entries.filter(entry => entry.kind !== 'note');
  const problems = [];
  const manifest = [];
  await inParallel(drawings, async entry => {
    const download = await db.storage.from('drawings').download(entry.object_key);
    if (download.error || !download.data) { problems.push({ id: entry.id, problem: 'object missing or unreadable' }); return; }
    const bytes = new Uint8Array(await download.data.arrayBuffer());
    const actual = sha256(bytes);
    if (bytes.length !== entry.image_bytes) problems.push({ id: entry.id, problem: 'size mismatch' });
    if (actual !== entry.image_sha256) problems.push({ id: entry.id, problem: 'checksum mismatch' });
    manifest.push({ id: entry.id, board_id: entry.board_id, object_key: entry.object_key, bytes: bytes.length, sha256: actual });
  });
  manifest.sort((a, b) => a.object_key.localeCompare(b.object_key));
  const photos = drawings.filter(entry => entry.kind === 'photo').length;
  console.log(`Entries: ${entries.length} (${entries.length - drawings.length} notes, ${drawings.length - photos} drawings, ${photos} photos)`);
  console.log(`Images verified: ${manifest.length - problems.filter(p => p.problem !== 'object missing or unreadable').length}/${drawings.length}`);
  for (const problem of problems) console.log(`PROBLEM ${problem.id}: ${problem.problem}`);
  if (out) {
    // The manifest lists board IDs and object paths. Store it with the same care as a backup.
    await writeFile(out, JSON.stringify({ generatedAt: new Date().toISOString(), entries: entries.length, drawings: manifest }, null, 2), { encoding: 'utf8', flag: 'wx' });
    console.log(`Manifest written to ${out}`);
  }
  if (problems.length) process.exitCode = 1;
}

// Typed input is not echoed. Piped input works too: the password on two lines.
async function newPassword() {
  const silent = new Writable({ write(chunk, encoding, done) { done(); } });
  const reader = createInterface({ input: process.stdin, output: silent, terminal: !!process.stdin.isTTY });
  reader.on('SIGINT', () => process.exit(130));
  const lines = reader[Symbol.asyncIterator]();
  const ask = async prompt => { process.stderr.write(prompt); const { value } = await lines.next(); process.stderr.write('\n'); return value ?? ''; };
  try {
    const first = await ask('New board password: ');
    if (await ask('Type it again: ') !== first) throw new Error('The two passwords differ. Nothing was changed.');
    return first;
  } finally { reader.close(); }
}

async function password() {
  const id = args[0] ?? '';
  if (args.length !== 1 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error('Use: password <board-id> (the ID in the board link, after /b/)');
  const [{ password: check }, { hashPassword }] = await Promise.all([import('../server/app.ts'), import('../server/crypto.ts')]);
  const secret = check(await newPassword(), true);
  // Boards listed in search need 16 characters. A shorter one is written so it cannot apply to them.
  const short = [...secret].length < 16;
  console.log(`update public.boards set password_hash = '${await hashPassword(secret)}' where id = '${id.toLowerCase()}'${short ? ' and not listed' : ''} returning title;`);
  console.error(`\nPaste the line above into the Supabase SQL Editor and run it. It signs everyone out of the board.\nIt should return the board's name.${short ? ' If it returns no rows, check the ID; a board listed in search needs at least 16 characters.' : ' If it returns no rows, check the ID.'}`);
}

try { await ({ cleanup, integrity, password, backup, 'restore-sql': restoreSql, 'restore-files': restoreFiles })[command](); }
catch (error) { console.error(error instanceof Error ? error.message : 'Operation failed'); process.exitCode = 1; }
