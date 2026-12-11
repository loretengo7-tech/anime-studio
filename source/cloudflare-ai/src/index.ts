// AnimeStudio — AI gateway (Supabase Edge Function "ai")
//
// The Claude API key lives ONLY here, as the secret ANTHROPIC_API_KEY. The app never sees it.
// Every request: verify the signed-in user → plan (Básico / Full: paid, free grant or rank) → not
// banned → monthly quota (from the database: ai_limits / ai_limit_overrides, set in the admin panel)
// → call Claude (model chosen here, not by the client) → record token usage.
//
// POST body:
//   { "action": "status" }                                  → plan, usage, limits
//   { "action": "run", "kind": "template" | "chat", "system": string, "messages": [...], "max_tokens"?: number }
//   { "action": "use", "kind": "roto" }                     → counts one Roto IA use (quota checked here)
import Anthropic from '@anthropic-ai/sdk'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
let ENVS: Record<string, string | undefined> = {}
function ENV(k: string) { return ENVS[k] }

let MODEL = 'claude-opus-5-5'
// burst guard: completed AI requests per user per minute
let PER_MINUTE = 10
const EFFORT = { template: 'medium', chat: 'low' } as const
const MAX_TOKENS = { template: 32000, chat: 16000 }
// the app shows "x / limit": an unlimited quota is sent to it as this number
const UNLIMITED = 999999
const STEPS_PER_TEMPLATE = 15

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

let admin: SupabaseClient

type Kind = 'template' | 'chat' | 'roto'
type Status = {
  role: 'owner' | 'admin' | 'beta' | null; isAdmin: boolean; pro: boolean; tier: 'basic' | 'full' | null
  source: 'paddle' | 'grant' | 'role' | null; status: string; billing: string | null; periodEnd: string | null
  cancelAtPeriodEnd: boolean; grantEnd: string | null; grantTier: string | null; roleExpiresAt: string | null
  banned: boolean; used: Record<Kind, number>; limits: Record<Kind, number | null> | null
}

// one source of truth: public.account_status (rank with expiry, paid plan, free grants, quotas)
async function account(userId: string) {
  const { data, error } = await admin.rpc('account_status', { p_user: userId })
  if (error || !data) throw new Error(`account_status: ${error?.message ?? 'empty'}`)
  const s = data as Status
  const quota = s.limits // null = owner (no limits); a null field = unlimited
  // the app (older versions too) expects numbers for template / chat
  const limits = quota ? { template: quota.template ?? UNLIMITED, chat: quota.chat ?? UNLIMITED, roto: quota.roto ?? UNLIMITED } : null
  return { ...s, limits, quota }
}

async function handle(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' })

  // who is calling (verify_jwt already checked the token's signature at the platform level)
  const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
  const { data: userData, error: userErr } = await admin.auth.getUser(token)
  const user = userData?.user
  if (userErr || !user) return json(401, { error: 'not_signed_in', message: 'Sign in to use the AI.' })

  let body: { action?: string; provider?: string; kind?: Kind; system?: string; messages?: unknown[]; max_tokens?: number; step?: boolean; json?: boolean }
  try { body = await req.json() } catch { return json(400, { error: 'bad_json' }) }

  let acc: Awaited<ReturnType<typeof account>>
  try { acc = await account(user.id) } catch (e) {
    console.error(e)
    return json(500, { error: 'account', message: 'Could not read your plan — try again in a minute.' })
  }
  if (body.action === 'status') return json(200, acc)
  if (acc.banned) return json(403, { error: 'banned', message: 'This account is suspended.' })

  // Roto IA runs in the app: the server only counts each use against the monthly quota
  if (body.action === 'use') {
    if (body.kind !== 'roto') return json(400, { error: 'unknown_kind' })
    if (!acc.pro) return json(402, { error: 'subscription_required', message: 'Roto AI needs an AnimeStudio plan.' })
    if (acc.limits && acc.used.roto >= acc.limits.roto) {
      return json(429, { error: 'quota_reached', message: `You used your ${acc.limits.roto} Roto AI uses for this month.` })
    }
    const { error } = await admin.from('ai_usage').insert({ user_id: user.id, kind: 'roto' })
    if (error) return json(500, { error: 'usage', message: 'Could not record the use — try again.' })
    return json(200, { ok: true, used: { ...acc.used, roto: acc.used.roto + 1 }, limits: acc.limits })
  }
  if (body.action !== 'run') return json(400, { error: 'unknown_action' })

  const kind = body.kind === 'template' ? 'template' : 'chat'
  if (!acc.pro) return json(402, { error: 'subscription_required', message: 'AI needs an AnimeStudio plan.' })
  // a STEP of a template already counted (clip choice, look batches): recorded as 'template_step',
  // not against the quota — only right after a counted template, and at most STEPS_PER_TEMPLATE
  const step = kind === 'template' && body.step === true
  if (step) {
    const since = new Date(Date.now() - 60 * 60_000).toISOString()
    const { data: last } = await admin.from('ai_usage').select('created_at').eq('user_id', user.id).eq('kind', 'template').gte('created_at', since).order('created_at', { ascending: false }).limit(1)
    if (!last?.length) return json(409, { error: 'step_without_template', message: 'Start the template again (the session expired).' })
    const { count: steps } = await admin.from('ai_usage').select('id', { count: 'exact', head: true }).eq('user_id', user.id).eq('kind', 'template_step').gte('created_at', last[0].created_at)
    if ((steps ?? 0) >= STEPS_PER_TEMPLATE) return json(429, { error: 'too_many_steps', message: 'This template used all its AI steps.' })
  } else if (acc.limits && acc.used[kind] >= acc.limits[kind]) {
    return json(429, { error: 'quota_reached', message: `You used your ${acc.limits[kind]} ${kind === 'template' ? 'templates' : 'AI messages'} for this month.` })
  }

  if (acc.role !== 'owner') {
    const { count } = await admin.from('ai_usage').select('id', { count: 'exact', head: true }).eq('user_id', user.id).in('kind', ['template', 'chat', 'template_step']).gte('created_at', new Date(Date.now() - 60_000).toISOString())
    if ((count ?? 0) >= PER_MINUTE) return json(429, { error: 'rate_limited', message: 'Too many AI requests in a minute — wait a moment and try again.' })
  }

  // keep requests bounded (the model and limits are decided here, never by the client)
  const system = String(body.system ?? '').slice(0, 80000)
  const messages = Array.isArray(body.messages) ? body.messages : []
  const raw = JSON.stringify(messages)
  if (!messages.length || raw.length > 8_000_000) return json(413, { error: 'request_too_large' })
  const images = (raw.match(/"type":"image"/g) ?? []).length
  if (images > 64) return json(413, { error: 'too_many_images', message: 'Too many images in one AI request.' })

  // ---- providers: ANTHROPIC_API_KEY, then backups ANTHROPIC_API_KEY_2.._5. A backup may point to
  // another Anthropic-compatible server with ANTHROPIC_BASE_URL_N (+ optional ANTHROPIC_MODEL_N,
  // ANTHROPIC_AUTH_N = "bearer" | "x-api-key"); GEMINI_API_KEY adds Google Gemini. Each one is tried
  // in order until one answers.
  // provider: 'gemini' → only Gemini (it watches whole videos; the others take images only)
  // templates need a strong vision model: never the small backup models (they answered most templates
  // before and broke them); chat may use any provider
  const providers = (body.provider === 'gemini' ? keyChain().filter(p => p.type === 'gemini') : keyChain())
    .filter(p => kind !== 'template' || p.type !== 'openai' || /glm-4\.[6-9]v(?!-flash)|glm-5/i.test(p.model))
  if (!providers.length) return json(503, { error: 'ai_not_configured', message: 'The AI is not configured on the server yet.' })

  const maxTokens = Math.min(MAX_TOKENS[kind], Number(body.max_tokens) || MAX_TOKENS[kind])
  const failures: string[] = []
  for (const p of providers) {
    try {
      let msg: { model: string; stop_reason: string | null; usage: { input_tokens?: number | null; output_tokens?: number | null }; content: { type: string; text?: string }[] }
      if (p.type === 'gemini') msg = await callGemini(p, system, messages, maxTokens, { strong: kind === 'template', json: body.json !== false })
      else if (p.type === 'openai') msg = await callOpenAI(p, system, messages, maxTokens)
      else {
      const client = new Anthropic({
        ...(p.auth === 'bearer' ? { apiKey: null, authToken: p.key } : { apiKey: p.key }),
        ...(p.baseURL ? { baseURL: p.baseURL } : {}),
        maxRetries: 1, timeout: 140_000,
      })
      if (!p.baseURL) {
        // official API: effort + server-side refusal fallback
        msg = await client.beta.messages.stream({
          model: p.model, max_tokens: maxTokens,
          system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
          messages: messages as Anthropic.Beta.BetaMessageParam[],
          output_config: { effort: EFFORT[kind] },
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
        }).finalMessage()
      } else {
        // compatible gateway: plain request (gateways often reject the newest parameters)
        msg = await client.messages.stream({
          model: p.model, max_tokens: maxTokens,
          system,
          messages: messages as Anthropic.MessageParam[],
        }).finalMessage()
      }
      }
      await admin.from('ai_usage').insert({ user_id: user.id, kind: step ? 'template_step' : kind, model: `${msg.model}${p.baseURL || p.type !== 'anthropic' ? ' @' + p.name : ''}`, input_tokens: msg.usage.input_tokens ?? 0, output_tokens: msg.usage.output_tokens ?? 0 })
      if (msg.stop_reason === 'refusal') return json(422, { error: 'refused', message: 'Claude declined this request.' })
      const text = msg.content.map(b => (b.type === 'text' ? b.text ?? '' : '')).join('')
      if (failures.length) console.warn('ai served by backup', p.name, 'after', failures.join(' | '))
      return json(200, { text, stop_reason: msg.stop_reason, used: step ? acc.used : { ...acc.used, [kind]: acc.used[kind] + 1 }, limits: acc.limits, servedBy: p.type === 'anthropic' && !p.baseURL ? 'claude' : p.name, model: msg.model })
    } catch (e) {
      const why = e instanceof Anthropic.APIError ? `${p.name}: ${e.name} ${e.status ?? ''} ${e.message.slice(0, 200)}` : `${p.name}: ${e instanceof Error ? e.name + ' ' + e.message : String(e)}`
      console.error('ai provider failed', why)
      failures.push(why)
      // a bad request caused by the user's content would fail everywhere — stop early
      if (e instanceof Anthropic.BadRequestError && !p.baseURL && /too long|image|content/i.test(e.message)) break
    }
  }
  return json(502, { error: 'upstream', message: 'The AI service is not answering right now — try again in a minute.', ...(acc.isAdmin ? { detail: [...keyChainProblems, ...failures] } : {}) })
}
// Cloudflare Worker: waiting on the AI does not count against its time limit (no 150 s cut)
export default {
  async fetch(req: Request, env: Record<string, string>) {
    ENVS = env
    MODEL = env.AI_MODEL ?? 'claude-opus-5-5'; PER_MINUTE = Number(env.AI_REQUESTS_PER_MINUTE ?? 10)
    admin ??= createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } })
    return handle(req)
  },
}

function clean(v: string | undefined) {
  // values pasted into the dashboard often carry spaces, line breaks, quotes or invisible characters
  // …and sometimes the whole line "NAME=value" (or "export NAME=value") instead of just the value
  return (v ?? '').replace(/[\s​-‍⁠﻿"'“”‘’]/g, '').replace(/^(export)?[A-Za-z_][A-Za-z0-9_]*=/, '')
}
// A secret may hold several pasted lines ("ANTHROPIC_BASE_URL=…\nANTHROPIC_MODEL=…"): read them as
// settings for that same provider number.
function envBlob(raw: string | undefined) {
  const out: Record<string, string> = {}
  for (const line of (raw ?? '').split(/[\r\n]+/)) {
    const m = line.trim().match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (m) out[m[1].toUpperCase().replace(/_[2-5]$/, '')] = clean(m[2])
  }
  return out
}
function providerEnv(n: string) {
  const names = ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_AUTH']
  const blob: Record<string, string> = {}
  const own: Record<string, string> = {}
  for (const k of names) {
    const raw = ENV(`${k}${n}`)
    const b = envBlob(raw)
    if (Object.keys(b).length > 1) { Object.assign(blob, b); own[k] = b[k] ?? '' } else own[k] = clean(raw)
  }
  const get = (k: string) => own[k] || blob[k] || ''
  return { key: get('ANTHROPIC_API_KEY'), base: get('ANTHROPIC_BASE_URL'), model: get('ANTHROPIC_MODEL'), auth: get('ANTHROPIC_AUTH') }
}
const keyChainProblems: string[] = []
function keyChain() {
  keyChainProblems.length = 0
  const out: Provider[] = []
  for (const n of ['', '_2', '_3', '_4', '_5']) {
    const env = providerEnv(n)
    const key = env.key
    if (!key) continue
    if (!/^[\x21-\x7E]+$/.test(key)) { keyChainProblems.push(`ANTHROPIC_API_KEY${n}: invalid characters`); console.error(`ANTHROPIC_API_KEY${n} has invalid characters — skipped`); continue }
    let base = env.base.replace(/\/+$/, '').replace(/\/v1(\/messages)?$/, '')
    if (base && !/^https?:\/\//i.test(base)) base = `https://${base}` // "api.example.com" → https://api.example.com
    let host = ''
    try { if (base) host = new URL(base).hostname } catch { keyChainProblems.push(`ANTHROPIC_BASE_URL${n}: not a valid URL (length ${base.length}, has dot: ${base.includes('.')}, starts: ${base.slice(0, 12)})`); console.error(`ANTHROPIC_BASE_URL${n} is not a valid URL — skipped`); continue }
    const official = !base || host === 'api.anthropic.com'
    const auth = (env.auth || (official ? 'x-api-key' : 'bearer')) === 'x-api-key' ? 'x-api-key' : 'bearer'
    out.push({ type: 'anthropic', name: `key${n || '_1'}${official ? '' : ' (' + host + ')'}`, key, baseURL: official ? undefined : base, model: env.model || MODEL, auth })
  }
  // Google Gemini (free tier at aistudio.google.com): GEMINI_API_KEY (+ optional GEMINI_MODEL).
  // Tried after the Claude keys, or first with AI_PRIMARY=gemini.
  // OpenAI-compatible servers (e.g. Z.ai GLM: images work there): ZAI_API_KEY (+ ZAI_MODEL, ZAI_BASE_URL)
  const zk = clean(ENV('ZAI_API_KEY'))
  if (zk) out.push({ type: 'openai', name: 'zai', key: zk, baseURL: (clean(ENV('ZAI_BASE_URL')) || 'https://api.z.ai/api/paas/v4').replace(/\/+$/, ''), model: clean(ENV('ZAI_MODEL')) || 'glm-4.6v-flash', auth: 'bearer' })
  const g = providerGemini()
  if (g) { if (clean(ENV('AI_PRIMARY')).toLowerCase() === 'gemini') out.unshift(g); else out.push(g) }
  return out
}
type Provider = { type: 'anthropic' | 'gemini' | 'openai'; name: string; key: string; baseURL?: string; model: string; auth: 'bearer' | 'x-api-key' }
function providerGemini(): Provider | null {
  const raw = ENV('GEMINI_API_KEY')
  const b = envBlob(raw)
  const key = b.GEMINI_API_KEY || clean(raw)
  if (!key) return null
  return { type: 'gemini', name: 'gemini', key, model: clean(ENV('GEMINI_MODEL')) || b.GEMINI_MODEL || 'gemini-3.5-flash', auth: 'x-api-key' }
}

// ---- Gemini: translate the Claude-style request (text + base64 image blocks) to generateContent
type Block = { type: string; text?: string; source?: { type?: string; media_type?: string; data?: string } }
async function callGemini(p: Provider, system: string, messages: unknown[], maxTokens: number, o: { strong?: boolean; json?: boolean } = {}) {
  const contents = (messages as { role: string; content: string | Block[] }[]).map(m => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: (typeof m.content === 'string' ? [{ type: 'text', text: m.content } as Block] : m.content).flatMap((b: Block): ({ text: string } | { inline_data: { mime_type: string; data: string } })[] =>
      b.type === 'text' ? [{ text: b.text ?? '' }]
        : b.type === 'image' && b.source?.data ? [{ inline_data: { mime_type: b.source.media_type ?? 'image/jpeg', data: b.source.data } }]
        : []),
  })).filter(c => c.parts.length)
  // busy (503/429) or slow models are common on the free tier: try a few, within one time budget
  // (the platform kills the function at ~150 s, which the app sees as "Failed to send a request")
  const models = [...new Set([p.model, ...(o.strong ? ['gemini-3.8-flash', 'gemini-3.6-flash'] : []), 'gemini-3.5-flash', 'gemini-flash-latest', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-2.5-flash'])].filter(m => !o.strong || !/lite/i.test(m))
  const deadline = Date.now() + 125_000
  let last = ''
  for (const model of models) {
    const left = deadline - Date.now()
    if (left < 8000) break
    let r: Response
    try { r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': p.key },
      body: JSON.stringify({ ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}), contents, generationConfig: { maxOutputTokens: Math.max(maxTokens, 8192), ...(o.json === false ? {} : { responseMimeType: 'application/json' }) } }),
      signal: AbortSignal.timeout(Math.min(55_000, left)),
    }) } catch (e) { last = `${model}: ${e instanceof Error ? e.name : 'error'} (too slow)`; console.warn('gemini', last); continue }
    const j = await r.json().catch(() => ({})) as { error?: { message?: string }; candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[]; usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number }; modelVersion?: string }
    if (!r.ok) { last = `${model}: ${r.status} ${(j.error?.message ?? '').slice(0, 200)}`; if ([404, 429, 500, 503, 504].includes(r.status)) { console.warn('gemini', last); continue } throw new Error(`Gemini ${last}`) }
    const c = j.candidates?.[0]
    const text = (c?.content?.parts ?? []).filter(x => !x.thought).map(x => x.text ?? '').join('')
    const fr = c?.finishReason ?? ''
    return {
      model: j.modelVersion ?? model,
      stop_reason: fr === 'MAX_TOKENS' ? 'max_tokens' : fr === 'SAFETY' || fr === 'PROHIBITED_CONTENT' ? 'refusal' : 'end_turn',
      usage: { input_tokens: j.usageMetadata?.promptTokenCount ?? 0, output_tokens: j.usageMetadata?.candidatesTokenCount ?? 0 },
      content: [{ type: 'text', text }],
    }
  }
  throw new Error(`Gemini ${last}`)
}

// Anthropic-style messages → OpenAI chat completions (images as data URLs)
async function callOpenAI(p: Provider, system: string, messages: unknown[], maxTokens: number) {
  type Block = { type: string; text?: string; source?: { media_type?: string; data?: string } }
  const conv = (messages as { role: string; content: string | Block[] }[]).map(m => ({
    role: m.role,
    content: typeof m.content === 'string' ? m.content : m.content.map(b => b.type === 'image'
      ? { type: 'image_url', image_url: { url: `data:${b.source?.media_type ?? 'image/jpeg'};base64,${b.source?.data ?? ''}` } }
      : { type: 'text', text: b.text ?? '' }),
  }))
  const r = await fetch(`${p.baseURL}/chat/completions`, {
    method: 'POST', signal: AbortSignal.timeout(140_000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p.key}` },
    body: JSON.stringify({ model: p.model, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, ...conv] }),
  })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(`${p.model}: ${r.status} ${JSON.stringify(j).slice(0, 200)}`)
  const c = j.choices?.[0]
  return {
    model: j.model ?? p.model,
    stop_reason: c?.finish_reason === 'length' ? 'max_tokens' : 'end_turn',
    usage: { input_tokens: j.usage?.prompt_tokens ?? 0, output_tokens: j.usage?.completion_tokens ?? 0 },
    content: [{ type: 'text', text: typeof c?.message?.content === 'string' ? c.message.content : '' }],
  }
}
