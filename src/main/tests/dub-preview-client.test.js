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
  attributes = {};
  classList = { toggle() {} };
  get options() { return this.children; }
  append(...children) { this.children.push(...children); }
  prepend(child) { this.children.unshift(child); }
  replaceChildren() { this.children = []; }
  setAttribute(name, value) { this.attributes[name] = value; }
  checkValidity() { return true; }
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
    setTime() {} setData() {} select() {} setDubLocks() {} setDisabled(value) { globalThis.dubPreviewDisabled = value; }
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

test('Dub generation leaves other controls usable and preserves a field being typed when generation completes', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  installGlobal(t, 'cancelAnimationFrame', () => {});
  installGlobal(t, 'document', { createElement: tag => Object.assign(new Element(), { tag }) });
  installGlobal(t, 'window', new EventTarget());
  const elements = new Map(), root = new Element();
  root.querySelector = selector => { if (!elements.has(selector)) elements.set(selector, new Element()); return elements.get(selector); };
  const descendants = element => element.children.flatMap(child => [child, ...descendants(child)]);
  root.querySelectorAll = selectors => [...new Set(selectors.split(',').flatMap(value => {
    const selector = value.trim();
    if (selector === '.dub-control') return ['generate', 'takes', 'reference', 'play-preview', 'prev', 'next', 'tool', 'split'].map(id => root.querySelector(`#dub-${id}`));
    if (selector === '#dub-reference-panel .dub-control') return [];
    const [id, tag] = selector.split(' ');
    return tag ? descendants(root.querySelector(id)).filter(element => element.tag === tag) : [root.querySelector(id)];
  }))];
  const timeline = { disabled: false, locks: [] };
  installGlobal(t, 'dubGenerationTimeline', timeline);
  const timelineUrl = moduleUrl(`export class Timeline {
    static fromObject(options) { globalThis.dubGenerationTimeline.options = options; return new Timeline(); }
    setTime() {} setData() {} select() {} fit() {}
    setDubLocks(ids) { globalThis.dubGenerationTimeline.locks = ids; }
    setDisabled(value) { globalThis.dubGenerationTimeline.disabled = value; }
  }`);
  const source = (await clientSource('DubView'))
    .replace("'./Timeline.js'", JSON.stringify(timelineUrl))
    .replace("'./PlaybackController.js'", JSON.stringify(playbackUrl))
    .replace("'./Utils.js'", JSON.stringify(moduleUrl(await clientSource('Utils'))));
  const { DubView } = await import(moduleUrl(source));
  const settings = { fit: 'phrase', cfg: .5, exag: .5 };
  const edits = ['first', 'second'].map((id, index) => ({ id, segmentId: id, enabled: true, replacement: id, original: id, start: index * 10 + 1, end: index * 10 + 2 }));
  const dubs = edits.map(edit => ({ editId: edit.id, selectedTakeId: edit.id, settings, takes: [{ id: edit.id, text: edit.id, duration: 2, legacy: true, warnings: [], blocks: [{ id: edit.id, start: edit.start, sourceStart: 0, sourceEnd: 1, speed: 1, fadeIn: 0, fadeOut: 0, gain: 1 }] }] }));
  const state = { title: { name: 'Movie' }, transcript: { revision: 1, duration: 100 }, edits: { revision: 1, edits }, dubs: { revision: 1, dubs }, references: { references: [], selections: Object.fromEntries(edits.map(edit => [edit.id, { available: true, segmentIds: [], repeat: 1, duration: 0 }])) }, neighborhoods: [], active: null, generation: null };
  const generation = deferred(), calls = [];
  const view = DubView.fromObject({ root, request: async (operation, data, options) => {
    calls.push({ operation, data: structuredClone(data) });
    if (operation === 'dubs.preview') return windowAt(`preview-${data.revision}`);
    if (operation === 'dubs.generate') {
      state.active = operation; state.generation = { editId: 'first', editIds: ['first'], phase: 'generating' };
      options.onProgress({ phase: 'starting' });
      return generation.promise;
    }
    if (operation === 'dubs.change') {
      if (data.revision !== state.dubs.revision) throw Object.assign(new Error('Revision changed'), { code: 'REVISION_CONFLICT' });
      const block = state.dubs.dubs.find(dub => dub.editId === data.change.editId).takes[0].blocks[0];
      for (const key of ['start', 'sourceStart', 'sourceEnd', 'speed', 'fadeIn', 'fadeOut', 'gain']) if (data.change[key] !== undefined) block[key] = data.change[key];
      state.dubs.revision++;
    }
    return structuredClone(state);
  } });
  const click = element => element.dispatchEvent(new Event('click'));
  const speedField = () => descendants(root.querySelector('#dub-inspector')).find(element => element.attributes['aria-label'] === 'Speed (×)');
  view.setConnected(true); await view.open('one');
  click(root.querySelector('#dub-generate')); await settle();
  assert.equal(root.querySelector('#dub-overlay').hidden, true);
  assert.equal(root.querySelector('#dub-generate').disabled, true);
  assert.equal(timeline.disabled, false);
  assert.deepEqual(timeline.locks, ['first']);
  assert.equal(speedField().disabled, true);
  click(root.querySelector('#dub-edits').children[1]);
  assert.equal(speedField().disabled, false);
  click(root.querySelector('#dub-generate')); await settle();
  assert.equal(calls.filter(call => call.operation === 'dubs.generate').length, 1);
  let speed = speedField(); speed.value = '1.2'; speed.dispatchEvent(new Event('input')); speed.dispatchEvent(new Event('change')); await settle();
  assert.equal(state.dubs.dubs[1].takes[0].blocks[0].speed, 1.2);
  assert.equal(timeline.disabled, false);
  t.mock.timers.tick(1500); await settle();
  assert.ok(calls.some(call => call.operation === 'dubs.preview' && call.data.revision === 2));
  speed = speedField(); speed.value = '1.75'; speed.dispatchEvent(new Event('input'));
  state.dubs.revision++; state.active = null; state.generation = null;
  generation.resolve(structuredClone(state)); await settle();
  assert.equal(speedField(), speed);
  assert.equal(speedField().value, '1.75');
  assert.equal(root.querySelector('#dub-generate').disabled, false);
  speed.dispatchEvent(new Event('change')); await settle();
  assert.equal(state.dubs.dubs[1].takes[0].blocks[0].speed, 1.75);
  assert.equal(calls.filter(call => call.operation === 'dubs.change').length, 3);
  assert.equal(root.querySelector('#dub-save').textContent, 'All changes saved');
  view.hide();
});
