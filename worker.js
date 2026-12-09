// Dil Ki Baat proxy (Cloudflare Worker). Keys live only in Worker secrets:
// GEMINI_KEY, GROQ_KEY (optional: MISTRAL_KEY, OPENROUTER_KEY). Password: APP_PASSWORD secret (default DIL2026).
const ALLOWED = ['https://anilsaiart.github.io'];

const GEMINI_MODELS = ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-4-neon', 'gemini-2.5-flash'];
const GROQ_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'];
const TTS_MODELS = ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts', 'gemini-2.5-flash-preview-tts'];

function cors(origin) {
  const o = ALLOWED.includes(origin) ? origin : ALLOWED[0];
  return { 'Access-Control-Allow-Origin': o, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Vary': 'Origin' };
}
function json(obj, status, origin) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...cors(origin) } });
}
async function post(url, headers, body, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: ctrl.signal });
    const txt = await r.text();
    let j; try { j = JSON.parse(txt); } catch (e) { j = { raw: txt }; }
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + String(j?.error?.message || j?.message || txt).slice(0, 120));
    return j;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('timeout');
    throw e;
  } finally { clearTimeout(t); }
}

async function groqChat(env, system, history) {
  const messages = [{ role: 'system', content: system }].concat(history.map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: String(m.text || '') })));
  const errs = [];
  for (const model of GROQ_MODELS) {
    try {
      const body = { model, messages, temperature: 0.8, max_tokens: 800 };
      if (/gpt-oss/.test(model)) body.reasoning_effort = 'low';
      const j = await post('https://api.groq.com/openai/v1/chat/completions', { Authorization: 'Bearer ' + env.GROQ_KEY }, body, 12000);
      const out = j?.choices?.[0]?.message?.content?.trim();
      if (out) return out;
      throw new Error('empty');
    } catch (e) { errs.push(model + ' ' + e.message); if (/401|invalid_api_key/i.test(e.message)) break; }
  }
  throw new Error('Groq: ' + errs.join(' | '));
}

async function geminiChat(env, system, history) {
  const contents = history.map(m => ({ role: m.role === 'user' ? 'user' : 'model', parts: [{ text: String(m.text || '') }] }));
  const errs = [];
  for (const model of GEMINI_MODELS) {
    try {
      const gc = { temperature: 0.8, maxOutputTokens: 1200, thinkingConfig: /2\.5/.test(model) ? { thinkingBudget: 0 } : { thinkingLevel: 'low' } };
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      let j;
      try { j = await post(url, { 'x-goog-api-key': env.GEMINI_KEY }, { systemInstruction: { parts: [{ text: system }] }, contents, generationConfig: gc }, 15000); }
      catch (e1) {
        if (!/thinking/i.test(e1.message)) throw e1;
        delete gc.thinkingConfig;
        j = await post(url, { 'x-goog-api-key': env.GEMINI_KEY }, { systemInstruction: { parts: [{ text: system }] }, contents, generationConfig: gc }, 15000);
      }
      const out = j?.candidates?.[0]?.content?.parts?.filter(p => !p.thought).map(p => p.text || '').join('').trim();
      if (out) return out;
      throw new Error('empty');
    } catch (e) { errs.push(model + ' ' + e.message); if (/API key|401|403/.test(e.message)) break; }
  }
  throw new Error('Gemini: ' + errs.join(' | '));
}

async function openaiStyle(url, key, model, system, history, label) {
  const messages = [{ role: 'system', content: system }].concat(history.map(m => ({ role: m.role === 'user' ? 'user' : 'assistant', content: String(m.text || '') })));
  const j = await post(url, { Authorization: 'Bearer ' + key }, { model, messages, temperature: 0.8, max_tokens: 500 }, 15000);
  const out = j?.choices?.[0]?.message?.content?.trim();
  if (!out) throw new Error(label + ': empty');
  return out;
}

async function chat(env, body) {
  const system = String(body.system || '').slice(0, 16000);
  const history = (Array.isArray(body.messages) ? body.messages : []).slice(-12);
  const steps = [];
  if (env.GROQ_KEY) steps.push(['Groq', () => groqChat(env, system, history)]);
  if (env.GEMINI_KEY) steps.push(['Gemini', () => geminiChat(env, system, history)]);
  if (env.MISTRAL_KEY) steps.push(['Mistral', () => openaiStyle('https://api.mistral.ai/v1/chat/completions', env.MISTRAL_KEY, 'mistral-small-latest', system, history, 'Mistral')]);
  if (env.OPENROUTER_KEY) steps.push(['OpenRouter', () => openaiStyle('https://openrouter.ai/api/v1/chat/completions', env.OPENROUTER_KEY, 'openrouter/free', system, history, 'OpenRouter')]);
  const errs = [];
  for (const [name, fn] of steps) {
    try { return { text: await fn(), source: name }; } catch (e) { errs.push(e.message); }
  }
  throw new Error(errs.join(' • ') || 'server par koi key nahi');
}

async function tts(env, body) {
  if (!env.GEMINI_KEY) throw new Error('no gemini key');
  const text = String(body.text || '').slice(0, 600);
  const voiceName = /^[A-Za-z]+$/.test(body.voice || '') ? body.voice : 'Kore';
  const req = { contents: [{ parts: [{ text }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } } } };
  const errs = [];
  for (const model of TTS_MODELS) {
    try {
      const j = await post(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { 'x-goog-api-key': env.GEMINI_KEY }, req, 12000);
      const part = j?.candidates?.[0]?.content?.parts?.find(p => p.inlineData);
      if (part) return { data: part.inlineData.data, mimeType: part.inlineData.mimeType || '' };
      throw new Error('no audio');
    } catch (e) { errs.push(model + ' ' + e.message); if (/API key|401|403/.test(e.message)) break; }
  }
  throw new Error(errs.join(' | '));
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(origin) });
    const url = new URL(request.url);
    if (request.method === 'GET') return json({ ok: true, app: 'dil-ki-baat' }, 200, origin);
    if (!ALLOWED.includes(origin)) return json({ error: 'origin not allowed' }, 403, origin);
    let body; try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400, origin); }
    if (String(body.password || '') !== String(env.APP_PASSWORD || 'DIL2026')) return json({ error: 'wrong password' }, 401, origin);
    try {
      if (url.pathname === '/chat') return json(await chat(env, body), 200, origin);
      if (url.pathname === '/tts') return json(await tts(env, body), 200, origin);
      if (url.pathname === '/check') return json({ ok: true, gemini: !!env.GEMINI_KEY, groq: !!env.GROQ_KEY, mistral: !!env.MISTRAL_KEY, openrouter: !!env.OPENROUTER_KEY }, 200, origin);
      return json({ error: 'not found' }, 404, origin);
    } catch (e) {
      return json({ error: e.message }, 502, origin);
    }
  }
};
