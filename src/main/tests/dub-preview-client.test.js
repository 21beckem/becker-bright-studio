import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const clientSource = name => readFile(new URL(`../../clients/studio/${name}.js`, import.meta.url), 'utf8');
const playbackUrl = moduleUrl(await clientSource('PlaybackController'));
const { PlaybackController } = await import(playbackUrl);
const settle = async () => { for (let index = 0; index < 30; index++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
function installGlobal(t, name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  t.after(() => { if (previous) Object.defineProperty(globalThis, name, previous); else delete globalThis[name]; });
}

class Element extends EventTarget {
  children = []; dataset = {}; style = {}; value = ''; textContent = ''; paused = true; currentTime = 0; disabled = false;
  classList = { toggle() {} };
  get options() { return this.children; }
  append(...children) { this.children.push(...children); }
  prepend(child) { this.children.unshift(child); }
  replaceChildren() { this.children = []; }
  setAttribute() {}
  removeAttribute(name) { delete this[name]; }
  pause() { this.paused = true; }
  async play() { this.paused = false; }
  load() { if (this.src) queueMicrotask(() => this.dispatchEvent(new Event('loadedmetadata'))); }
}

function playback(request) {
  const video = new Element(), statuses = [];
  const controller = PlaybackController.fromObject({ video, request, onTime() {}, onStatus: (...status) => statuses.push(status) });
  controller.configure({ operation: 'dubs.preview', data: () => ({ revision: 1 }) });
  return { controller, video, statuses };
}
const windowAt = (url, start = 0) => ({ url, start, duration: 20 });

test('preview requests finish in sequence and skip superseded pending requests', async t => {
  installGlobal(t, 'cancelAnimationFrame', () => {});
  const first = deferred(), latest = deferred(), calls = [];
  const { controller, video } = playback((op, data) => { calls.push(data); return calls.length === 1 ? first.promise : latest.promise; });
  const opening = controller.open('one', 100);
  await settle();
  const second = controller.refresh(2), third = controller.refresh(3);
  await settle();
  assert.equal(calls.length, 1);
  first.resolve(windowAt('outdated'));
  await settle();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].time, 3);
  assert.equal(video.src, undefined);
  latest.resolve(windowAt('latest'));
  await Promise.all([opening, second, third]);
  assert.equal(video.src, 'latest');
  assert.equal(controller.time, 3);
});

test('deferred playback does not bypass debounce and obsolete errors stay hidden', async t => {
  installGlobal(t, 'cancelAnimationFrame', () => {});
  const first = deferred(), calls = [];
  const { controller, statuses, video } = playback((op, data) => { calls.push(data); return first.promise; });
  const opening = controller.open('one', 100);
  await settle();
  controller.invalidate(true);
  await controller.seek(8);
  await controller.toggle();
  assert.equal(controller.time, 8);
  assert.equal(calls.length, 1);
  first.reject(new Error('obsolete failure'));
  await opening;
  assert.equal(statuses.some(([message]) => message === 'obsolete failure'), false);
  assert.equal(video.src, undefined);
});

test('navigation cancels metadata loading and applies only the new mode and workspace', async t => {
  installGlobal(t, 'cancelAnimationFrame', () => {});
  const calls = [];
  const { controller, video } = playback(async (op, data) => { calls.push(data); return windowAt(data.work); });
  video.load = () => {};
  const opening = controller.open('old', 100);
  await settle();
  controller.close();
  await opening;
  video.load = Element.prototype.load;
  controller.configure({ operation: 'dubs.preview', data: () => ({ mode: 'original' }) });
  await controller.open('new', 100);
  assert.equal(video.src, 'new');
  assert.equal(calls.at(-1).mode, 'original');
});

test('a failed current render can be retried', async t => {
  installGlobal(t, 'cancelAnimationFrame', () => {});
  let fail = true;
  const { controller, video, statuses } = playback(async () => { if (fail) throw new Error('render failed'); return windowAt('retry'); });
  await controller.open('one', 100);
  assert.deepEqual(statuses.at(-1), ['render failed', true]);
  fail = false;
  await controller.refresh();
  assert.equal(video.src, 'retry');
});

test('Dub editing unlocks before rendering, debounces 1500ms, and cancels hidden work', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  installGlobal(t, 'cancelAnimationFrame', () => {});
  const elements = new Map(), root = new Element();
  root.querySelector = selector => { if (!elements.has(selector)) elements.set(selector, new Element()); return elements.get(selector); };
  root.querySelectorAll = () => [...elements.values()];
  installGlobal(t, 'document', { createElement: () => new Element() });
  installGlobal(t, 'window', new EventTarget());
  const timelineUrl = moduleUrl(`export class Timeline {
    static fromObject(options) { globalThis.dubPreviewTimeline = options; return new Timeline(); }
    setTime() {} setData() {} select() {} setDisabled(value) { globalThis.dubPreviewDisabled = value; }
  }`);
  const source = (await clientSource('DubView'))
    .replace("'./Timeline.js'", JSON.stringify(timelineUrl))
    .replace("'./PlaybackController.js'", JSON.stringify(playbackUrl))
    .replace("'./Utils.js'", JSON.stringify(moduleUrl(await clientSource('Utils'))));
  const { DubView } = await import(moduleUrl(source));
  const state = { title: { name: 'Movie' }, transcript: { revision: 1, duration: 100 }, edits: { revision: 1, edits: [] }, dubs: { revision: 1, dubs: [] }, references: { selections: {}, references: [] }, neighborhoods: [] };
  const render = deferred(), calls = [];
  let previews = 0;
  const view = DubView.fromObject({ root, request: async (operation, data) => {
    calls.push({ operation, data });
    if (operation === 'dubs.preview') return ++previews === 1 ? windowAt('initial') : render.promise;
    if (operation === 'dubs.change') state.dubs.revision++;
    return structuredClone(state);
  } });
  view.setConnected(true);
  await view.open('one');
  const change = () => globalThis.dubPreviewTimeline.onChange({ type: 'block', blockId: 'piece', start: 2 });
  change(); await settle();
  assert.equal(globalThis.dubPreviewDisabled, false);
  assert.equal(root.querySelector('#dub-save').textContent, 'All changes saved');
  t.mock.timers.tick(1499); await settle(); assert.equal(previews, 1);
  change(); await settle();
  t.mock.timers.tick(1499); await settle(); assert.equal(previews, 1);
  t.mock.timers.tick(1); await settle(); assert.equal(previews, 2);
  change(); await settle();
  assert.equal(calls.filter(call => call.operation === 'dubs.change').length, 3);
  assert.equal(globalThis.dubPreviewDisabled, false);
  t.mock.timers.tick(1500); await settle(); assert.equal(previews, 2);
  view.hide();
  render.resolve(windowAt('obsolete'));
  await settle();
  assert.equal(previews, 2);
  assert.equal(root.querySelector('#dub-video').src, undefined);
  delete globalThis.dubPreviewTimeline; delete globalThis.dubPreviewDisabled;
});
