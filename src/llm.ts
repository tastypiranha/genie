/** Minimal streaming client for any OpenAI-compatible chat API (Gemini, Groq, OpenRouter). */
export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string }; [extra: string]: unknown }
export interface Message { role: 'system' | 'user' | 'assistant' | 'tool'; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string }

export const llmConfig = () => ({
  baseUrl: (process.env.LLM_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/$/, ''),
  apiKey: process.env.LLM_API_KEY ?? '',
  // Fast model first. If it is unavailable or rate limited, the next one is tried.
  models: process.env.LLM_MODEL ? [process.env.LLM_MODEL] : ['gemini-3.5-flash-lite', 'gemini-3.8-flash'],
});

export class LlmError extends Error {}
const explain = (status: number) =>
  status === 429 ? 'the free rate limit is used up for the moment (wait a minute)'
    : status === 401 || status === 403 ? 'the API key was rejected (check LLM_API_KEY in .env)'
      : status === 404 ? 'that model is not available to your key (set LLM_MODEL in .env)'
        : status === 0 ? 'the model did not answer in time' : `the model service returned error ${status}`;

async function request(messages: Message[], tools: object[]) {
  const { baseUrl, apiKey, models } = llmConfig();
  let status = 0;
  for (const model of models) {
    let effort = baseUrl.includes('googleapis.com'); // low effort answers much sooner
    for (;;) {
      try {
        const res = await fetch(`${baseUrl}/chat/completions`, {
          method: 'POST', signal: AbortSignal.timeout(25_000),
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ model, messages, tools, stream: true, ...(effort ? { reasoning_effort: 'low' } : {}) }),
        });
        if (res.ok) return res;
        status = res.status;
        console.error('LLM error', model, status, (await res.text()).slice(0, 500));
        if (status === 400 && effort) { effort = false; continue; }
      } catch (e) {
        status = 0;
        console.error('LLM error', model, (e as Error).message);
      }
      break;
    }
    if (status === 401 || status === 403) break;
  }
  throw new LlmError(explain(status));
}

export async function complete(messages: Message[], tools: object[], onText: (t: string) => void) {
  const res = await request(messages, tools);
  let content = '', buffer = '';
  const calls: ToolCall[] = [];
  const decoder = new TextDecoder();
  for await (const chunk of res.body as any) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop()!;
    for (const line of lines) {
      const data = line.startsWith('data:') ? line.slice(5).trim() : '';
      if (!data || data === '[DONE]') continue;
      const delta = JSON.parse(data).choices?.[0]?.delta;
      if (delta?.content) { content += delta.content; onText(delta.content); }
      for (const d of delta?.tool_calls ?? []) {
        const { index, function: fn, ...rest } = d;
        const at = index ?? (d.id ? calls.length : calls.length - 1);
        const call = (calls[at] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
        // Extra fields are kept: Gemini requires its thought signature to be sent back.
        Object.assign(call, Object.fromEntries(Object.entries(rest).filter(([, v]) => v != null && v !== '')));
        if (fn?.name) call.function.name = fn.name;
        if (fn?.arguments) call.function.arguments += fn.arguments;
      }
    }
  }
  const toolCalls = calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${Date.now()}_${i}` }));
  return { content, toolCalls };
}
