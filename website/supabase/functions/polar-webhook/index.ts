// AnimeStudio — webhook de Polar (polar.sh). Polar avisa cada alta, renovación, cancelación o baja
// de una suscripción; esta función verifica la firma (Standard Webhooks) y actualiza
// public.subscriptions del usuario. Secretos (en Supabase → Edge Functions → Secrets, nunca en el código):
//   POLAR_WEBHOOK_SECRET  — el "secret" del webhook creado en Polar
// SUPABASE_URL y SUPABASE_SERVICE_ROLE_KEY los pone Supabase solo.
// Se despliega con verify_jwt = false (Polar no manda JWT de Supabase; la seguridad es la firma).

// Producto de Polar → plan y período (IDs del catálogo de Polar).
export const PRODUCTS: Record<string, { plan: 'basic' | 'full'; billing: 'month' | 'year' }> = {
  '5d9731b5-657a-4781-8407-31687421620a': { plan: 'basic', billing: 'month' },
  '276da80b-2f1a-42d2-b3a0-295dac5fac5d': { plan: 'basic', billing: 'year' },
  'ec8ad4d8-dff6-4c39-8c30-594500cf054d': { plan: 'full', billing: 'month' },
  'c6f11bc3-7fa9-4616-b128-204100d414e8': { plan: 'full', billing: 'year' },
}

// Estado de Polar → estado permitido por subscriptions_status_check.
export const STATUS: Record<string, string> = {
  active: 'active', trialing: 'trialing', past_due: 'past_due', unpaid: 'past_due',
  canceled: 'canceled', incomplete: 'none', incomplete_expired: 'none',
}

const enc = new TextEncoder()
const b64 = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf)))
function keyBytes(secret: string): Uint8Array {
  if (secret.startsWith('whsec_')) return Uint8Array.from(atob(secret.slice(6)), (c) => c.charCodeAt(0))
  return enc.encode(secret) // Polar firma con el secreto tal cual (su SDK lo pasa a base64 y Standard Webhooks lo decodifica)
}
function safeEq(a: string, b: string) {
  if (a.length !== b.length) return false
  let r = 0
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return r === 0
}

/** Verifica la firma Standard Webhooks. Rechaza mensajes de más de 5 minutos. */
export async function verify(secret: string, headers: Headers, body: string, now = Date.now()): Promise<boolean> {
  const id = headers.get('webhook-id'), ts = headers.get('webhook-timestamp'), sig = headers.get('webhook-signature')
  if (!id || !ts || !sig || !secret) return false
  if (!/^\d+$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > 300) return false
  const key = await crypto.subtle.importKey('raw', keyBytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const expected = b64(await crypto.subtle.sign('HMAC', key, enc.encode(`${id}.${ts}.${body}`)))
  return sig.split(' ').some((p) => { const [v, s] = p.split(','); return v === 'v1' && !!s && safeEq(s, expected) })
}

type Db = (path: string, init?: RequestInit) => Promise<Response>

/** Busca al usuario: primero por external_id (= id de Supabase, si se pasó al checkout), si no por email. */
async function findUser(db: Db, customer: any): Promise<string | null> {
  const ext = customer?.external_id
  if (ext && /^[0-9a-f-]{36}$/i.test(ext)) return ext
  const email = String(customer?.email || '').trim().toLowerCase()
  if (!email) return null
  const r = await db(`profiles?select=id&email=ilike.${encodeURIComponent(email.replace(/[%_\\]/g, '\\$&'))}&limit=2`)
  const rows = r.ok ? await r.json() : []
  return rows.length === 1 ? rows[0].id : null
}

export async function handle(event: any, db: Db): Promise<{ status: number; msg: string }> {
  const type = String(event?.type || '')
  if (!type.startsWith('subscription.')) return { status: 200, msg: `ignorado: ${type}` }
  const s = event.data || {}
  const prod = PRODUCTS[s.product_id || s.product?.id]
  if (!prod) return { status: 200, msg: `producto desconocido: ${s.product_id}` }
  const user = await findUser(db, s.customer)
  if (!user) {
    console.warn('polar-webhook: no encuentro el usuario', s.id, s.customer?.id)
    return { status: 200, msg: 'usuario no encontrado' }
  }

  let status = type === 'subscription.revoked' ? 'canceled' : (STATUS[s.status] ?? 'none')

  // Si el usuario ya tiene OTRA suscripción activa de Polar, una baja de la vieja no la pisa.
  const cur = await db(`subscriptions?select=provider_subscription_id,status&user_id=eq.${user}`)
  const row = cur.ok ? (await cur.json())[0] : null
  if (row && row.provider_subscription_id && row.provider_subscription_id !== s.id
      && ['active', 'trialing'].includes(row.status) && !['active', 'trialing'].includes(status)) {
    return { status: 200, msg: 'ignorado: suscripción anterior' }
  }

  const patch = {
    user_id: user, plan: prod.plan, billing: prod.billing, status, provider: 'polar',
    provider_customer_id: s.customer_id || s.customer?.id || null, provider_subscription_id: s.id,
    price_id: s.product_id || s.product?.id, current_period_end: s.current_period_end || null,
    cancel_at_period_end: !!s.cancel_at_period_end, updated_at: new Date().toISOString(),
  }
  const up = await db('subscriptions?on_conflict=user_id', {
    method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(patch),
  })
  if (!up.ok) {
    console.error('polar-webhook: error guardando', up.status, await up.text())
    return { status: 500, msg: 'error guardando' } // Polar reintenta
  }
  return { status: 200, msg: `ok ${user} ${prod.plan}/${prod.billing} ${status}` }
}

if (typeof Deno !== 'undefined' && Deno.serve) {
  Deno.serve(async (req) => {
    if (req.method !== 'POST') return new Response('method not allowed', { status: 405 })
    const body = await req.text()
    if (!(await verify(Deno.env.get('POLAR_WEBHOOK_SECRET') || '', req.headers, body))) {
      return new Response('invalid signature', { status: 401 })
    }
    const url = Deno.env.get('SUPABASE_URL')!, key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const db: Db = (path, init = {}) => fetch(`${url}/rest/v1/${path}`, {
      ...init, headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
    })
    let event
    try { event = JSON.parse(body) } catch { return new Response('bad json', { status: 400 }) }
    const r = await handle(event, db)
    return new Response(r.msg, { status: r.status })
  })
}
