import { AiError } from '../errors.js';
import { redact } from '../security/redact.js';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

const MAX_503_RETRIES = 2;
const RETRY_BASE_MS = 300;
const RETRY_JITTER_MS = 200;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 503 = model overloaded, usually transient. 429 and other 4xx are never retried.
export function retryDelayMs(attempt, random = Math.random) {
  return RETRY_BASE_MS * 2 ** attempt + Math.floor(random() * RETRY_JITTER_MS);
}

/**
 * fetchImpl, sleep and random are injectable for tests. beforeAttempt runs before every HTTP
 * attempt (retries included) and before that attempt's timeout starts, so callers can throttle.
 */
export function createGeminiAdapter({
  apiKey,
  model,
  timeoutMs = 10000,
  fetchImpl = (...args) => fetch(...args),
  sleep = defaultSleep,
  random = Math.random,
  beforeAttempt = async () => {},
  maxRetries = MAX_503_RETRIES,
}) {
  const url = `${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent`;

  // Each attempt keeps its own timeout, exactly as a single request did before.
  async function post(body) {
    await beforeAttempt();
    try {
      return await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      console.error(redact(`[gemini] fetch failed ${err?.name} ${err?.message}`));
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        throw new AiError('AI request timed out.', { status: 504, code: 'AI_TIMEOUT' });
      }
      throw new AiError('AI provider is unreachable.', { status: 503, code: 'AI_UNREACHABLE' });
    }
  }

  return {
    name: model,

    async generate({ system, contents, tools }) {
      const body = {
        systemInstruction: { parts: [{ text: system }] },
        contents,
        tools: [{ functionDeclarations: tools }],
        toolConfig: {
          functionCallingConfig: {
            mode: 'ANY',
            allowedFunctionNames: tools.map((t) => t.name),
          },
        },
        generationConfig: {
          temperature: 0.1,
        },
      };

      let res = await post(body);
      for (let attempt = 0; res.status === 503 && attempt < maxRetries; attempt += 1) {
        console.error(redact(`[gemini] 503 ${(await res.text()).slice(0, 200)}; retry ${attempt + 1}/${maxRetries}`));
        await sleep(retryDelayMs(attempt, random));
        res = await post(body);
      }

      if (!res.ok) {
        console.error(redact(`[gemini] ${res.status} ${(await res.text()).slice(0, 500)}`));
        if (res.status === 503) {
          throw new AiError('AI provider is temporarily unavailable.', {
            status: 503,
            code: 'AI_UNAVAILABLE',
          });
        }
        if (res.status === 429) {
          throw new AiError('AI provider rate limited the request.', {
            status: 429,
            code: 'AI_RATE_LIMITED',
          });
        }
        throw new AiError(`AI provider returned HTTP ${res.status}.`, {
          status: 502,
          code: 'AI_ERROR',
        });
      }

      let data;
      try {
        data = await res.json();
      } catch {
        throw new AiError('AI provider returned invalid JSON.', {
          status: 502,
          code: 'AI_MALFORMED',
        });
      }

      const candidate = data?.candidates?.[0];
      const modelContent = candidate?.content;
      if (!candidate || !modelContent || !Array.isArray(modelContent.parts)) {
        throw new AiError('AI provider returned a malformed response with no candidates.', {
          status: 502,
          code: 'AI_MALFORMED',
        });
      }

      const calls = modelContent.parts
        .filter((p) => p?.functionCall)
        .map((p) => ({
          name: p.functionCall.name,
          args: p.functionCall.args ?? {},
        }));

      return {
        modelContent,
        calls,
        usage: data.usageMetadata,
      };
    },
  };
}
