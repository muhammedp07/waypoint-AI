import { AiError } from '../errors.js';
import { redact } from '../security/redact.js';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

export function createGeminiAdapter({ apiKey, model, timeoutMs = 10000 }) {
  const url = `${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent`;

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

      let res;
      try {
        res = await fetch(url, {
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
        throw new AiError('AI provider is unreachable.', { status: 503, code: 'AI_ERROR' });
      }

      if (!res.ok) {
        console.error(redact(`[gemini] ${res.status} ${(await res.text()).slice(0, 500)}`));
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
