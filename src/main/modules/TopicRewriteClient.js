import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { Utils } from './Utils.js';

export class TopicRewriteClient {
  constructor(model, apiKey, requestOptions) { Object.assign(this, { model, apiKey, requestOptions }); }
  static fromObject({ model = 'gemini-3.5-flash-lite', apiKey, requestOptions = {} } = {}) {
    if (apiKey === undefined) {
      const envPath = new URL('../../../.env', import.meta.url);
      if (existsSync(envPath)) loadEnvFile(envPath);
    }
    return new TopicRewriteClient(model, apiKey ?? process.env.GEMINI_API_KEY, Utils.geminiOptions(requestOptions));
  }
  async rewrite(prompt, { onEvent } = {}) {
    const body = await Utils.requestGemini(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent`, this.apiKey,
      { contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.4 } }, this.requestOptions, onEvent);
    const text = body.candidates?.[0]?.content?.parts?.map(part => part.text ?? '').join('');
    if (!text) throw new Error('Gemini returned no rewrite content');
    return JSON.parse(text);
  }
}
