import Anthropic from '@anthropic-ai/sdk';

// Dollars per million tokens. Cache writes cost 1.25x input.
const PRICES = {
  'claude-opus-5-6': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-sonnet-5-6': { input: 2, output: 10, cacheRead: 0.1 },
};
export const MODELS = Object.keys(PRICES);
// Used if a request is answered by a fallback model that isn't listed: the older Opus rates.
const OTHER = { input: 5, output: 25, cacheRead: 0.5 };
const SEARCH = 0.01;

export function costOf(message) {
  const { usage, model } = message;
  const fellBack = usage.iterations?.some((i) => i.type === 'fallback_message');
  const parts = fellBack ? usage.iterations : [{ ...usage, model }];
  const tokens = parts.reduce((sum, u) => {
    const p = PRICES[u.model] ?? OTHER;
    return sum + (u.input_tokens ?? 0) * p.input + (u.cache_creation_input_tokens ?? 0) * p.input * 1.25
      + (u.cache_read_input_tokens ?? 0) * p.cacheRead + (u.output_tokens ?? 0) * p.output;
  }, 0);
  return tokens / 1e6 + (usage.server_tool_use?.web_search_requests ?? 0) * SEARCH;
}

export function createClaude(options = {}) {
  let client;
  return async function callModel({ model, system, tools, messages, container, signal }) {
    client ??= new Anthropic({ maxRetries: 4, ...options });
    let stream;
    try {
      stream = client.beta.messages.stream({
        model, system, tools, messages,
        max_tokens: 64000,
        output_config: { effort: 'medium' },
        cache_control: { type: 'ephemeral' },
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        ...(container && { container }),
      }, { signal });
      const message = await stream.finalMessage();
      return { content: message.content, stop_reason: message.stop_reason, container: message.container?.id ?? null, cost: costOf(message) };
    } catch (error) {
      const partial = stream?.currentMessage;
      throw Object.assign(new Error(explain(error)), { cost: partial ? costOf(partial) : 0 });
    }
  };
}

function explain(error) {
  if (error instanceof Anthropic.AuthenticationError) return 'Claude did not accept the API key. Check ANTHROPIC_API_KEY on the server.';
  if (error instanceof Anthropic.RateLimitError) return 'Claude is limiting requests right now. Wait a minute, then continue this goal.';
  if (error instanceof Anthropic.APIConnectionError) return 'Could not reach Claude. Check the server’s internet connection, then continue this goal.';
  if (!process.env.ANTHROPIC_API_KEY && !(error instanceof Anthropic.APIError)) return 'No API key is set. Add ANTHROPIC_API_KEY on the server and restart it.';
  return `Claude returned an error: ${error.message}`;
}
