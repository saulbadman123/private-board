import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { mountBoard } from '../src/board.ts';
import { clearDraft, hasDraftsFor, photoDraftFor } from '../src/drafts.ts';
import { fitWithin } from '../src/photo-composer.ts';

async function until(condition: () => boolean) { for (let i = 0; i < 150; i++) { if (condition()) return; await new Promise(resolve => setTimeout(resolve, 10)); } throw new Error('UI condition did not settle'); }

// jsdom has no image decoding, so createImageBitmap and the canvas are recorded stand-ins.
function environment() {
  const dom = new JSDOM('<!doctype html><div id="app"><main id="main" data-view="compose"><div id="board"></div></main></div>', { url: 'https://board.example', pretendToBeVisual: true });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const calls: unknown[][] = [];
  const decode = async (file: Blob, options: unknown) => {
    calls.push(['decode', options]);
    if (file.type === 'image/heic') throw new Error('cannot decode');
    return { width: 4000, height: 3000, close: () => { calls.push(['close']); } };
  };
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, location: dom.window.location, navigator: dom.window.navigator, Event: dom.window.Event, DOMException: dom.window.DOMException, requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), createImageBitmap: decode })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  const context = { fillStyle: '', imageSmoothingQuality: '', fillRect(...args: number[]) { calls.push(['fill', this.fillStyle, ...args]); }, drawImage(_: unknown, ...args: number[]) { calls.push(['draw', ...args]); } };
  Object.defineProperty(dom.window.HTMLCanvasElement.prototype, 'getContext', { value: () => context });
  Object.defineProperty(dom.window.HTMLCanvasElement.prototype, 'toBlob', { value: (callback: (blob: Blob) => void, type: string, quality: number) => { calls.push(['encode', type, quality]); callback(new Blob([new Uint8Array([9, 8, 7])], { type })); } });
  const oldFetch = globalThis.fetch, doc = dom.window.document;
  return {
    dom, doc, root: doc.querySelector<HTMLElement>('#board')!, calls,
    $: <T extends Element = HTMLElement>(selector: string) => doc.querySelector<T>(selector)!,
    restore() { globalThis.fetch = oldFetch; for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); } dom.window.close(); }
  };
}
type Env = ReturnType<typeof environment>;
function compose(env: Env, id: string) {
  const paths: string[] = [], toasts: string[] = [];
  const dispose = mountBoard({ container: env.root, view: 'compose', mode: 'photo', response: { board: { id, title: 'Test', created_at: new Date().toISOString() }, expiresAt: new Date(Date.now() + 60000).toISOString() }, signal: new AbortController().signal, navigate: path => { paths.push(path); }, expired: () => {}, toast: message => { toasts.push(message); } });
  return { dispose, paths, toasts };
}
function give(env: Env, selector: string, event: string, file: Blob) {
  const input = env.$<HTMLInputElement>(selector);
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  input.dispatchEvent(new env.dom.window.Event(event, { bubbles: true }));
}
const choose = (env: Env, type = 'image/png') => give(env, '#photo-file', 'change', new Blob(['source'], { type }));
const type = (env: Env, selector: string, value: string) => { const field = env.$<HTMLInputElement>(selector); field.value = value; field.dispatchEvent(new env.dom.window.Event('input', { bubbles: true })); };
const submit = (env: Env) => env.$('#photo-form').dispatchEvent(new env.dom.window.Event('submit', { bubbles: true, cancelable: true }));
const post = (env: Env) => env.$<HTMLButtonElement>('#post-photo');

test('fitWithin scales the longest side down and never enlarges', () => {
  assert.deepEqual(fitWithin(4000, 3000, 1600), { width: 1600, height: 1200 });
  assert.deepEqual(fitWithin(3000, 4000, 1600), { width: 1200, height: 1600 });
  assert.deepEqual(fitWithin(800, 600, 1600), { width: 800, height: 600 });
  assert.deepEqual(fitWithin(20000, 3, 1600), { width: 1600, height: 1 });
});

test('a chosen photo is shrunk upright over white into JPEG and previewed', async () => {
  const env = environment(), id = randomUUID(); let dispose = () => {};
  try {
    ({ dispose } = compose(env, id));
    await until(() => !!env.root.querySelector('#photo-file'));
    assert.equal(env.$<HTMLInputElement>('#photo-file').accept, 'image/*');
    assert.equal(env.$('#mode-photo').getAttribute('aria-selected'), 'true'); assert(!env.$('#photo-composer').hidden); assert(env.$('#write-composer').hidden);
    assert(post(env).disabled); assert(!hasDraftsFor(id));
    choose(env);
    await until(() => !post(env).disabled);
    assert.deepEqual(env.calls, [['decode', { imageOrientation: 'from-image' }], ['fill', '#ffffff', 0, 0, 1600, 1200], ['draw', 0, 0, 1600, 1200], ['close'], ['encode', 'image/jpeg', 0.85]]);
    assert.match(env.$<HTMLImageElement>('#photo-preview').src, /^blob:/); assert(!env.$('#photo-preview').hidden);
    assert(hasDraftsFor(id));
    // Removing it leaves nothing behind.
    env.$<HTMLButtonElement>('#remove-photo').click();
    assert(post(env).disabled); assert(env.$('#photo-preview').hidden); assert(!hasDraftsFor(id));
  } finally { dispose(); clearDraft(id); env.restore(); }
});

test('a file the browser cannot decode shows a message and keeps the typed fields', async () => {
  const env = environment(), id = randomUUID(); let dispose = () => {};
  try {
    ({ dispose } = compose(env, id));
    await until(() => !!env.root.querySelector('#photo-file'));
    type(env, '#photo-title', 'Sunset'); type(env, '#photo-caption', 'Over the sea'); type(env, '#photo-tags', 'trip');
    choose(env, 'image/heic');
    await until(() => !env.$('#photo-error').hidden);
    assert.equal(env.$('#photo-error').textContent, 'This file type is not supported. Use JPEG, PNG or WebP.');
    assert.deepEqual(['#photo-title', '#photo-caption', '#photo-tags'].map(field => env.$<HTMLInputElement>(field).value), ['Sunset', 'Over the sea', 'trip']);
    assert.equal(photoDraftFor(id).caption, 'Over the sea'); assert(post(env).disabled);
  } finally { dispose(); clearDraft(id); env.restore(); }
});

test('an uncertain upload keeps the draft and retries the identical bytes and request ID; a refusal unlocks it', async () => {
  const env = environment(), id = randomUUID(), entryId = randomUUID(); let dispose = () => {};
  const sent: { requestId: unknown; image: number[]; kind: unknown; tags: unknown; type: string }[] = [];
  let mode: 'offline' | 'refused' | 'ok' = 'offline';
  try {
    globalThis.fetch = async (url, init) => {
      if (!(init?.body instanceof FormData)) return Response.json({ entries: [], nextCursor: null });
      const data = init.body, image = data.get('image') as File;
      sent.push({ requestId: data.get('requestId'), kind: data.get('kind'), tags: data.get('tags'), type: image.type, image: [...new Uint8Array(await image.arrayBuffer())] });
      if (mode === 'offline') throw new Error('offline');
      if (mode === 'refused') return Response.json({ error: { code: 'IMAGE', message: 'Choose another file.' } }, { status: 400 });
      return Response.json({ entry: { id: entryId, board_id: id, kind: 'photo' }, replayed: false }, { status: 201 });
    };
    const ctx = compose(env, id); dispose = ctx.dispose;
    await until(() => !!env.root.querySelector('#photo-file'));
    type(env, '#photo-tags', 'trip, sea'); choose(env);
    await until(() => !post(env).disabled);
    submit(env); await until(() => !env.$('#photo-error').hidden && post(env).textContent === 'Retry posting');
    assert(env.$<HTMLInputElement>('#photo-file').disabled); assert(env.$<HTMLInputElement>('#photo-title').readOnly); assert(env.$<HTMLButtonElement>('#remove-photo').disabled);
    mode = 'refused'; submit(env); await until(() => post(env).textContent === 'Post photo ↗');
    assert.deepEqual(sent[1], sent[0]);
    assert.deepEqual([sent[0].kind, sent[0].type, sent[0].tags, sent[0].image], ['photo', 'image/jpeg', '["trip","sea"]', [9, 8, 7]]);
    assert.equal(env.calls.filter(call => call[0] === 'encode').length, 1);
    assert(!env.$<HTMLInputElement>('#photo-file').disabled); assert(!post(env).disabled);
    mode = 'ok'; submit(env); await until(() => ctx.paths.includes(`/b/${id}`));
    assert.notEqual(sent[2].requestId, sent[0].requestId);
    assert(ctx.toasts.includes('Photo posted. It’s here to stay.')); assert(!hasDraftsFor(id));
  } finally { dispose(); clearDraft(id); env.restore(); }
});

test('the three compose tabs cycle with arrow keys and a photo draft is offered again from the board', async () => {
  const env = environment(), id = randomUUID(); let dispose = () => {};
  try {
    globalThis.fetch = async () => Response.json({ entries: [], pageCursor: null, nextCursor: null });
    ({ dispose } = compose(env, id));
    await until(() => !!env.root.querySelector('#photo-file'));
    const key = (selector: string, name: string) => env.$(selector).dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
    const selected = () => env.$('.composer-modes [aria-selected=true]').id;
    key('#mode-photo', 'ArrowRight'); assert.equal(selected(), 'mode-write');
    key('#mode-write', 'ArrowLeft'); assert.equal(selected(), 'mode-photo');
    key('#mode-photo', 'ArrowLeft'); assert.equal(selected(), 'mode-draw');
    key('#mode-draw', 'End'); assert.equal(selected(), 'mode-photo');
    key('#mode-photo', 'Home'); assert.equal(selected(), 'mode-write');
    type(env, '#photo-title', 'Kept');
    dispose();
    dispose = mountBoard({ container: env.root, response: { board: { id, title: 'Test', created_at: new Date().toISOString() }, expiresAt: new Date(Date.now() + 60000).toISOString() }, signal: new AbortController().signal, navigate: () => {}, expired: () => {}, toast: () => {} });
    assert.equal(env.$('#go-photo').textContent, 'Continue photo');
    assert.equal(env.$('#go-photo').getAttribute('href'), `/b/${id}/new?mode=photo`);
  } finally { dispose(); clearDraft(id); env.restore(); }
});

test('a photo still being prepared counts as a draft, finishes after leaving, and is there on return', async () => {
  const env = environment(), id = randomUUID(); let dispose = () => {};
  let finish = () => {};
  try {
    Object.defineProperty(globalThis, 'createImageBitmap', { configurable: true, value: () => new Promise(resolve => { finish = () => resolve({ width: 800, height: 600, close() {} }); }) });
    ({ dispose } = compose(env, id));
    await until(() => !!env.root.querySelector('#photo-file'));
    choose(env);
    assert(hasDraftsFor(id)); assert.equal(env.$('#photo-status').textContent, 'Preparing photo…'); assert(post(env).disabled);
    dispose(); finish();
    await until(() => !!photoDraftFor(id).blob);
    ({ dispose } = compose(env, id));
    await until(() => !!env.root.querySelector('#photo-file') && !post(env).disabled);
    assert(!env.$('#photo-preview').hidden); assert.equal(env.$('#photo-status').textContent, '');
  } finally { dispose(); clearDraft(id); env.restore(); }
});

test('an unsupported replacement keeps the photo already chosen and says so', async () => {
  const env = environment(), id = randomUUID(); let dispose = () => {};
  try {
    ({ dispose } = compose(env, id));
    await until(() => !!env.root.querySelector('#photo-file'));
    choose(env); await until(() => !post(env).disabled);
    const kept = photoDraftFor(id).blob;
    choose(env, 'image/heic'); await until(() => !env.$('#photo-error').hidden);
    assert.equal(env.$('#photo-error').textContent, 'This file type is not supported. Use JPEG, PNG or WebP. The earlier photo is still selected.');
    assert.equal(photoDraftFor(id).blob, kept); assert(!post(env).disabled); assert(!env.$('#photo-preview').hidden);
  } finally { dispose(); clearDraft(id); env.restore(); }
});

test('a GIF or animated WebP is announced as becoming a still picture', async () => {
  const env = environment(), id = randomUUID(); let dispose = () => {};
  const webp = (flags: number) => { const bytes = new Uint8Array(30); bytes.set(Buffer.from('RIFF'), 0); bytes.set(Buffer.from('WEBPVP8X'), 8); bytes[20] = flags; return new Blob([bytes], { type: 'image/webp' }); };
  try {
    ({ dispose } = compose(env, id));
    await until(() => !!env.root.querySelector('#photo-file'));
    for (const [file, still] of [[webp(0x02), true], [webp(0x10), false], [new Blob(['GIF89a'], { type: 'image/gif' }), true], [new Blob(['png'], { type: 'image/png' }), false]] as const) {
      give(env, '#photo-file', 'change', file);
      await until(() => !post(env).disabled);
      assert.equal(env.$('#photo-still').hidden, !still, file.type);
    }
    give(env, '#photo-file', 'change', webp(0x02)); await until(() => !env.$('#photo-still').hidden);
    env.$<HTMLButtonElement>('#remove-photo').click(); assert(env.$('#photo-still').hidden);
  } finally { dispose(); clearDraft(id); env.restore(); }
});

test('a picture can be dropped on the photo screen or pasted; text pastes and a hidden screen are left alone', async () => {
  const env = environment(), id = randomUUID(); let dispose = () => {};
  const picture = () => new Blob(['source'], { type: 'image/png' });
  // jsdom has neither DataTransfer nor ClipboardEvent, so the events carry just the part the screen reads.
  const send = (target: EventTarget, name: string, key: string, files: Blob[]) => {
    const event = new env.dom.window.Event(name, { bubbles: true, cancelable: true });
    Object.defineProperty(event, key, { value: { files, types: files.length ? ['Files'] : ['text/plain'] } });
    target.dispatchEvent(event); return event.defaultPrevented;
  };
  try {
    ({ dispose } = compose(env, id));
    await until(() => !!env.root.querySelector('#photo-file'));
    const zone = env.$('#photo-composer');
    assert(send(zone, 'dragover', 'dataTransfer', [picture()]));
    assert(send(zone, 'drop', 'dataTransfer', [picture()]));
    await until(() => !post(env).disabled);
    env.$<HTMLButtonElement>('#remove-photo').click();
    assert(!send(env.$('#photo-title'), 'paste', 'clipboardData', []));
    assert(send(env.$('#photo-title'), 'paste', 'clipboardData', [picture()]));
    await until(() => !post(env).disabled);
    env.$<HTMLButtonElement>('#remove-photo').click();
    env.$<HTMLButtonElement>('#mode-write').click();
    assert(!send(env.doc.body, 'paste', 'clipboardData', [picture()])); assert(!hasDraftsFor(id));
    dispose(); dispose = () => {};
    assert(!send(env.doc.body, 'paste', 'clipboardData', [picture()])); assert(!hasDraftsFor(id));
  } finally { dispose(); clearDraft(id); env.restore(); }
});
