// The in-Worker reviewer's model call: Anthropic Messages API (or a compatible endpoint) with a forced
// tool call, so the answer is always the review's JSON shape.
import { RESULT_SCHEMA } from '../../core/prompt.js';

export async function reviewWithModel({ apiKey, baseUrl = 'https://api.anthropic.com', model, prompt, maxTokens = 8000, schema = RESULT_SCHEMA }) {
  const r = await fetch(baseUrl.replace(/\/$/, '') + '/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({
      model, max_tokens: maxTokens,
      tools: [{ name: 'submit_review', description: 'Submit the code review.', input_schema: schema }],
      tool_choice: { type: 'tool', name: 'submit_review' },
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`model API ${r.status}: ${text.slice(0, 300)}`);
  const j = JSON.parse(text);
  const call = (j.content || []).find(c => c.type === 'tool_use' && c.name === 'submit_review');
  if (!call) throw new Error('model did not submit a review');
  return call.input;
}
