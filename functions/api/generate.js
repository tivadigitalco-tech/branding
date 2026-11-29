// Cloudflare Pages Function: POST /api/generate
// Proxies a prompt to the Claude Messages API and streams the reply back as plain text.
// The API key lives in the ANTHROPIC_API_KEY secret and never reaches the browser.
//
// Environment (Pages project > Settings > Variables and Secrets):
//   ANTHROPIC_API_KEY  required, secret
//   CLAUDE_MODEL       optional, default claude-opus-5-5
//   MAX_TOKENS         optional, default 32000
//   ALLOWED_ORIGINS    optional, comma-separated, default https://branding.tivadigi.com.au
//   ANTHROPIC_WORKSPACE_ID  optional; required when the key is not scoped to a workspace
//   ACCESS_TEAM_DOMAIN, ACCESS_AUD  required for the Pages deployment: the Cloudflare
//     Access team domain (e.g. tiva.cloudflareaccess.com) and the application's AUD tag.
//     Without both, the Pages route refuses every request.
//
// Who may call it:
// - Production is the gate Worker (gate/), which checks the Tiva HQ session and then
//   calls generate() directly.
// - The Pages deployment (onRequestPost) has no gate in front, and the origin check
//   below stops browsers, not scripts. So it runs generate() only after verifying the
//   Cloudflare Access JWT itself, signature included.

const DEFAULT_MODEL = 'claude-opus-5-5';
const DEFAULT_MAX_TOKENS = 32000;
const MAX_PROMPT_CHARS = 400000;
// Reference images (logo sketches): base64, at most 4 per request and 5 MB each (the Messages API limit).
const MAX_IMAGES = 4;
const MAX_IMAGE_B64 = Math.floor(5 * 1024 * 1024 * 4 / 3);
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const HEARTBEAT = '\u0001';
const HEARTBEAT_MS = 10000;

const SYSTEM = 'You are the generation engine for Brand Studio, a branding production tool. ' +
  'Follow the prompt exactly. When the prompt asks for JSON, reply with one JSON value only: ' +
  'no prose, no Markdown code fences.';

// Pages entry point: only for callers Cloudflare Access has signed in.
export async function onRequestPost({ request, env }) {
  if (!(await accessOk(request, env))) return err(401, 'unauthorized', 'Sign in through Cloudflare Access');
  return generate({ request, env });
}

const b64url = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat(-s.length & 3)), c => c.charCodeAt(0));

// Verifies the Cf-Access-Jwt-Assertion header: RS256 signature against the team's
// published keys, issuer, audience and expiry. Fails closed on anything missing.
export async function accessOk(request, env, now = Date.now()) {
  const team = String(env.ACCESS_TEAM_DOMAIN || '').replace(/^https?:\/\//, '').replace(/\/$/, '');
  const aud = String(env.ACCESS_AUD || '');
  const token = request.headers.get('Cf-Access-Jwt-Assertion') || '';
  const parts = token.split('.');
  if (!team || !aud || parts.length !== 3) return false;
  try {
    const head = JSON.parse(new TextDecoder().decode(b64url(parts[0])));
    const claims = JSON.parse(new TextDecoder().decode(b64url(parts[1])));
    const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (head.alg !== 'RS256' || claims.iss !== `https://${team}` || !auds.includes(aud) || !(claims.exp * 1000 > now)) return false;
    const certs = await (await fetch(`https://${team}/cdn-cgi/access/certs`)).json();
    const jwk = (certs.keys || []).find(k => k.kid === head.kid);
    if (!jwk) return false;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  } catch (e) {
    console.log('Access JWT check failed', String(e));
    return false;
  }
}

// The generator itself. Callers must have authenticated the request already.
export async function generate({ request, env }) {
  if (!env.ANTHROPIC_API_KEY) return err(500, 'not_configured', 'ANTHROPIC_API_KEY is not set');

  const allowed = (env.ALLOWED_ORIGINS || 'https://branding.tivadigi.com.au')
    .split(',').map(s => s.trim()).filter(Boolean);
  const origin = request.headers.get('Origin');
  const self = new URL(request.url).origin;
  if (origin && origin !== self && !allowed.includes(origin)) return err(403, 'forbidden', 'Origin not allowed');

  let body;
  try { body = await request.json(); } catch { return err(400, 'bad_request', 'Body must be JSON'); }
  const prompt = typeof body.prompt === 'string' ? body.prompt : '';
  if (!prompt) return err(400, 'bad_request', 'Missing prompt');
  if (prompt.length > MAX_PROMPT_CHARS) return err(413, 'too_large', 'Prompt too long');
  const images = Array.isArray(body.images) ? body.images : [];
  if (images.length > MAX_IMAGES) return err(413, 'too_large', 'Too many images');
  for (const im of images) {
    if (!im || !IMAGE_TYPES.includes(im.media_type) || typeof im.data !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(im.data))
      return err(400, 'bad_request', 'Images must be base64 PNG, JPEG, WEBP or GIF');
    if (im.data.length > MAX_IMAGE_B64) return err(413, 'too_large', 'Image too large');
  }
  const content = images.length
    ? [...images.map(im => ({ type: 'image', source: { type: 'base64', media_type: im.media_type, data: im.data } })), { type: 'text', text: prompt }]
    : prompt;

  const upstream = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      ...(env.ANTHROPIC_WORKSPACE_ID ? { 'anthropic-workspace-id': env.ANTHROPIC_WORKSPACE_ID } : {}),
    },
    body: JSON.stringify({
      model: env.CLAUDE_MODEL || DEFAULT_MODEL,
      max_tokens: Number(env.MAX_TOKENS) || DEFAULT_MAX_TOKENS,
      system: SYSTEM,
      messages: [{ role: 'user', content }],
      stream: true,
    }),
    signal: request.signal,
  });

  if (!upstream.ok) {
    const code = upstream.status === 429 || upstream.status === 529 ? 'rate_limited'
      : upstream.status === 401 || upstream.status === 403 ? 'not_configured' : 'upstream_error';
    const detail = await upstream.text().catch(() => '');
    console.log('Claude API error', upstream.status, detail.slice(0, 500));
    return err(upstream.status === 429 ? 429 : 502, code, 'Claude API returned ' + upstream.status);
  }

  // Convert the SSE stream into a plain text stream of the reply.
  // A stop_reason of "refusal" or an in-stream error is signalled with a trailing marker line.
  // While the model thinks it sends no text for a minute or more, and proxies on the way
  // drop a silent connection, so a \u0001 keep-alive byte goes out after HEARTBEAT_MS of silence.
  // The page strips these.
  const { readable, writable } = new TransformStream();
  const writer = writable.getWriter();
  const enc = new TextEncoder();
  let last = 0;
  const send = s => { last = Date.now(); return writer.write(enc.encode(s)); };
  const beat = setInterval(() => { if (Date.now() - last >= HEARTBEAT_MS) send(HEARTBEAT).catch(() => {}); }, 1000);
  (async () => {
    const reader = upstream.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = block.split('\n').find(l => l.startsWith('data:'));
          if (!line) continue;
          let ev; try { ev = JSON.parse(line.slice(5)); } catch { continue; }
          if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') {
            await send(ev.delta.text);
          } else if (ev.type === 'message_delta' && ev.delta && ev.delta.stop_reason === 'refusal') {
            await send('\n\u0000ERR:refused');
          } else if (ev.type === 'error') {
            const t = ev.error && ev.error.type;
            await send('\n\u0000ERR:' + (t === 'overloaded_error' || t === 'rate_limit_error' ? 'rate_limited' : 'upstream_error'));
          }
        }
      }
    } catch (e) {
      try { await send('\n\u0000ERR:upstream_error'); } catch {}
    } finally {
      clearInterval(beat);
      try { await writer.close(); } catch {}
    }
  })();

  return new Response(readable, {
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

export function onRequest() {
  return err(405, 'method_not_allowed', 'Use POST');
}

function err(status, code, message) {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}
