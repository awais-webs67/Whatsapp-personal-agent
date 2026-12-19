// Failover router. Providers form an ordered chain; a request walks the chain until one
// answers. A provider that hits its rate limit, runs out of quota or has a bad key is
// benched (with a reason and a timer) and the next one takes over automatically.
import { all, get, run, now, parse, update } from '../db.js';
import { decrypt, mask, emit, log, dayKey, getSettings } from '../core.js';
import { chat, fetchBalance, listModels, chooseModel, LLMError } from './client.js';

const MIN = 60_000;

/** Decrypted provider row, ready for the client. */
export function hydrate(row) {
  return { ...row, baseUrl: row.base_url, apiKey: decrypt(row.api_key), state: parse(row.state) };
}

export function usageToday(id) {
  return get('SELECT requests, errors, tokens_in, tokens_out FROM usage WHERE provider_id = ? AND day = ?', id, dayKey())
    || { requests: 0, errors: 0, tokens_in: 0, tokens_out: 0 };
}

/** Why a provider can't serve right now, or null if it can. */
export function blockedReason(row, state = parse(row.state), t = now()) {
  if (!row.enabled) return 'disabled';
  if (state.status === 'invalid_key') return 'invalid_key';
  if (state.status === 'model_missing') return 'model_missing';
  if (state.status === 'client_blocked') return 'client_blocked';
  if (state.cooldownUntil && state.cooldownUntil > t) return state.status || 'cooldown';
  if (row.daily_limit && usageToday(row.id).requests >= row.daily_limit) return 'daily_limit';
  return null;
}

/** Shape sent to the dashboard: no secrets, live status included. */
export function publicProvider(row) {
  const state = parse(row.state);
  const blocked = blockedReason(row, state);
  return {
    id: row.id, preset: row.preset, name: row.name, kind: row.kind, baseUrl: row.base_url, model: row.model,
    enabled: !!row.enabled, priority: row.priority, dailyLimit: row.daily_limit, keyHint: mask(row.api_key), useFor: row.use_for || 'all',
    status: blocked || 'ready',
    cooldownUntil: state.cooldownUntil && state.cooldownUntil > now() ? state.cooldownUntil : null,
    lastError: state.lastError || null, lastOkAt: state.lastOkAt || null, lastLatencyMs: state.lastLatencyMs || null,
    limits: state.limits || null, balance: state.balance || null,
    usage: usageToday(row.id),
  };
}

export const listProviders = () => all('SELECT * FROM providers ORDER BY priority, id');
const broadcast = () => emit('providers', listProviders().map(publicProvider));

function setState(id, patch) {
  const row = get('SELECT state FROM providers WHERE id = ?', id);
  if (!row) return;
  update('providers', id, { state: JSON.stringify({ ...parse(row.state), ...patch }) }, ['state']);
}

function bump(id, { requests = 0, errors = 0, tin = 0, tout = 0 }) {
  run(`INSERT INTO usage (provider_id, day, requests, errors, tokens_in, tokens_out) VALUES (?,?,?,?,?,?)
       ON CONFLICT(provider_id, day) DO UPDATE SET requests = requests + excluded.requests, errors = errors + excluded.errors,
       tokens_in = tokens_in + excluded.tokens_in, tokens_out = tokens_out + excluded.tokens_out`,
    id, dayKey(), requests, errors, tin, tout);
}

/** How long to bench a provider after a failure. */
export function cooldownFor(err) {
  const hinted = err.retryAfter ? Math.min(err.retryAfter * 1000, 24 * 60 * MIN) : null;
  switch (err.kind) {
    case 'rate_limit': return { status: 'rate_limited', ms: hinted != null ? Math.max(hinted, 1000) : MIN };
    case 'quota': return { status: 'quota_exhausted', ms: hinted ?? 60 * MIN };
    case 'auth': return { status: 'invalid_key', ms: 0 };
    case 'server': return { status: 'provider_down', ms: hinted ?? 30_000 };
    case 'network': return { status: 'unreachable', ms: 30_000 };
    case 'model_missing': return { status: 'model_missing', ms: 0 };
    case 'client_blocked': return { status: 'client_blocked', ms: 0 };
    default: return null; // bad_request / refusal / empty: this request's problem, not the provider's
  }
}

export function recordSuccess(id, out) {
  bump(id, { requests: 1, tin: out.usage.in, tout: out.usage.out });
  setState(id, { status: 'ready', cooldownUntil: null, lastError: null, lastOkAt: now(), lastLatencyMs: out.latencyMs, ...(out.limits ? { limits: { ...out.limits, at: now() } } : {}) });
}

export function recordFailure(row, err) {
  bump(row.id, { requests: 1, errors: 1 });
  const cd = cooldownFor(err);
  setState(row.id, {
    lastError: { kind: err.kind, message: err.message.slice(0, 300), at: now() },
    ...(cd ? { status: cd.status, cooldownUntil: cd.ms ? now() + cd.ms : null } : {}),
  });
  return cd;
}

/** Call one specific provider (used by "Test" and the playground). Still records usage/state. */
export async function callProvider(row, req, { purpose = 'reply' } = {}) {
  const s = getSettings().llm;
  // Live replies use the short timeout from Settings; background work (commands, learning, reviews) can take longer.
  const live = purpose === 'reply' || purpose === 'test';
  // A model on this computer (Ollama, LM Studio) answers slowly without a big GPU: give it time.
  const local = /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\]|192\.168\.|10\.)/.test(row.base_url || '');
  // Muse goes through a signed-in browser session: slower than an API, but a customer should not wait three minutes.
  const timeoutMs = (row.preset === 'muse' ? (live ? Math.max(s.timeoutSec, 60) : Math.max(s.timeoutSec, 120)) : local ? Math.max(s.timeoutSec, 180) : live ? s.timeoutSec : Math.max(s.timeoutSec, 90)) * 1000;
  const maxTokens = outputBudget(row.model, req.maxTokens, purpose, s.maxTokens);
  let room = 1;   // grows when the model runs out of tokens
  let shrink = 1; // shrinks when the provider says the request is too large
  const build = (r) => {
    const want = { ...req, maxTokens: Math.min(8192, outputBudget(r.model, req.maxTokens, purpose, s.maxTokens) * room) };
    const limit = tokenLimit(r);
    // Stay under the per-minute limit with a margin; if the limit is unknown, only shrink after being told to.
    const budget = limit ? Math.floor(limit * 0.9 * shrink) : shrink < 1 ? Math.floor((estimateTokens(want) + want.maxTokens) * shrink) : null;
    const fitted = fitRequest(want, budget);
    if (fitted.shortened && !build.told) { build.told = true; log('info', 'router', `${r.name}: request shortened to fit its limit of ${limit || 'unknown'} tokens per minute`); }
    return fitted;
  };
  await waitForBudget(row, build(row), live ? 30_000 : 65_000);
  const fallbacks = await openRouterFallbacks(row);
  const once = (r) => { const { shortened, ...fitted } = build(r); return chat({ ...hydrate(r), fallbackModels: r.id === row.id ? fallbacks : [] }, { timeoutMs, fast: purpose === 'reply', ...fitted }); };
  // Small models now and then return an empty answer; a second sample almost always works.
  const call = async (r) => {
    for (let attempt = 0; ; attempt++) {
      try { return await once(r); } catch (e) {
        if (e instanceof LLMError && e.kind === 'too_large' && attempt < 3) {
          // "Limit 8000, Requested 8355": remember the limit and send a smaller request straight away.
          const limit = Number((/limit[:\s]+(\d{3,7})/i.exec(e.message) || [])[1]) || null;
          if (limit) { setState(r.id, { tpm: limit }); r = get('SELECT * FROM providers WHERE id = ?', r.id) || r; }
          shrink *= limit ? 0.95 : 0.6;
          continue;
        }
        if (attempt >= 2 || !(e instanceof LLMError) || e.kind !== 'empty') throw e;
        // Cut off mid-answer: try again with more room (thinking models in particular need it).
        if (/ran out of tokens/.test(e.message)) room *= 3;
      }
    }
  };
  try {
    let out;
    try {
      out = await call(row);
    } catch (e) {
      const fixed = e instanceof LLMError && e.kind === 'model_missing' ? await replaceModel(row) : null;
      if (!fixed) throw e;
      row = fixed;
      out = await call(row);
    }
    if (out.fixedBaseUrl) {
      run('UPDATE providers SET base_url = ? WHERE id = ?', out.fixedBaseUrl, row.id);
      log('info', 'router', `${row.name}: base URL corrected to ${out.fixedBaseUrl}`);
    }
    recordSuccess(row.id, out);
    return { ...out, providerId: row.id, providerName: row.name };
  } catch (e) {
    const err = e instanceof LLMError ? e : new LLMError('network', e.message);
    recordFailure(row, err);
    throw err;
  } finally {
    broadcast();
  }
}

// Models that think before answering need room for it in max_tokens; others answer our short JSON in a few hundred.
const REASONING = /gemini-(2\.5|[3-9])|gpt-oss|(^|\/)o\d|gpt-5|qwen3|qwq|deepseek-r1|reason|think|magistral|kimi-k2-thinking|claude/i;

/**
 * Output tokens to reserve per call. Chat replies and command steps are short JSON, so a small cap keeps
 * Groq/OpenAI per-minute limits (which count the reservation) from running out; reasoning models keep the full setting.
 */
export function outputBudget(model, requested, purpose, setting) {
  const need = requested ?? (purpose === 'reply' ? 500 : setting);
  return REASONING.test(model || '') ? Math.max(need, setting) : need;
}

const freeLists = new Map(); // provider id -> { at, models }
/**
 * For an OpenRouter ":free" model, two other free chat models to fall back on inside the same request.
 * Free models are often busy upstream ("429 Provider returned error"); OpenRouter tries the next one itself.
 */
export async function openRouterFallbacks(row) {
  const isOpenRouter = row.preset === 'openrouter' || /openrouter\.ai/.test(row.base_url || '');
  if (!isOpenRouter || !/:free$/.test(row.model || '')) return [];
  let cached = freeLists.get(row.id);
  if (!cached || now() - cached.at > 6 * 3_600_000) {
    try { cached = { at: now(), models: (await listModels(hydrate(row))).filter((m) => m.chat && m.free && (!m.context || m.context >= 16000)) }; }
    catch { cached = { at: now(), models: [] }; }
    freeLists.set(row.id, cached);
  }
  const picks = [];
  let pool = cached.models.filter((m) => m.id !== row.model);
  for (let i = 0; i < 2 && pool.length; i++) {
    const id = chooseModel(pool, i === 0 ? row.model : picks[0]);
    if (!id) break;
    picks.push(id);
    pool = pool.filter((m) => m.id !== id);
  }
  return picks;
}

/** Rough token count of a request (about 3.5 characters per token for mixed English / Roman Urdu). */
export const estimateTokens = (req) => Math.ceil((String(req.system || '').length + (req.messages || []).reduce((n, m) => n + String(m.content || '').length, 0)) / 3.2) + 300;

const cutMiddle = (text, removeChars) => {
  const t = String(text);
  const keep = Math.max(200, t.length - removeChars - 40);
  if (keep >= t.length) return t;
  const head = Math.ceil(keep * 0.55);
  return `${t.slice(0, head)}\n[… shortened to fit this model's limit …]\n${t.slice(t.length - (keep - head))}`;
};

/**
 * Make a request fit a token budget (prompt + reserved output), in the least harmful order:
 * a smaller output reservation, then dropping the oldest turns, then shortening the longest text in the middle
 * (the start and the end of a prompt carry the instructions).
 */
export function fitRequest(req, budget) {
  const r = { ...req, messages: (req.messages || []).map((m) => ({ ...m })) };
  const size = () => estimateTokens(r) + (r.maxTokens || 0);
  if (!budget || size() <= budget) return r;
  const floor = Math.min(r.maxTokens || 0, Math.max(300, Math.round((req.maxTokens || 0) * 0.4)));
  r.maxTokens = Math.max(floor, Math.min(r.maxTokens || 0, budget - estimateTokens(r)));
  while (size() > budget && r.messages.length > 2) r.messages.shift();
  for (let i = 0; i < 6 && size() > budget; i++) {
    const over = Math.ceil((size() - budget) * 3.2) + 200;
    const parts = [{ get: () => r.system || '', set: (v) => { r.system = v; } }, ...r.messages.map((m) => ({ get: () => m.content || '', set: (v) => { m.content = v; } }))];
    const longest = parts.sort((a, b) => b.get().length - a.get().length)[0];
    if (longest.get().length < 400) break;
    longest.set(cutMiddle(longest.get(), over));
  }
  r.shortened = true;
  return r;
}

/** The provider's tokens-per-minute limit, learned from its headers or from a "too large" error. */
const tokenLimit = (row) => { const st = parse(row.state); return st.tpm || st.limits?.tokLimit || null; };

/**
 * Providers like Groq report how many tokens are left this minute and when that refills.
 * If this request clearly will not fit and the refill is near, wait instead of hitting a 429.
 */
async function waitForBudget(row, req, maxWaitMs = 30_000) {
  const l = parse(row.state).limits;
  if (!l || l.tokRemaining == null || !l.at) return;
  const refillAt = l.at + (l.tokResetSec ?? 60) * 1000;
  if (now() >= refillAt) return; // budget has refilled since we last looked
  const need = estimateTokens(req) + (req.maxTokens || 0);
  if (need <= l.tokRemaining) return;
  const wait = refillAt - now() + 250;
  if (wait > 0 && wait <= maxWaitMs) {
    log('info', 'router', `${row.name}: waiting ${(wait / 1000).toFixed(1)}s for its per-minute token limit to refill`);
    await new Promise((r) => setTimeout(r, wait));
  }
}

/** The provider no longer has this model: ask it for its current list and switch to the closest one. */
export async function replaceModel(row) {
  let models;
  try { models = await listModels(hydrate(row)); } catch { return null; }
  const next = chooseModel(models, row.model);
  if (!next || next === row.model) return null;
  update('providers', row.id, { model: next }, ['model']);
  log('warn', 'router', `${row.name}: model "${row.model}" is no longer available, switched to "${next}"`);
  return get('SELECT * FROM providers WHERE id = ?', row.id);
}

/** Walk the chain until a provider answers. Returns the reply plus which hops were tried. */
/** Which models may serve this kind of work. Customer replies vs. everything else (commands, learning, reviews). */
export function chainFor(purpose, rows = listProviders()) {
  const live = purpose === 'reply';
  const fits = rows.filter((r) => !r.use_for || r.use_for === 'all' || (live ? r.use_for === 'replies' : r.use_for === 'background'));
  // Never strand a request: if nothing is assigned to this kind of work, any enabled model may serve it.
  return fits.some((r) => r.enabled) ? fits : rows;
}

/**
 * When the next model for this kind of work is usable again: now if one is ready, the earliest cooldown end
 * if all are resting, or null if none will recover by itself (keys rejected, models switched off).
 */
export function nextReadyAt(purpose) {
  const rows = chainFor(purpose).filter((r) => r.enabled);
  if (rows.some((r) => !blockedReason(r))) return now();
  const ends = rows.map((r) => parse(r.state).cooldownUntil).filter((t) => t && t > now()).sort((a, b) => a - b);
  return ends[0] || null;
}
/** The error that means "every model is at its limit for now" (not a bad key or a broken request). */
export const outOfModels = (e) => e instanceof LLMError && ['quota', 'rate_limited', 'rate_limit'].includes(e.kind) && /No model could answer|limit|quota|busy/i.test(e.message);

export async function complete(req, { purpose = 'reply' } = {}) {
  // A customer is waiting on a live reply: one short wait at most. Background work (reading chats, learning,
  // batches, commands) is patient: free models hit their limits often, and a few minutes of waiting beats failing.
  const live = purpose === 'reply';
  const maxWait = live ? 35_000 : 120_000;
  const deadline = now() + (live ? 40_000 : 6 * 60_000);
  for (let round = 0; ; round++) {
    try {
      return await completeOnce(req, purpose);
    } catch (e) {
      // Rate limits, and for background work also short outages and timeouts, clear up on their own.
      const waitable = live ? ['rate_limited'] : ['rate_limited', 'unreachable', 'provider_down'];
      const soon = chainFor(purpose).filter((r) => r.enabled && waitable.includes(blockedReason(r)))
        .map((r) => parse(r.state).cooldownUntil).filter(Boolean).sort((a, b) => a - b)[0];
      const wait = soon ? soon - now() + 300 : null;
      if (!(e instanceof LLMError) || wait == null || wait > maxWait || now() + wait > deadline || (live && round >= 1)) throw e;
      log('info', 'router', `${purpose}: every model is busy or at its limit for now, trying again in ${Math.ceil(wait / 1000)}s`);
      await new Promise((r) => setTimeout(r, Math.max(0, wait)));
    }
  }
}

const SPREAD = new Set(['analyze', 'followup']);
let turn = 0;
/** For batch work, start each request at the next ready model, so all of them share the load and their limits. */
export function ordered(purpose, chain = chainFor(purpose)) {
  if (!SPREAD.has(purpose) || getSettings().llm.spread === false) return chain;
  const ready = chain.filter((r) => r.enabled && !blockedReason(r));
  if (ready.length < 2) return chain;
  const first = ready[turn++ % ready.length];
  return [first, ...chain.filter((r) => r.id !== first.id)];
}

async function completeOnce(req, purpose) {
  const chain = ordered(purpose);
  if (!chain.some((r) => r.enabled)) throw new LLMError('bad_request', 'No AI model is configured. Add one on the Models page.');
  const hops = [];
  for (const row of chain) {
    const blocked = blockedReason(row);
    if (blocked) {
      if (blocked !== 'disabled') hops.push({ provider: row.name, skipped: blocked });
      continue;
    }
    try {
      const out = await callProvider(row, req, { purpose });
      if (hops.some((h) => h.error)) log('info', 'router', `${purpose}: served by ${row.name} after failover`);
      return { ...out, hops };
    } catch (err) {
      hops.push({ provider: row.name, error: err.kind, message: err.message });
      const next = chain.slice(chain.indexOf(row) + 1).find((r) => !blockedReason(r));
      log('warn', 'router', `${row.name} failed (${err.kind}): ${err.message}${next ? ` — switching to ${next.name}` : ''}`);
    }
  }
  const why = { rate_limited: 'rate limited', quota_exhausted: 'quota used up', invalid_key: 'API key rejected', daily_limit: 'daily cap reached', provider_down: 'provider down', unreachable: 'not reachable from this server', cooldown: 'cooling down', model_missing: 'model not found (pick another on the Models page)', client_blocked: 'this provider refuses apps other than its approved tools' };
  const detail = hops.map((h) => `${h.provider}: ${h.skipped ? why[h.skipped] || h.skipped : h.message || h.error}`).join('; ');
  const tooLarge = hops.some((h) => h.error === 'too_large');
  const weak = hops.some((h) => (h.error === 'empty' && !/ran out of tokens/.test(h.message || '')) || h.error === 'bad_request');
  const cut = hops.some((h) => /ran out of tokens/.test(h.message || ''));
  const tip = tooLarge
    ? ' The request stayed too large for this model even after shortening. Lower "Messages of history per reply" in Settings, or use a model with a higher limit.'
    : cut
    ? ' Even with extra room the model did not finish. Pick a non-thinking model for commands, or raise "Max tokens per reply" in Settings.'
    : weak && purpose !== 'reply'
    ? ' The model gave an unusable answer. Small models (8B) struggle with multi-step commands: add a larger model and set "Use this model for" to "Commands, learning and reviews only" on the Models page.'
    : chain.filter((r) => r.enabled).length < 2 ? ' Add a second model from another provider so one can cover when the other fails.' : '';
  throw new LLMError('quota', `No model could answer. ${detail}.${tip}`);
}

/** Refresh account balances where the vendor has an endpoint for it. */
export async function syncBalances() {
  for (const row of listProviders().filter((r) => r.enabled)) {
    try {
      const balance = await fetchBalance(hydrate(row));
      if (balance) setState(row.id, { balance: { ...balance, at: now() } });
    } catch { /* balance is best-effort */ }
  }
  broadcast();
}

// Cooldowns expire silently; nudge dashboards so the status flips back without a refresh.
let lastSig = '';
export function startRouterTicker() {
  // Earlier versions mistook per-minute limits for an exhausted quota and benched the model for an hour.
  for (const row of listProviders()) {
    const st = parse(row.state);
    if (st.status === 'quota_exhausted' && /per (minute|second)|\b(TPM|RPM)\b|try again in \d/i.test(st.lastError?.message || '')) {
      setState(row.id, { status: 'ready', cooldownUntil: null });
    }
  }
  const tick = () => {
    const sig = listProviders().map((r) => `${r.id}:${blockedReason(r) || 'ready'}`).join('|');
    if (sig !== lastSig) { lastSig = sig; broadcast(); }
  };
  setInterval(tick, 5000).unref();
  setInterval(() => syncBalances().catch(() => {}), 5 * MIN).unref();
}
