import { randomUUID } from 'node:crypto';
import { Edits } from '../models/Edits.js';
import { Transcript } from '../models/Transcript.js';
import { Utils } from '../Utils.js';

export class EditPlanner {
  constructor(phraseReplacer, topicRewriter, topicScreener) { Object.assign(this, { phraseReplacer, topicRewriter, topicScreener }); }
  static fromObject({ phraseReplacer, topicRewriter, topicScreener }) { return new EditPlanner(phraseReplacer, topicRewriter, topicScreener); }
  replacementWarnings(edit) {
    const warnings = [];
    if (edit.replacement.trim() === edit.original.trim()) warnings.push('REPLACEMENT_UNCHANGED');
    if (this.phraseReplacer.proposals({ segments: [{ id: edit.segmentId, start: edit.start, end: edit.end, text: edit.replacement, words: [] }] }).length) warnings.push('REPLACEMENT_STILL_MATCHES_FILTER');
    return warnings;
  }
  async planStudio(transcript, previous, { useAi = true, batchSegments = 60, maxCharacters = 24000, contextSegments = 2, checkpoint, onEvent = () => {} } = {}) {
    if (!Number.isInteger(batchSegments) || batchSegments < 1) throw new Error('Invalid automatic-editing batch size');
    if (!Number.isInteger(maxCharacters) || maxCharacters < 1 || !Number.isInteger(contextSegments) || contextSegments < 0) throw new Error('Invalid automatic-editing context limits');
    const next = Edits.fromObject(previous.toObject()), categories = next.studio.enabledCategories.filter(category => category !== 'manual');
    const occupied = new Set(next.edits.flatMap(edit => edit.wordIds)), warnings = [];
    const detections = this.phraseReplacer.studioProposals(transcript);
    const warn = (code, reason, segmentId, wordIds = [], extra = {}) => warnings.push({ id: randomUUID(), code, reason, segmentId: segmentId ?? null, wordIds, ...extra });
    const available = transcript.segments.filter(segment => segment.words.length && segment.words.some(word => !occupied.has(word.id)));
    const targetIds = new Set(detections.filter(detection => !detection.wordIds.every(id => occupied.has(id))).map(detection => detection.segmentId));
    if (useAi && categories.includes('topic')) {
      if (this.topicScreener) {
        const screeningBatches = Utils.segmentBatches(available, Math.min(batchSegments, 1000), maxCharacters);
        for (const [index, targets] of screeningBatches.entries()) {
          onEvent({ phase: 'screening', done: index, total: screeningBatches.length, unit: 'batches' });
          const context = Utils.contextSegments(transcript.segments, new Set(targets.map(segment => segment.id)), contextSegments);
          const ids = new Set(context.map(segment => segment.id));
          const selected = await this.topicScreener.select(context, targets, { checkpoint, onEvent,
            existingEdits: next.edits.filter(edit => ids.has(edit.segmentId)).map(edit => ({ segmentId: edit.segmentId, wordIds: edit.wordIds, replacement: edit.replacement })) });
          selected.forEach(id => targetIds.add(id));
        }
      } else available.forEach(segment => targetIds.add(segment.id));
    }
    const targets = available.filter(segment => targetIds.has(segment.id));
    const rewriteBatches = [];
    let pending = [];
    for (const target of targets) {
      const proposed = [...pending, target], context = Utils.contextSegments(transcript.segments, new Set(proposed.map(segment => segment.id)), contextSegments);
      if (pending.length && (context.length > batchSegments || JSON.stringify(context).length > maxCharacters)) { rewriteBatches.push(pending); pending = []; }
      pending.push(target);
    }
    if (pending.length) rewriteBatches.push(pending);
    for (const [index, batchTargets] of rewriteBatches.entries()) {
      const editableIds = new Set(batchTargets.map(segment => segment.id));
      const segments = Utils.contextSegments(transcript.segments, editableIds, contextSegments);
      const batchIds = new Set(segments.map(segment => segment.id));
      const marked = detections.filter(detection => editableIds.has(detection.segmentId) && !detection.wordIds.every(id => occupied.has(id)));
      const eligible = batchTargets;
      onEvent({ phase: 'rewriting', done: index, total: rewriteBatches.length, unit: 'batches' });
      const proposals = useAi && categories.length && eligible.length && (categories.includes('topic') || marked.length)
        ? await this.topicRewriter.studioProposals({ segments }, marked, { categories, targetIds: [...editableIds], checkpoint, onEvent,
          occupiedWordIds: segments.flatMap(segment => segment.words.filter(word => occupied.has(word.id)).map(word => word.id)), existingEdits: next.edits.filter(edit => batchIds.has(edit.segmentId)) })
        : useAi ? [] : marked.map(detection => ({ ...detection, id: detection.segmentId, reason: 'Phrase-table suggestion; check the wording.' }));
      const candidates = [];
      for (const proposal of proposals) {
        const segmentId = proposal.id;
        try {
          if (!eligible.some(segment => segment.id === segmentId)) throw new Error('The proposal does not identify an available source segment');
          const { words } = Edits.coverage(transcript, segmentId, proposal.scope, proposal.wordIds);
          const overlapping = detections.filter(detection => detection.segmentId === segmentId && detection.wordIds.some(id => words.some(word => word.id === id)));
          const inferred = [...new Set(overlapping.flatMap(detection => detection.categories))];
          const assigned = proposal.categories?.length ? proposal.categories : inferred.length ? inferred : categories.includes('topic') ? ['topic'] : [];
          Edits.validateCategories(assigned);
          if (!assigned.length || assigned.some(category => !categories.includes(category)) || (!categories.includes('topic') && !overlapping.length)) throw new Error('The proposal does not match an enabled detection category');
          if (typeof proposal.replacement !== 'string' || !proposal.replacement.trim()) throw new Error('The proposal has no replacement dialogue');
          candidates.push({ segmentId, scope: proposal.scope, wordIds: words.map(word => word.id), replacement: proposal.replacement.trim(), categories: assigned, reason: String(proposal.reason ?? ''), fallback: !useAi });
        } catch (error) { warn('INVALID_PROPOSAL', error.message, batchIds.has(segmentId) ? segmentId : null); }
      }
      candidates.sort((a, b) => a.wordIds.length - b.wordIds.length);
      for (const candidate of candidates) {
        if (candidate.wordIds.some(id => occupied.has(id))) { warn('CONFLICTING_PROPOSAL', 'Automatic wording overlapped an existing edit and was skipped.', candidate.segmentId, candidate.wordIds); continue; }
        try {
          const result = next.changed(transcript, { type: 'add', ...candidate });
          const edit = result.edits.find(edit => !next.edits.some(saved => saved.id === edit.id));
          edit.kind = candidate.fallback ? 'phrase' : 'contextual'; edit.reason = candidate.reason;
          edit.warnings = [...this.replacementWarnings(edit), ...(candidate.fallback ? ['PHRASE_SUGGESTION_ONLY'] : [])];
          next.edits = result.edits;
          candidate.wordIds.forEach(id => occupied.add(id));
        } catch (error) { warn('INVALID_PROPOSAL', error.message, candidate.segmentId, candidate.wordIds); }
      }
    }
    for (const detection of detections) if (!detection.wordIds.every(id => occupied.has(id))) warn('UNRESOLVED_DETECTION', 'A detected phrase still needs replacement wording.', detection.segmentId, detection.wordIds, { original: detection.original, categories: detection.categories, start: detection.start, end: detection.end });
    next.studio.planningWarnings = warnings; next.studio.revision = previous.studio.revision + 1;
    next.edits.sort((a, b) => a.start - b.start); next.validateStudio(transcript); return next;
  }
  async plan(transcript, previous = Edits.fromObject(), includeTopics = true, { useAi = includeTopics } = {}) {
    const phrase = this.phraseReplacer.proposals(transcript);
    const contextual = useAi && (includeTopics || phrase.length) ? await this.topicRewriter.proposals(transcript, phrase, { includeTopics }) : [];
    const proposals = [...contextual];
    phrase.forEach((edit, index) => {
      if (!contextual.some(candidate => candidate.segmentId === edit.segmentId && (candidate.scope === 'line' || candidate.suggestionIndex === index))) proposals.push({ ...edit, unresolved: true, warnings: [useAi ? 'AI_DID_NOT_RESOLVE_PHRASE' : 'TABLE_SUGGESTION_REQUIRES_REVIEW'] });
    });
    const byId = new Map(transcript.segments.map(segment => [segment.id, segment]));
    for (const edit of proposals) {
      edit.sourceFingerprint = Transcript.segmentFingerprint(byId.get(edit.segmentId));
      const remaining = this.phraseReplacer.proposals({ segments: [{ id: edit.segmentId, start: edit.start, end: edit.end, text: edit.replacement, words: [] }] });
      edit.warnings ??= [];
      if (remaining.length) { edit.unresolved = true; edit.warnings.push('REPLACEMENT_STILL_MATCHES_FILTER'); }
    }
    proposals.sort((a, b) => a.start - b.start);
    for (let i = 1; i < proposals.length; i++) if (proposals[i].start < proposals[i - 1].end) throw new Error('Overlapping edits require manual resolution');
    const reconciled = previous.reconcile(transcript);
    const retained = reconciled.edits.filter(edit => edit.status !== 'proposed' || edit.stale);
    const existing = new Map(reconciled.edits.filter(edit => !edit.stale).map(edit => [`${edit.segmentId}|${edit.start}|${edit.end}|${edit.kind}|${edit.replacement}`, edit]));
    const fresh = proposals.map(edit => ({ ...edit, id: existing.get(`${edit.segmentId}|${edit.start}|${edit.end}|${edit.kind}|${edit.replacement}`)?.id ?? randomUUID() }))
      .filter(edit => !retained.some(saved => saved.segmentId === edit.segmentId));
    return Edits.fromObject({ edits: [...retained, ...fresh].sort((a, b) => a.start - b.start) });
  }
}
