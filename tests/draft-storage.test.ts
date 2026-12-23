import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { JSDOM } from 'jsdom';
import { mountBoard } from '../src/board.ts';
import { clearDraft, draftFor, hasDraftsFor } from '../src/drafts.ts';

function screen() {
  const dom = new JSDOM('<!doctype html><div id="board"></div>', { url: 'https://board.example', pretendToBeVisual: true });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, location: dom.window.location, navigator: dom.window.navigator, localStorage: dom.window.localStorage, Event: dom.window.Event, DOMException: dom.window.DOMException, requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  const oldFetch = globalThis.fetch, root = dom.window.document.querySelector<HTMLElement>('#board')!;
  dom.window.confirm = () => true;
  const sent: { requestId: string; markdown: string }[] = [];
  let offline = false;
  globalThis.fetch = async (_url, init) => {
    if (init?.method !== 'POST') return Response.json({ entries: [], pageCursor: null, nextCursor: null });
    const payload = JSON.parse(String(init.body)); sent.push(payload);
    if (offline) throw new TypeError('offline');
    return Response.json({ entry: { id: randomUUID(), board_id: board, kind: 'note', title: payload.title, markdown: payload.markdown, tags: payload.tags, created_at: new Date().toISOString() }, replayed: false }, { status: 201 });
  };
  const board = randomUUID(), key = `private-board:draft:${board}`;
  const $ = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  let dispose = () => {};
  const open = () => { dispose(); dispose = mountBoard({ container: root, view: 'compose', response: { board: { id: board, title: 'T', created_at: new Date().toISOString() }, expiresAt: new Date(Date.now() + 60000).toISOString() }, signal: new AbortController().signal, navigate: () => {}, expired: () => {}, toast: () => {} }); };
  // A reload loses everything in memory and keeps browser storage. Lock removes both, so put storage back afterwards.
  const reload = () => { dispose(); dispose = () => {}; const kept = dom.window.localStorage.getItem(key); clearDraft(board); if (kept !== null) dom.window.localStorage.setItem(key, kept); open(); };
  const type = (selector: string, value: string) => { const field = $<HTMLTextAreaElement>(selector); field.value = value; field.dispatchEvent(new dom.window.Event('input', { bubbles: true })); };
  const tick = () => $<HTMLInputElement>('#keep-draft').click();
  const submit = () => $('#note-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  const until = async (condition: () => boolean) => { for (let i = 0; i < 200 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 10)); assert(condition(), 'UI did not settle'); };
  const stored = () => { const value = dom.window.localStorage.getItem(key); return value === null ? null : JSON.parse(value); };
  const restore = () => { dispose(); clearDraft(board); globalThis.fetch = oldFetch; for (const [name, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name); } dom.window.close(); };
  return { dom, board, key, $, open, reload, type, tick, submit, until, stored, sent, restore, offline: (value: boolean) => { offline = value; } };
}

test('nothing is written until the box is ticked; then everything comes back after a reload, and a retry is the same submission', async () => {
  const ui = screen();
  try {
    ui.open(); ui.type('#note-body', 'Private thought');
    assert.equal(ui.dom.window.localStorage.length, 0);
    assert(!ui.$<HTMLInputElement>('#keep-draft').checked);
    assert.match(ui.$('#draft-state').textContent!, /this tab only/);
    ui.tick(); ui.type('#note-title', 'A title'); ui.type('#note-tags', 'one, two');
    assert.match(ui.$('#draft-state').textContent!, /on this device/);
    ui.reload();
    assert(ui.$<HTMLInputElement>('#keep-draft').checked);
    assert.deepEqual([ui.$<HTMLTextAreaElement>('#note-body').value, ui.$<HTMLInputElement>('#note-title').value, ui.$<HTMLInputElement>('#note-tags').value], ['Private thought', 'A title', 'one, two']);

    ui.offline(true); ui.submit();
    await ui.until(() => !ui.$('#post-error').hidden);
    ui.reload();
    assert(ui.$<HTMLTextAreaElement>('#note-body').readOnly);
    ui.offline(false); ui.submit();
    await ui.until(() => ui.stored().markdown === '');
    assert.equal(ui.sent[1].requestId, ui.sent[0].requestId);
    // Posted: the text is gone from the device and the choice is remembered.
    assert.deepEqual([ui.stored().title, ui.stored().attempt], ['', null]);
  } finally { ui.restore(); }
});

test('discarding empties the stored text; unticking and Lock remove it altogether', () => {
  const ui = screen();
  try {
    ui.open(); ui.tick(); ui.type('#note-body', 'Changed my mind');
    ui.$('#discard-draft').click();
    assert.equal(ui.stored().markdown, ''); assert(ui.$<HTMLInputElement>('#keep-draft').checked);
    ui.type('#note-body', 'Again'); ui.tick();
    assert.equal(ui.stored(), null);
    assert.equal(ui.$<HTMLTextAreaElement>('#note-body').value, 'Again');
    ui.tick(); assert.equal(ui.stored().markdown, 'Again');
    clearDraft(ui.board);
    assert.equal(ui.stored(), null);
  } finally { ui.restore(); }
});

test('merely showing the writing screen does not overwrite what another tab saved', () => {
  const ui = screen();
  try {
    ui.open(); ui.tick(); ui.type('#note-body', 'This tab');
    const newer = JSON.stringify({ ...ui.stored(), markdown: 'Typed later in another tab' });
    ui.dom.window.localStorage.setItem(ui.key, newer);
    ui.open();
    assert.equal(ui.dom.window.localStorage.getItem(ui.key), newer);
    ui.type('#note-body', 'This tab again');
    assert.equal(ui.stored().markdown, 'This tab again');
  } finally { ui.restore(); }
});

test('the rest of a split note is still offered after a reload', async () => {
  const ui = screen();
  try {
    ui.open(); ui.tick(); ui.type('#note-body', `${'word '.repeat(3000)}\n\n${'more '.repeat(1500)}`);
    ui.$('#review-split').click(); ui.$('#use-first').click();
    ui.reload();
    assert(!ui.$('#remainder-panel').hidden); assert(!ui.$('#undo-split').hidden);
    ui.submit();
    await ui.until(() => !ui.$('#continue-panel').hidden);
    ui.reload();
    assert(!ui.$('#continue-panel').hidden);
    const waiting = ui.stored().remainder;
    assert.match(waiting, /more more/);
    ui.$('#continue-remainder').click();
    assert.equal(ui.$<HTMLTextAreaElement>('#note-body').value, waiting);
  } finally { ui.restore(); }
});

test('an old, broken, or unwritable store never gets in the way', () => {
  const ui = screen();
  try {
    const old = { title: '', markdown: 'Forgotten', tags: '', replyTo: null, remainder: '', split: null, continuation: null, attempt: null, savedAt: Date.now() - 8 * 86400000 };
    ui.dom.window.localStorage.setItem(ui.key, JSON.stringify(old));
    ui.open();
    assert.equal(ui.$<HTMLTextAreaElement>('#note-body').value, ''); assert.equal(ui.stored(), null);
    for (const broken of ['{not json', JSON.stringify({ ...old, savedAt: Date.now(), markdown: 7 }), 'null']) {
      clearDraft(ui.board); ui.dom.window.localStorage.setItem(ui.key, broken);
      ui.open();
      assert.equal(ui.$<HTMLTextAreaElement>('#note-body').value, '', broken); assert.equal(ui.stored(), null, broken);
    }
    // A draft known only to storage still counts, so Lock warns before discarding it.
    clearDraft(ui.board); ui.dom.window.localStorage.setItem(ui.key, JSON.stringify({ ...old, savedAt: Date.now() }));
    assert(hasDraftsFor(ui.board)); assert.equal(draftFor(ui.board).markdown, 'Forgotten');

    clearDraft(ui.board);
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('storage is blocked'); } });
    ui.open(); ui.type('#note-body', 'Still works'); ui.tick();
    assert(!ui.$<HTMLInputElement>('#keep-draft').checked);
    assert.equal(ui.$<HTMLTextAreaElement>('#note-body').value, 'Still works');
    assert.match(ui.$('#draft-state').textContent!, /this tab only/);
  } finally { ui.restore(); }
});
