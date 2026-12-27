'use strict';
// Streaming adapter for OpenAI-compatible /chat/completions endpoints.
const IDLE_TIMEOUT_MS = 120000;

async function streamChat({ base, headers, secret, model, messages, effort, onText }) {
  const controller = new AbortController();
  let timer;
  const touch = () => { clearTimeout(timer); timer = setTimeout(() => controller.abort(), IDLE_TIMEOUT_MS); };
  const scrub = (text) => (secret ? String(text).split(secret).join('••••') : String(text));
  const post = (body) => fetch(`${base}/chat/completions`, {
    method: 'POST', headers, redirect: 'error', signal: controller.signal, body: JSON.stringify(body),
  });
  let text = '';
  let usage = null;
  try {
    touch();
    const body = { model, messages, stream: true };
    // Optional thinking/effort pill: only sent when chosen (not for "auto").
    if (effort) body.reasoning_effort = effort;
    let response = await post({ ...body, stream_options: { include_usage: true } });
    if (response.status === 400) {
      // Some compatible servers reject stream_options or reasoning_effort;
      // retry once without the rejected extra.
      const detail = await response.text();
      const dropEffort = Boolean(effort) && /reasoning/i.test(detail);
      if (!detail.includes('stream_options') && !dropEffort) throw new Error(`400: ${scrub(detail).slice(0, 300)}`);
      const retry = { model, messages, stream: true };
      if (effort && !dropEffort) retry.reasoning_effort = effort;
      response = await post(retry);
    }
    if (!response.ok) throw new Error(`${response.status}: ${scrub(await response.text()).slice(0, 300)}`);

    const decoder = new TextDecoder();
    let buffer = '';
    const handle = (line) => {
      if (!line.startsWith('data:')) return;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') return;
      const event = JSON.parse(data);
      if (event.error) throw new Error(scrub(event.error.message || JSON.stringify(event.error)).slice(0, 300));
      if (event.usage) usage = event.usage;
      const delta = event.choices?.[0]?.delta?.content;
      if (delta) { text += delta; onText(delta); }
    };
    for await (const chunk of response.body) {
      touch();
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) handle(line.trim());
    }
    handle((buffer + decoder.decode()).trim());
    return { text, usage };
  } catch (error) {
    const failure = new Error(error.name === 'AbortError' ? 'The request timed out' : scrub(error.message));
    failure.partial = text;
    failure.usage = usage;
    throw failure;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { streamChat };
