import { config } from '../src/config.js';
import { buildToolRegistry } from '../src/ai/tools.js';

if (!config.GEMINI_API_KEY || !config.GEMINI_MODEL) {
  console.error('ERR: GEMINI_API_KEY and GEMINI_MODEL must be set in .env');
  process.exit(1);
}

const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.GEMINI_MODEL)}:generateContent`;
const contents = [{ role: 'user', parts: [{ text: 'Take me to Avalon Mall' }] }];
const systemInstruction = {
  parts: [{ text: 'You are a helpful driving trip planner. Use tools when provided.' }],
};
const generationConfig = { temperature: 0.1 };

const simpleGeocodeTool = {
  name: 'geocode_place',
  description: 'Search for a place by text query.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Place query.' },
    },
    required: ['query'],
  },
};

const registry = buildToolRegistry({ maps: {} });
const realDeclarations = Array.from(registry.values()).map((t) => t.declaration);

async function probe(label, body) {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': config.GEMINI_API_KEY,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.AI_TIMEOUT_MS),
    });
    if (res.ok) {
      console.log(`OK  ${label} (HTTP ${res.status})`);
      return;
    }
    const text = (await res.text()).slice(0, 300).replace(/\s+/g, ' ');
    console.log(`ERR ${label} (HTTP ${res.status}): ${text}`);
  } catch (err) {
    console.log(`ERR ${label} (fetch): ${err?.name} ${err?.message}`);
  }
}

console.log(`Model: ${config.GEMINI_MODEL} (API key present: ${Boolean(config.GEMINI_API_KEY)})`);

await probe('A plain text', { contents });

await probe('B + systemInstruction', { contents, systemInstruction });

await probe('C + generationConfig {temperature:0.1}', {
  contents,
  systemInstruction,
  generationConfig,
});

await probe('D simple geocode_place (mode ANY)', {
  contents,
  systemInstruction,
  generationConfig,
  tools: [{ functionDeclarations: [simpleGeocodeTool] }],
  toolConfig: { functionCallingConfig: { mode: 'ANY' } },
});

for (const decl of realDeclarations) {
  await probe(`E tool ${decl.name}`, {
    contents,
    systemInstruction,
    generationConfig,
    tools: [{ functionDeclarations: [decl] }],
    toolConfig: {
      functionCallingConfig: {
        mode: 'ANY',
        allowedFunctionNames: [decl.name],
      },
    },
  });
}

await probe('F all real tools together', {
  contents,
  systemInstruction,
  generationConfig,
  tools: [{ functionDeclarations: realDeclarations }],
  toolConfig: {
    functionCallingConfig: {
      mode: 'ANY',
      allowedFunctionNames: realDeclarations.map((t) => t.name),
    },
  },
});
