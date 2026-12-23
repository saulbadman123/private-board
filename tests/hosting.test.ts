import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('every page and API response asks search engines to stay out', async () => {
  const { headers } = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  const everywhere = headers.find((rule: { source: string }) => rule.source === '/(.*)').headers;
  assert.equal(everywhere.find((header: { key: string }) => header.key === 'X-Robots-Tag')?.value, 'noindex, nofollow');
});
