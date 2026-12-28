import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { Storage } from '../modules/Storage.js';
import { Transcript } from '../modules/models/Transcript.js';
import { Edits } from '../modules/models/Edits.js';
import { EditPlanningCheckpoint } from '../modules/models/EditPlanningCheckpoint.js';
import { TopicRewriteClient } from '../modules/TopicRewriteClient.js';
import { TopicDecisionClient } from '../modules/TopicDecisionClient.js';
import { TopicScreener } from '../modules/services/TopicScreener.js';
import { TopicRewriter } from '../modules/services/TopicRewriter.js';
import { PhraseReplacer } from '../modules/services/PhraseReplacer.js';
import { EditPlanner } from '../modules/services/EditPlanner.js';
import { Communication } from '../modules/Communication.js';
import { ProtocolMessage } from '../modules/models/ProtocolMessage.js';

const source = () => Transcript.forStudio({ duration: 30, transcript: Transcript.fromObject({ schema_version: 1,
  segments: ['Oh , my God!', 'A harmless line.', 'An implied topic.', 'Another clean line.'].map((text, index) => ({ id: `line-${index}`, start: index * 5, end: index * 5 + 4, text,
    words: text.split(' ').map((word, offset) => ({ word, start: index * 5 + offset * 0.5, end: index * 5 + offset * 0.5 + 0.4 })) })) }) });
const phrases = () => PhraseReplacer.fromObject({ table: { religious: { 'Oh, my God': 'oh my word' } }, categories: ['religious'], contextWords: 0 });
const previous = transcript => Edits.forStudio({ transcript }).changed(transcript, { type: 'setCategories', enabledCategories: ['religious', 'topic'] });
async function checkpointFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'bright-planning-'));
  t.after(async () => { assert.equal(dirname(resolve(directory)), resolve(tmpdir())); assert.ok(directory.includes('bright-planning-')); await rm(directory, { recursive: true, force: true }); });
  const storage = Storage.fromObject({ root: directory }), path = join(directory, 'checkpoint.json');
  return { storage, path, reopen: () => EditPlanningCheckpoint.fromObject({ path, storage }) };
}
const validate = value => { assert.ok(Array.isArray(value.edits)); };

test('phrase punctuation is ignored symmetrically while exact source words and categories survive', () => {
  const replacer = phrases();
  for (const text of ['Oh my God!', 'OH, MY GOD!', 'Oh , my God!', 'Oh,my—God!', '“Oh… my, God!”']) {
    const result = replacer.proposals({ segments: [{ id: 'line', start: 0, end: 3, text, words: [] }] });
    assert.equal(result.length, 1, text); assert.equal(result[0].original, text); assert.deepEqual(result[0].categories, ['religious']);
    assert.equal(replacer.proposals({ segments: [{ id: 'clean', start: 0, end: 3, text: replacer.cleanText(text), words: [] }] }).length, 0);
  }
  const transcript = source(), hit = replacer.studioProposals(transcript)[0];
  assert.deepEqual(hit.wordIds, transcript.segments[0].words.map(word => word.id));
  assert.equal(hit.start, transcript.segments[0].words[0].start); assert.equal(hit.end, transcript.segments[0].words.at(-1).end);
  const apostrophes = PhraseReplacer.fromObject({ table: { religious: { "for god's sake": 'please' } }, categories: ['religious'] });
  assert.equal(apostrophes.proposals({ segments: [{ id: 'line', text: 'For God’s sake!', start: 0, end: 3, words: [] }] }).length, 1);
  for (const text of ['Oh my goddess', 'Oh your God']) assert.equal(replacer.proposals({ segments: [{ id: 'line', text, start: 0, end: 3, words: [] }] }).length, 0);
  assert.equal(apostrophes.proposals({ segments: [{ id: 'line', text: 'for gods sake', start: 0, end: 3, words: [] }] }).length, 0);
  assert.equal(PhraseReplacer.fromObject({ table: { religious: { 'oh my god': 'wow' } }, categories: [] }).studioProposals(transcript).length, 0);
});

test('durable checkpoints retain empty successes, reject invalid responses, and match exact model and input', async t => {
  const f = await checkpointFixture(t); let calls = 0;
  const produce = async () => { calls++; return { edits: [] }; };
  const inputs = { model: 'model-a', prompt: 'original' };
  await f.reopen().run('rewriting', inputs, produce, validate);
  await f.reopen().run('rewriting', inputs, produce, validate); assert.equal(calls, 1);
  for (const changed of [{ ...inputs, model: 'model-b' }, { ...inputs, prompt: 'corrected' }]) await f.reopen().run('rewriting', changed, produce, validate);
  assert.equal(calls, 3);
  await assert.rejects(f.reopen().run('rewriting', { prompt: 'invalid' }, async () => ({}), validate));
  await f.reopen().run('rewriting', { prompt: 'invalid' }, produce, validate); assert.equal(calls, 4);
  await f.reopen().clear(); assert.equal(await f.storage.exists(f.path), false);
});

test('screening uses probability rather than confidence and never accepts missing answers', async () => {
  const transcript = source(), targets = transcript.segments.slice(1, 3);
  const client = { model: 'decision', async decide(request) {
    assert.ok(request.input.includes('Oh , my God!')); assert.equal(Object.keys(request.questions).length, 2);
    return { answers: { segment_0: { type: 'noul', noul: 0.01, confidence: 0.99 }, segment_1: { type: 'noul', noul: 0.3, confidence: 0.7 } } };
  } };
  const screener = TopicScreener.fromObject({ client, topics: 'sexual innuendo', threshold: 0.2 });
  assert.deepEqual(await screener.select(transcript.segments, targets), ['line-2']);
  client.decide = async () => ({ answers: {} });
  await assert.rejects(screener.select(transcript.segments, targets), /missing topic decision/);
  for (const noul of [0, 1]) TopicDecisionClient.validate({ answers: { line: { type: 'noul', noul } } }, { line: {} });
  for (const noul of [null, -0.1, 1.1, '0.5']) assert.throws(() => TopicDecisionClient.validate({ answers: { line: { type: 'noul', noul } } }, { line: {} }));
});

test('compact screening sends dialogue and policy once, maps local numbers to source IDs, and bounds question overhead', async () => {
  const transcript = source(), policy = 'Unique policy: remove sexual innuendo';
  const selectedTargets = [transcript.segments[2], transcript.segments[0]];
  const screener = TopicScreener.fromObject({ topics: policy, client: { model: 'decision', async decide(request) {
    const payload = JSON.stringify(request), input = JSON.parse(request.input);
    assert.deepEqual(input.lines, transcript.segments.map(segment => segment.text));
    assert.equal(payload.split(policy).length - 1, 1);
    for (const segment of transcript.segments) {
      assert.ok(!payload.includes(segment.id));
      for (const word of segment.words) assert.ok(!payload.includes(word.id));
    }
    assert.match(request.questions.segment_0.instructions, /line 2 /);
    assert.match(request.questions.segment_1.instructions, /line 0 /);
    assert.ok(Object.values(request.questions).every(question => question.instructions.length < 100 && question.criteria === undefined));
    return { answers: { segment_0: { type: 'noul', noul: 0.9 }, segment_1: { type: 'noul', noul: 0.01 } } };
  } } });
  assert.deepEqual(await screener.select(transcript.segments, selectedTargets), ['line-2']);
  const manySegments = Array.from({ length: 60 }, (_, index) => ({ id: `long-source-id-${index}`, text: `Line ${index} of ordinary dialogue.`,
    words: [{ id: `very-long-word-identity-${index}`, word: 'unused duplicate text' }] }));
  screener.client.decide = async request => {
    assert.ok(Buffer.byteLength(JSON.stringify({ ...request, model: 'gemini-decision-2' })) < 11000);
    return { answers: Object.fromEntries(Object.keys(request.questions).map(key => [key, { type: 'noul', noul: 0 }])) };
  };
  await screener.select(manySegments, manySegments);
});

test('screening carries saved replacements as fixed dialogue without resending replaced source or word metadata', async () => {
  const transcript = source(), segment = transcript.segments[0]; let captured;
  const screener = TopicScreener.fromObject({ topics: 'sexual content', client: { async decide(request) {
    captured = JSON.parse(request.input);
    return { answers: { segment_0: { type: 'noul', noul: 0 } } };
  } } });
  const existingEdits = [
    { segmentId: segment.id, wordIds: segment.words.slice(2).map(word => word.id), replacement: 'my word' },
    { segmentId: segment.id, wordIds: [segment.words[0].id], replacement: 'Well' },
  ];
  await screener.select(transcript.segments, [segment], { existingEdits });
  assert.deepEqual(captured.lines[0], [{ fixed: 'Well' }, ',', { fixed: 'my word' }]);
  assert.equal(captured.lines[1], transcript.segments[1].text);
  assert.ok(!JSON.stringify(captured).includes('God')); assert.ok(!JSON.stringify(captured).includes('wordIds'));
  const wholeLine = [{ segmentId: segment.id, wordIds: segment.words.map(word => word.id), replacement: 'Saved whole line' }];
  await screener.select(transcript.segments, [segment], { existingEdits: wholeLine });
  assert.deepEqual(captured.lines[0], [{ fixed: 'Saved whole line' }]);
  await assert.rejects(screener.select(transcript.segments, [segment], { existingEdits: [{ ...wholeLine[0], wordIds: ['unknown'] }] }), /Invalid saved wording/);
  await assert.rejects(screener.select(transcript.segments, [segment], { existingEdits: [...wholeLine, ...existingEdits] }), /Overlapping/);
  await assert.rejects(screener.select([], [segment]), /missing from its context/);
});

test('compact screening does not reuse checkpoints created by the previous prompt format', async t => {
  const f = await checkpointFixture(t), transcript = source(), requests = []; let calls = 0;
  const model = 'decision', result = { answers: { segment_0: { type: 'noul', noul: 0.3 } } };
  const screener = TopicScreener.fromObject({ topics: 'sexual content', client: { model, async decide(request) {
    calls++; requests.push(request); return result;
  } } });
  await screener.select(transcript.segments, [transcript.segments[0]]);
  await f.reopen().run('screening', { version: 1, model, request: requests[0] }, async () => result, () => {});
  await screener.select(transcript.segments, [transcript.segments[0]], { checkpoint: f.reopen() });
  await screener.select(transcript.segments, [transcript.segments[0]], { checkpoint: f.reopen() });
  assert.equal(calls, 2);
});

test('screening thresholds reuse probabilities while changed policy, context and saved wording invalidate requests', async t => {
  const f = await checkpointFixture(t), transcript = source(); let calls = 0;
  const client = { model: 'decision', async decide(request) {
    calls++; const input = JSON.parse(request.input); assert.ok(input.lines[0]); assert.equal(input.segments, undefined);
    return { answers: { segment_0: { type: 'noul', noul: 0.3 } } };
  } };
  const targets = [transcript.segments[2]], screener = TopicScreener.fromObject({ client, topics: 'sexual innuendo' });
  const options = () => ({ checkpoint: f.reopen() });
  assert.deepEqual(await screener.select(transcript.segments, targets, options()), ['line-2']);
  screener.threshold = 0.4; assert.deepEqual(await screener.select(transcript.segments, targets, options()), []); assert.equal(calls, 1);
  screener.topics = 'changed topic policy'; await screener.select(transcript.segments, targets, options()); assert.equal(calls, 2);
  transcript.segments[1].text = 'Changed context'; await screener.select(transcript.segments, targets, options()); assert.equal(calls, 3);
  const existingEdits = [{ segmentId: 'line-2', wordIds: [targets[0].words[0].id], replacement: 'Saved wording' }];
  await screener.select(transcript.segments, targets, { ...options(), existingEdits }); assert.equal(calls, 4);
  existingEdits[0].replacement = 'Different wording'; await screener.select(transcript.segments, targets, { ...options(), existingEdits }); assert.equal(calls, 5);
});

test('an interrupted screening pass retries only the unfinished request', async t => {
  const f = await checkpointFixture(t), transcript = source(); let calls = 0, fail = true;
  const screener = TopicScreener.fromObject({ topics: 'sexual content', client: { model: 'decision', async decide() {
    calls++; if (fail && calls === 2) throw new Error('Decision quota exhausted');
    return { answers: { segment_0: { type: 'noul', noul: 0 } } };
  } } });
  const first = [transcript.segments[0]], second = [transcript.segments[1]];
  await screener.select(transcript.segments, first, { checkpoint: f.reopen() });
  await assert.rejects(screener.select(transcript.segments, second, { checkpoint: f.reopen() }), /Decision quota/);
  fail = false;
  await screener.select(transcript.segments, first, { checkpoint: f.reopen() });
  await screener.select(transcript.segments, second, { checkpoint: f.reopen() });
  assert.equal(calls, 3);
});

test('planning resumes screening and rewrite batches after failure without changing saved edits', async t => {
  const f = await checkpointFixture(t), transcript = source(), saved = previous(transcript), before = saved.toObject();
  let screeningCalls = 0, rewriteCalls = 0, fail = true;
  const decision = { model: 'decision', async decide(request) {
    screeningCalls++; return { answers: Object.fromEntries(Object.keys(request.questions).map(key => [key, { type: 'noul', noul: 0 }])) };
  } };
  const rewriter = TopicRewriter.fromObject({ topics: 'sexual content', client: { model: 'rewrite', async rewrite(prompt) {
    rewriteCalls++; if (fail && rewriteCalls === 2) throw new Error('Quota exhausted');
    const ids = JSON.parse(prompt.split('Editable target segment IDs: ')[1].split('. All other')[0]);
    assert.ok(ids.every(id => ['line-0', 'line-2'].includes(id)));
    const id = ids[0], segment = transcript.segments.find(item => item.id === id);
    return { edits: [{ id, scope: 'words', wordIds: segment.words.map(word => word.id), replacement: 'Clean wording', categories: [id === 'line-0' ? 'religious' : 'topic'] }] };
  } } });
  const screener = TopicScreener.fromObject({ client: decision, topics: 'sexual content' });
  const originalSelect = screener.select.bind(screener);
  screener.select = async (...args) => { await originalSelect(...args); return args[1].filter(segment => segment.id === 'line-2').map(segment => segment.id); };
  const planner = EditPlanner.fromObject({ phraseReplacer: phrases(), topicRewriter: rewriter, topicScreener: screener });
  const options = { batchSegments: 1, contextSegments: 1 };
  await assert.rejects(planner.planStudio(transcript, saved, { ...options, checkpoint: f.reopen() }), /Quota exhausted/);
  assert.deepEqual(saved.toObject(), before); assert.equal(screeningCalls, 4);
  fail = false; const events = [];
  const result = await planner.planStudio(transcript, saved, { ...options, checkpoint: f.reopen(), onEvent: event => events.push(event) });
  assert.equal(screeningCalls, 4); assert.equal(rewriteCalls, 3); assert.equal(result.edits.length, 2);
  assert.ok(events.some(event => event.phase === 'resuming_screening')); assert.ok(events.some(event => event.phase === 'resuming_rewriting'));
  assert.deepEqual(saved.toObject(), before);
});

test('low topic scores never suppress profanity and context-only proposals become warnings', async () => {
  const transcript = source(); let calls = 0;
  const planner = EditPlanner.fromObject({ phraseReplacer: phrases(), topicScreener: { async select() { return []; } },
    topicRewriter: TopicRewriter.fromObject({ client: { async rewrite(prompt) {
      calls++; assert.ok(prompt.includes('A harmless line.'));
      return { edits: ['line-0', 'line-1'].map(id => ({ id, scope: 'segment', replacement: 'Clean', categories: [id === 'line-0' ? 'religious' : 'topic'] })) };
    } } }) });
  const result = await planner.planStudio(transcript, previous(transcript));
  assert.equal(calls, 1); assert.deepEqual(result.edits.map(edit => edit.segmentId), ['line-0']);
  assert.ok(result.studio.planningWarnings.some(warning => warning.code === 'INVALID_PROPOSAL'));
  const disabled = previous(transcript).changed(transcript, { type: 'setCategories', enabledCategories: ['religious'] });
  planner.topicScreener.select = async () => { throw new Error('Disabled topic must not be screened'); };
  await planner.planStudio(transcript, disabled);
});

test('clean scripts need no rewrites and table-only planning never invokes either provider', async () => {
  const transcript = source(); let screens = 0;
  const planner = EditPlanner.fromObject({ phraseReplacer: phrases(), topicScreener: { async select() { screens++; return []; } },
    topicRewriter: TopicRewriter.fromObject({ client: { async rewrite() { throw new Error('Must not rewrite'); } } }) });
  const topicOnly = previous(transcript).changed(transcript, { type: 'setCategories', enabledCategories: ['topic'] });
  planner.phraseReplacer = PhraseReplacer.fromObject({ table: {}, categories: [], contextWords: 0 });
  assert.equal((await planner.planStudio(transcript, topicOnly)).edits.length, 0); assert.equal(screens, 1);
  planner.phraseReplacer = phrases();
  const fallback = await planner.planStudio(transcript, previous(transcript), { useAi: false });
  assert.equal(screens, 1); assert.equal(fallback.edits.length, 1); assert.ok(fallback.edits[0].warnings.includes('PHRASE_SUGGESTION_ONLY'));
});

function requestOptions(fetch, overrides = {}) {
  let now = 0; const waits = [];
  return { waits, options: { fetch, now: () => now, wait: async delay => { waits.push(delay); now += delay; }, retryDelayMs: 1000, maxRetryDelayMs: 180000, ...overrides } };
}
const rewriteResponse = () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"edits":[]}' }] } }], usageMetadata: { promptTokenCount: 100 } }));

test('quota waits and retry progress serialize through the shared WebSocket protocol for both models', async () => {
  const communication = Communication.fromObject();
  for (const kind of ['rewrite', 'decision']) {
    const events = []; let calls = 0;
    const f = requestOptions(async () => {
      if (++calls === 1) return new Response('{}', { status: 429 });
      return kind === 'rewrite' ? rewriteResponse() : new Response(JSON.stringify({ answers: { line: { type: 'noul', noul: 0.1 } } }));
    }, { requestsPerMinute: 1 });
    const client = kind === 'rewrite' ? TopicRewriteClient.fromObject({ apiKey: 'test', requestOptions: f.options })
      : TopicDecisionClient.fromObject({ apiKey: 'test', requestOptions: f.options });
    const onEvent = event => {
      const serialized = communication.serialize(ProtocolMessage.fromObject({ id: 'plan', t: 'evt', op: 'edits.plan', d: event }));
      events.push(communication.parse(serialized).data.toObject());
    };
    const run = () => kind === 'rewrite' ? client.rewrite('test', { onEvent }) : client.decide({ input: 'test', questions: { line: { type: 'noul', instructions: 'Topic?' } } }, { onEvent });
    await run(); await run();
    assert.ok(events.some(event => event.phase === 'waiting_to_retry'));
    assert.ok(events.some(event => event.phase === 'waiting_for_quota'));
    assert.ok(events.every(event => event.done > 0 && event.unit === 'seconds' && !Object.hasOwn(event, 'total')));
    assert.equal(calls, 3);
  }
});

test('rewrite retries quota errors with provider delay and keeps credentials out of URL and errors', async () => {
  let calls = 0; const events = [];
  const f = requestOptions(async (url, request) => {
    assert.ok(!url.includes('test-secret')); assert.equal(request.headers['x-goog-api-key'], 'test-secret');
    return ++calls === 1 ? new Response(JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', details: [{ retryDelay: '65s' }] } }), { status: 429, headers: { 'retry-after': '60' } }) : rewriteResponse();
  });
  const client = TopicRewriteClient.fromObject({ apiKey: 'test-secret', requestOptions: f.options });
  assert.deepEqual(await client.rewrite('test', { onEvent: event => events.push(event) }), { edits: [] });
  assert.deepEqual(f.waits, [65000]); assert.ok(events.some(event => event.phase === 'waiting_to_retry'));
  const denied = TopicRewriteClient.fromObject({ apiKey: 'test-secret', requestOptions: requestOptions(async () => new Response('test-secret', { status: 403 })).options });
  await assert.rejects(denied.rewrite('test'), error => error.message.includes('403') && !error.message.includes('test-secret'));
});

test('request and token pacing wait locally; retry exhaustion and oversized requests remain failures', async () => {
  let calls = 0; const f = requestOptions(async () => { calls++; return rewriteResponse(); }, { requestsPerMinute: 1 });
  const client = TopicRewriteClient.fromObject({ apiKey: 'test', requestOptions: f.options });
  await client.rewrite('one'); await client.rewrite('two'); assert.equal(calls, 2); assert.deepEqual(f.waits, [60000]);
  const tokenBudget = requestOptions(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"edits":[]}' }] } }], usageMetadata: { promptTokenCount: 1000 } })), { requestsPerMinute: 100, tokensPerMinute: 1500 });
  const limited = TopicRewriteClient.fromObject({ apiKey: 'test', requestOptions: tokenBudget.options });
  await limited.rewrite('one'); await limited.rewrite('two'); assert.deepEqual(tokenBudget.waits, [60000]);
  let failures = 0;
  const exhausted = requestOptions(async () => { failures++; return new Response('{}', { status: 429 }); }, { maxRetries: 1 });
  await assert.rejects(TopicRewriteClient.fromObject({ apiKey: 'test', requestOptions: exhausted.options }).rewrite('test'), /429/); assert.equal(failures, 2);
  const oversized = TopicRewriteClient.fromObject({ apiKey: 'test', requestOptions: { ...f.options, tokensPerMinute: 1 } });
  await assert.rejects(oversized.rewrite('test'), /token budget/); assert.equal(calls, 2);
  const decisionOptions = requestOptions(async (url, request) => {
    assert.ok(url.endsWith('/decisions')); const payload = JSON.parse(request.body); assert.equal(payload.model, 'gemini-decision-2');
    return new Response(JSON.stringify({ answers: { line: { type: 'noul', noul: 1 } } }));
  });
  const decision = TopicDecisionClient.fromObject({ apiKey: 'test', requestOptions: decisionOptions.options });
  assert.equal((await decision.decide({ input: 'test', questions: { line: { type: 'noul', instructions: 'Topic?' } } })).answers.line.noul, 1);
});
