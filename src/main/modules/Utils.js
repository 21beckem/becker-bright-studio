export class Utils {
  static wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
  static contextSegments(segments, targetIds, radius = 2) {
    const selected = new Set();
    segments.forEach((segment, index) => {
      if (targetIds.has(segment.id)) for (let cursor = Math.max(0, index - radius); cursor <= Math.min(segments.length - 1, index + radius); cursor++) selected.add(cursor);
    });
    return segments.filter((segment, index) => selected.has(index));
  }
  static segmentBatches(segments, size, maxCharacters = 24000) {
    const batches = []; let batch = [], characters = 0;
    for (const segment of segments) {
      const length = JSON.stringify(segment).length;
      if (batch.length && (batch.length >= size || characters + length > maxCharacters)) { batches.push(batch); batch = []; characters = 0; }
      batch.push(segment); characters += length;
    }
    if (batch.length) batches.push(batch);
    return batches;
  }
  static geminiOptions(options = {}) {
    const result = { requestsPerMinute: 10, tokensPerMinute: 45000, maxRetries: 4, retryDelayMs: 60000, maxRetryDelayMs: 180000,
      fetch: globalThis.fetch, wait: Utils.wait, now: Date.now, history: [], ...options };
    for (const name of ['requestsPerMinute', 'tokensPerMinute', 'retryDelayMs', 'maxRetryDelayMs']) if (!Number.isFinite(result[name]) || result[name] <= 0) throw new Error(`Invalid Gemini ${name}`);
    if (!Number.isInteger(result.maxRetries) || result.maxRetries < 0) throw new Error('Invalid Gemini maxRetries');
    return result;
  }
  static async requestGemini(url, apiKey, body, options, onEvent = () => {}) {
    if (!apiKey) throw new Error('GEMINI_API_KEY is required for language processing');
    const serialized = JSON.stringify(body), estimatedTokens = Math.ceil(new TextEncoder().encode(serialized).length / 3) + 512;
    if (estimatedTokens > options.tokensPerMinute) throw new Error('Gemini request exceeds configured token budget; reduce editPlanningBatchSegments or editPlanningMaxCharacters');
    for (let attempt = 0; ; attempt++) {
      let now = options.now();
      options.history = options.history.filter(item => now - item.time < 60000);
      while (options.history.length >= options.requestsPerMinute || options.history.reduce((sum, item) => sum + item.tokens, 0) + estimatedTokens > options.tokensPerMinute) {
        const delay = Math.max(1, 60000 - (now - options.history[0].time));
        onEvent({ phase: 'waiting_for_quota', done: Math.ceil(delay / 1000), unit: 'seconds' });
        await options.wait(delay); now = options.now(); options.history = options.history.filter(item => now - item.time < 60000);
      }
      const entry = { time: now, tokens: estimatedTokens }; options.history.push(entry);
      const response = await options.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey }, body: serialized });
      if (response.ok) {
        const result = await response.json();
        const actual = result.usageMetadata?.promptTokenCount ?? result.usage?.total_input_tokens;
        if (Number.isFinite(actual) && actual >= 0) entry.tokens = actual;
        return result;
      }
      const raw = await response.text();
      let errorBody; try { errorBody = JSON.parse(raw); } catch {}
      const code = errorBody?.error?.status;
      if (![429, 500, 502, 503, 504].includes(response.status) || attempt >= options.maxRetries) throw new Error(`Gemini request failed: ${response.status}${code ? ` ${code}` : ''}`);
      const retryHeader = response.headers?.get('retry-after');
      const headerDelay = retryHeader ? (Number.isFinite(Number(retryHeader)) ? Number(retryHeader) * 1000 : Date.parse(retryHeader) - options.now()) : 0;
      const retryInfo = errorBody?.error?.details?.find(detail => typeof detail.retryDelay === 'string')?.retryDelay;
      const providerDelay = retryInfo && /^\d+(\.\d+)?s$/.test(retryInfo) ? parseFloat(retryInfo) * 1000 : 0;
      const delay = Math.max(Math.min(options.retryDelayMs * 2 ** attempt, options.maxRetryDelayMs), headerDelay || 0, providerDelay);
      if (delay > options.maxRetryDelayMs) throw new Error(`Gemini quota retry delay exceeds configured maximum; retry later (HTTP ${response.status})`);
      onEvent({ phase: 'waiting_to_retry', done: Math.ceil(delay / 1000), unit: 'seconds' });
      await options.wait(delay);
    }
  }
}
