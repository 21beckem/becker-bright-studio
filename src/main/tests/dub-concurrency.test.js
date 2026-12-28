import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { WebSocket } from 'ws';
import { DubStudioFixture } from './fixtures/DubStudioFixture.js';
import { ApplicationServer } from '../modules/ApplicationServer.js';
import { Title } from '../modules/models/Title.js';

const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'bright-dub-concurrent-'));
  t.after(async () => { assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(directory.includes('bright-dub-concurrent-')); await rm(directory, { recursive: true, force: true }); });
  const f = await DubStudioFixture.fromObject({ directory }).start();
  f.ids = (await f.state()).edits.edits.map(edit => edit.id);
  await f.reference(f.ids[0]); await f.request('dubs.generate', { editId: f.ids[0] });
  await f.reference(f.ids[2], ['second']);
  return f;
}
function holdGeneration(f, t) {
  const started = deferred(), release = deferred(), original = f.clients.tts.generate;
  f.clients.tts.generate = async (...args) => { started.resolve(); await release.promise; return original(...args); };
  t.after(() => release.resolve());
  return { started: started.promise, release: release.resolve };
}
const change = (f, editId, update) => f.request('dubs.change', { change: { editId, ...update } });

test('generation permits another dub to be trimmed, moved, fitted and previewed, preserving saves and restart state', async t => {
  const f = await fixture(t), gate = holdGeneration(f, t);
  const generating = f.request('dubs.generate', { editId: f.ids[2] });
  await gate.started;
  const active = await f.state();
  assert.deepEqual(active.generation.editIds, [f.ids[2]]);
  await assert.rejects(f.request('dubs.generate', { editId: f.ids[0] }), error => error.code === 'BUSY');
  await assert.rejects(change(f, f.ids[2], { type: 'settings', settings: { fit: 'phrase', exag: .6, cfg: .5 } }), error => error.code === 'BUSY');
  await assert.rejects(f.request('dubs.fit', { editId: f.ids[2], mode: 'phrase' }), error => error.code === 'BUSY');
  await assert.rejects(f.reference(f.ids[0]), error => error.code === 'BUSY');
  await assert.rejects(f.orchestrator.execute('library.open', { id: f.libraryId }, 'switch'), error => error.code === 'BUSY');
  let block = active.dubs.dubs[0].takes[0].blocks[0];
  await change(f, f.ids[0], { type: 'block', blockId: block.id, sourceEnd: block.sourceEnd - .05, speed: 1.2 });
  await f.request('dubs.fit', { editId: f.ids[0], mode: 'words' });
  const fitted = await f.state(); block = fitted.dubs.dubs[0].takes[0].blocks[0];
  await change(f, f.ids[0], { type: 'block', blockId: block.id, start: 40, gain: .75 });
  const adjusted = await f.state();
  const preview = await f.request('dubs.preview', { time: 40, mode: 'new' });
  assert.match(preview.url, /composed-/);
  assert.equal((await f.state()).active, 'dubs.generate');
  gate.release(); await generating;
  const final = await f.state();
  assert.deepEqual(final.dubs.dubs.find(dub => dub.editId === f.ids[0]), adjusted.dubs.dubs.find(dub => dub.editId === f.ids[0]));
  assert.equal(final.dubs.dubs.find(dub => dub.editId === f.ids[2]).takes.length, 1);
  assert.equal(final.active, null); assert.equal(final.generation, null);
  const record = await Title.open({ work: f.work, storage: f.storage });
  assert.equal(record.toObject().operations.some(operation => operation.state === 'running'), false);
  const restarted = f.create(); await restarted.initialize();
  assert.deepEqual((await f.state(restarted)).dubs, final.dubs);
});

test('a new recording that conflicts with an intervening move is kept unplaced', async t => {
  const f = await fixture(t), gate = holdGeneration(f, t);
  const generating = f.request('dubs.generate', { editId: f.ids[2] }); await gate.started;
  const state = await f.state(), block = state.dubs.dubs[0].takes[0].blocks[0];
  await change(f, f.ids[0], { type: 'block', blockId: block.id, start: 80 });
  gate.release(); await generating;
  const final = await f.state(), dub = final.dubs.dubs.find(dub => dub.editId === f.ids[2]);
  assert.equal(dub.takes.length, 1);
  assert.deepEqual(dub.takes[0].blocks, []);
  assert.ok(dub.takes[0].unplacedBlocks.length);
  assert.match(dub.takes[0].warnings.join(' '), /without placement/);
  assert.equal(final.dubs.dubs[0].takes[0].blocks[0].start, 80);
});

test('generation failure preserves concurrent changes and releases generation locks', async t => {
  const f = await fixture(t), gate = holdGeneration(f, t);
  const generating = f.request('dubs.generate', { editId: f.ids[2] });
  const rejected = assert.rejects(generating, /Test speech provider unavailable/);
  await gate.started;
  const before = await f.state(), block = before.dubs.dubs[0].takes[0].blocks[0];
  await change(f, f.ids[0], { type: 'block', blockId: block.id, gain: .6 });
  f.fail = true; gate.release(); await rejected;
  const final = await f.state();
  assert.equal(final.dubs.dubs[0].takes[0].blocks[0].gain, .6);
  assert.equal(final.active, null); assert.equal(final.generation, null);
  assert.match(final.lastError, /Test speech provider unavailable/);
  f.fail = false;
  await f.request('dubs.generate', { editId: f.ids[2] });
  assert.equal((await f.state()).dubs.dubs.length, 3);
});

test('generation waits for an in-flight refit save and then merges without dropping its arrangement or operation record', async t => {
  const f = await fixture(t), gate = holdGeneration(f, t), readyToSave = deferred();
  const state = await f.state();
  const generating = f.orchestrator.execute('dubs.generate', { work: f.work, revision: state.dubs.revision, editRevision: state.edits.revision, transcriptRevision: state.transcript.revision, editId: f.ids[2] }, 'background-generation', event => { if (event.phase === 'saving') readyToSave.resolve(); });
  await gate.started;
  const fitting = deferred(), releaseFit = deferred(), originalWrite = f.ffmpeg.write.bind(f.ffmpeg);
  t.after(() => releaseFit.resolve());
  f.ffmpeg.write = async (args, output) => {
    if (dirname(output).endsWith('levels')) { fitting.resolve(); await releaseFit.promise; }
    return originalWrite(args, output);
  };
  const refit = f.request('dubs.fit', { editId: f.ids[0], mode: 'pieces' });
  await fitting.promise;
  gate.release(); await readyToSave.promise;
  assert.equal((await f.state()).dubs.revision, state.dubs.revision);
  releaseFit.resolve();
  const fitted = await refit; await generating;
  const final = await f.state();
  assert.deepEqual(final.dubs.dubs.find(dub => dub.editId === f.ids[0]), fitted.dubs.dubs.find(dub => dub.editId === f.ids[0]));
  const title = await Title.open({ work: f.work, storage: f.storage });
  const operations = title.toObject().operations;
  assert.equal(operations.some(operation => operation.state === 'running'), false);
  assert.equal(operations.find(operation => operation.requestId === 'background-generation').state, 'complete');
  assert.equal(operations.at(-1).operation, 'dubs.fit');
  assert.equal(operations.at(-1).state, 'complete');
});

test('WebSocket allows unrelated changes and previews during generation and reserves first-generation copies', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bright-dub-concurrent-'));
  t.after(async () => { assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(directory.includes('bright-dub-concurrent-')); await rm(directory, { recursive: true, force: true }); });
  const f = await DubStudioFixture.fromObject({ directory }).start();
  const ids = (await f.state()).edits.edits.map(edit => edit.id);
  await f.reference(ids[2], ['second']); await f.request('dubs.generate', { editId: ids[2] });
  await f.reference(ids[0]);
  const gate = holdGeneration(f, t);
  const server = ApplicationServer.fromObject({ configuration: f.configuration, orchestrator: f.orchestrator, processManager: { async start() {}, async stop() {}, async status() { return {}; } } });
  await server.start(); t.after(() => server.stop());
  const socket = new WebSocket(`ws://127.0.0.1:${server.address.port}/ws`);
  await new Promise(resolve => socket.once('open', resolve)); t.after(() => socket.close());
  const request = async (operation, extra = {}) => {
    const state = await f.state(), id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const handler = raw => { const message = JSON.parse(raw); if (message.id !== id) return; if (['res', 'err'].includes(message.t)) { socket.off('message', handler); if (message.t === 'err') reject(Object.assign(new Error(message.d.msg), { code: message.d.code })); else resolve(message.d.result); } };
      socket.on('message', handler);
      socket.send(JSON.stringify({ v: 1, id, t: 'req', op: operation, d: { work: f.work, revision: state.dubs.revision, editRevision: state.edits.revision, transcriptRevision: state.transcript.revision, ...extra } }));
    });
  };
  const generating = request('dubs.generate', { editId: ids[0] }); await gate.started;
  assert.deepEqual((await f.state()).generation.editIds, ids.slice(0, 2));
  await assert.rejects(request('dubs.change', { change: { type: 'settings', editId: ids[1], settings: { fit: 'phrase', cfg: .5, exag: .5 } } }), error => error.code === 'BUSY');
  await assert.rejects(request('dubs.generate', { editId: ids[2] }), error => error.code === 'BUSY');
  const state = await f.state(), block = state.dubs.dubs[0].takes[0].blocks[0];
  const saved = await request('dubs.change', { change: { type: 'block', editId: ids[2], blockId: block.id, gain: .4 } });
  assert.equal(saved.active, 'dubs.generate');
  await request('dubs.fit', { editId: ids[2], mode: 'phrase' });
  const preview = await request('dubs.preview', { time: 80, mode: 'new' }); assert.match(preview.url, /composed-/);
  gate.release(); await generating;
  assert.equal((await f.state()).dubs.dubs.length, 3);
});
