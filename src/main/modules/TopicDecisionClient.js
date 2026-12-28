import { Utils } from './Utils.js';

export class TopicDecisionClient {
  constructor(model, apiKey, requestOptions) { Object.assign(this, { model, apiKey, requestOptions }); }
  static fromObject({ model = 'gemini-decision-2', apiKey, requestOptions = {} } = {}) {
    return new TopicDecisionClient(model, apiKey, Utils.geminiOptions({ requestsPerMinute: 180, ...requestOptions }));
  }
  async decide(request, { onEvent } = {}) {
    const result = await Utils.requestGemini('https://generativelanguage.googleapis.com/v1beta/decisions', this.apiKey,
      { ...request, model: this.model }, this.requestOptions, onEvent);
    TopicDecisionClient.validate(result, request.questions); return result;
  }
  static validate(result, questions) {
    for (const key of Object.keys(questions)) {
      const answer = result?.answers?.[key];
      if (answer?.type !== 'noul' || !Number.isFinite(answer.noul) || answer.noul < 0 || answer.noul > 1) throw new Error(`Invalid or missing topic decision: ${key}`);
    }
  }
}
