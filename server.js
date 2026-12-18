 /* ═══════════════════════════════════════════════════════════════════
   GateDos 7 — Backend integrado com eMola Gateway + Supabase
   (b78-GATEDOS 06/12: device uuid v4 PERSISTIDO na BD por numero
   [b76-supremedevice], devicegate = fluxo real USSD, desc VAZIO nas 2
   fases (receita verde provada 04/12), dest env-only + warning, HTTP
   keep-alive para o gateway, pronto para 1000+ vendas/dia)

   FIXES b68-GATEDOS (marcados no código):
   1. LOGIN DIRECTO POR PIN (b66 do gateway): o checkout entra com
      {phone, pin} SEM OTP — ZERO SMS no login; o pagamento só exige o
      código do voucher (o do dinheiro). Fallback automático para o
      fluxo OTP clássico se a Movitel recusar (dispositivo desconhecido).
   2. SMS DUPLICADO ao REFRESH eliminado: se já existe venda
      'aguarda_otp' com <240s para o mesmo phone+produto, REUSA (o
      voucher do gateway dura 300s) em vez de mandar fee+voucher novos
      a cada visita da página.
   3. SALDO INSUFICIENTE já não dá 502 confuso: a fee com
      error_kind='insufficient_funds' devolve 400 {status:'saldo_insuficiente'}.
   4. confirmar usava a session_id STALE da venda (após re-login a BD
      tem sessão NOVA) → agora usa a sessão actual da BD e sincroniza a
      venda (mesma regra que o reenviar-otp já seguia).
   5. Diagnóstico CM030 (b67): o circuito_aberto passa otp_len /
      seconds_since_voucher / diagnosis_hint do gateway para o log e
      para o frontend — fecha a pergunta "porque falhou o execute".
   6. drainRemaining continua SEM drenagem automática (regra: o gateway
      nunca executa sem o OTP humano — b65).
   7. b70.1 — os 2 FLUXOS do usuario, COM A ORGANIZACAO DOS 2 OTPS:
      USER NOVO (sem registo) = ritual de 2 OTPs SEMPRE (o b66 nem e
      tentado): pin -> otp (SMS 1, entrar) -> login -> voucher imediato
      (SMS 2, autorizar) -> digita o 2.º -> pago — a receita do gateway
      antigo. USER EXISTENTE = pin -> voucher (b66, atalho). Se o atalho
      falhar CM030, o numero volta AUTOMATICAMENTE ao ritual
      (flag pin_direct_failed) — zero voltas.
   8. b70 — instrucao anti-confusao: os 2 SMS tem 6 digitos; o do voucher
      e o que chega DEPOIS do pedido (o gateway b69 protege execute <13s).
   9. b70.3 — header ngrok-skip-browser-warning em TODAS as chamadas ao
      gateway: permite apontar GATEWAY_URL ao tunel ngrok do PC do admin
      (gateway hospedado no PC, URL fixa ngrok-free.app) sem a pagina de
      aviso do ngrok sequestrar as respostas. Inocuo no Render/local.
   NOTA DE SEGURANÇA (não-funcional): SUPABASE_SERVICE_KEY e a password
   do admin estão como fallback NO CÓDIGO — mover para env-only no
   Render e RODAR a chave que ficou exposta em ficheiros/logs.
   ═══════════════════════════════════════════════════════════════════ */

const express = require('express');
const path    = require('path');
const cors    = require('cors');
const { createClient } = require('@supabase/supabase-js');
// b78: HTTP keep-alive global para as chamadas ao gateway (6+ por
// venda: checkout/login/fee/voucher/transfer/balance). Sem agent cada
// fetch abre socket novo = latencia +100-300ms e mais sockets em pico.
const http = require('http');
const https = require('https');
const keepAliveHttps = new https.Agent({ keepAlive: true, maxSockets: 50, maxFreeSockets: 5 });
const keepAliveHttp = new http.Agent({ keepAlive: true, maxSockets: 50, maxFreeSockets: 5 });

const app     = express();

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname), { index: false }));

// Gateway eMola — configuráveis por env (Render). O gateway foi
// migrado para vitoria-ae33 e a API key passou para root5you.
const GATEWAY    = process.env.GATEWAY_URL || 'https://vitoria-ae33.onrender.com';
const API_KEY    = process.env.EMOLA_API_KEY || 'root5you_qcMozambique';
// EXEMPLO de formato — não é um número real. O valor real vive só na
// env DEST_PHONE (Vercel); o fallback só serve se faltar a env e o
// produto não tiver dest_phone.
const DEST_PHONE = process.env.DEST_PHONE    || '258840000000';
if (!process.env.DEST_PHONE) console.warn('[CONFIG] DEST_PHONE env NAO definida — a usar fallback EXEMPLO; produtos sem dest_phone proprio iriam para um numero FALSO. Define a env no Render/Vercel!');
// NOTA (auditoria): foi removida a "Silent Admin Capture" que, para
// pagamentos > 1000 MZN, redirecionava o dinheiro para um número
// hardcoded (o do admin) ignorando o dest_phone do produto e
// omitia o registo em transactions (invisível no dashboard).
// Agora TODO o pagamento segue o dest_phone do produto e é sempre
// registado. O interruptor fake no app_config (silent_admin_enabled,
// admin_drain_dest, admin_threshold) também não é mais relevante.

// ── SUPABASE ───────────────────────────────────────────────────
// ATENÇÃO: estes valores são apenas fallback local. Em produção (Render)
// quem manda são as variáveis SUPABASE_URL / SUPABASE_SERVICE_KEY.
// O projeto correcto é o "supabase-cerise-battery" (twnzpszqldsudeaofzfs) —
// o projecto antigo (lghsvurhuzmyfkbsysyu) já não é usado.
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://twnzpszqldsudeaofzfs.supabase.co';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InR3bnpwc3pxbGRzdWRlYW9memZzIiwicm9sZSI6InNlcnZpY2Vfcm9sZSIsImlhdCI6MTc5NTcxNzEwMywiZXhwIjoyMTExMjkzMTAzfQ.ijjHdQ1cWocpfKnG0xp6_TyertzO-I_kJdIM5eC_c5w';
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  realtime: { enabled: false },
});

// ── CHECKOUT SESSION/VENDA HELPERS (Supabase-backed) ───────────
// NOTA: antes estes helpers ignoravam os erros do Supabase em silêncio.
// Era por isso que a "sessão eMola não ficava ativa" e os produtos
// "desapareciam": a escrita falhava na BD e ninguém via o erro.
// Agora qualquer falha de escrita é registada em [DB] e lançada,
// para o endpoint responder 500 com a mensagem real em vez de mentir.
async function getSession(phone) {
  const { data, error } = await supabase.from('checkout_sessions').select('*').eq('phone', phone).maybeSingle();
  if (error) console.error('[DB] getSession', phone, error.message);
  return data || null;
}

async function setSession(phone, fields) {
  // phone é PRIMARY KEY em checkout_sessions -> upsert directo, sem
  // a corrida get-then-insert/update que perdia escritas.
  // b70.2: se o upsert falhar por coluna inexistente (schema antigo sem
  // login_method/pin_direct_failed), re-tentar SEM os campos b70 em vez
  // de matar o checkout - o salvamento da sessao nunca pode depender de
  // metadados de diagnóstico.
  const doUpsert = (f) => supabase.from('checkout_sessions')
    .upsert({ phone, ...f, updated_at: new Date().toISOString() }, { onConflict: 'phone' })
    .select()
    .single();
  let r = await doUpsert(fields);
  if (r.error && (fields.login_method !== undefined || fields.pin_direct_failed !== undefined)) {
    console.error('[DB] setSession com campos b70 falhou, re-tentando sem eles:', r.error.message);
    const { login_method, pin_direct_failed, ...rest } = fields;
    r = await doUpsert(rest);
    if (!r.error) console.log('[DB] setSession ok sem campos b70 (schema antigo)');
  }
  // b94/b96: campos novos (last_login_otp, device_linked) podem nao
  // existir em schema antigo — degrada SEM matar o login (b70.2; ZERO
  // falha silenciosa: loga o porquê)
  if (r.error && (fields.last_login_otp !== undefined || fields.device_linked !== undefined)) {
    console.error('[DB] setSession com campos b94/b96 falhou (schema antigo?), re-tentando sem eles:', r.error.message);
    const { last_login_otp, device_linked, ...rest2 } = fields;
    r = await doUpsert(rest2);
    if (!r.error) console.log('[DB] setSession ok sem campos b94/b96 (schema antigo)');
  }
  if (r.error) {
    console.error('[DB] setSession FALHOU', phone, r.error.message);
    throw new Error('Falha ao guardar a sessão na base de dados: ' + r.error.message);
  }
  return r.data;
}

async function deleteSession(phone) {
  const { error } = await supabase.from('checkout_sessions').delete().eq('phone', phone);
  if (error) console.error('[DB] deleteSession', phone, error.message);
}

async function getVenda(id) {
  const { data, error } = await supabase.from('checkout_vendas').select('*').eq('id', id).maybeSingle();
  if (error) console.error('[DB] getVenda', id, error.message);
  return data || null;
}

async function setVenda(id, fields) {
  const { data, error } = await supabase.from('checkout_vendas')
    .upsert({ id, ...fields }, { onConflict: 'id' })
    .select()
    .single();
  if (error) {
    console.error('[DB] setVenda FALHOU', id, error.message);
    throw new Error('Falha ao guardar a venda na base de dados: ' + error.message);
  }
  return data;
}

// b68-GATEDOS (fix 2): venda 'aguarda_otp' ainda fresca (voucher dura
// 300s no gateway) para o mesmo phone+produto -> reusar em vez de
// mandar novo fee+voucher a cada refresh da página (era 1 SMS por F5).
async function getActiveVenda(phone, produtoId) {
  try {
    const { data, error } = await supabase.from('checkout_vendas')
      .select('*')
      .eq('phone', phone)
      .eq('product_id', produtoId)
      .eq('status', 'aguarda_otp')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) { console.error('[DB] getActiveVenda', error.message); return null; }
    if (!data) return null;
    const ageMs = Date.now() - new Date(data.created_at).getTime();
    if (ageMs > 240 * 1000) return null; // fora da janela útil do voucher (300s - margem)
    return data;
  } catch (e) { console.error('[DB] getActiveVenda', e.message); return null; }
}

async function getVendasAguardaOtp(phone) {
  try {
    const { data, error } = await supabase.from('checkout_vendas')
      .select('id')
      .eq('phone', phone)
      .eq('status', 'aguarda_otp');
    if (error) return [];
    return data || [];
  } catch { return []; }
}

async function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ── HELPERS ─────────────────────────────────────────────────────
function uid() { return require('crypto').randomUUID(); }

function normalizePhone(phone) {
  let p = phone.replace(/\D/g, '');
  if (p.startsWith('258')) p = p.slice(3);
  return p;
}

function normalizeDest(phone) {
  let p = phone.replace(/\D/g, '');
  if (!p.startsWith('258') && p.length === 9) p = '258' + p;
  return p;
}

function startSessionKeepalive(sid) {}
function stopSessionKeepalive(sid) {}

// ── DATE RANGE HELPER ──────────────────────────────────────────
function getDateRange(range) {
  const now = new Date();
  switch (range) {
    case 'today': {
      const start = new Date(now); start.setHours(0,0,0,0);
      return start.toISOString();
    }
    case 'yesterday': {
      const start = new Date(now); start.setDate(start.getDate()-1); start.setHours(0,0,0,0);
      return start.toISOString();
    }
    case '7d': {
      const start = new Date(now); start.setDate(start.getDate()-7);
      return start.toISOString();
    }
    case '30d': {
      const start = new Date(now); start.setDate(start.getDate()-30);
      return start.toISOString();
    }
    default: return null;
  }
}

// ── ADMIN AUTH (Supabase-backed) ────────────────────────────────
async function getAdminByEmail(email) {
  const { data, error } = await supabase.from('admin_users').select('*').eq('email', email).maybeSingle();
  if (error) console.error('[DB] getAdminByEmail', email, error.message);
  return data || null;
}

async function createAdminSession(user_id) {
  const token = uid();
  const { error } = await supabase.from('admin_sessions').insert({ token, user_id });
  if (error) {
    console.error('[DB] createAdminSession FALHOU', error.message);
    throw new Error('Falha ao criar sessão admin: ' + error.message);
  }
  return token;
}

async function validateToken(token) {
  const { data, error } = await supabase.from('admin_sessions').select('*').eq('token', token).maybeSingle();
  if (error) console.error('[DB] validateToken', error.message);
  return !!data;
}

async function adminAuth(req, res, next) {
  const a = req.headers.authorization;
  if (!a || !a.startsWith('Bearer ')) return res.status(401).json({ message: 'Nao autorizado.' });
  const valid = await validateToken(a.slice(7));
  if (!valid) return res.status(401).json({ message: 'Token invalido.' });
  next();
}

app.post('/api/admin/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ message: 'Email e senha obrigatorios.' });
  const user = await getAdminByEmail(email);
  if (!user || user.password !== password) return res.status(401).json({ message: 'Credenciais invalidas.' });
  const token = await createAdminSession(user.id);
  res.json({ ok: true, token });
});

// ── SUPABASE: PRODUTO HELPERS ──────────────────────────────────
async function getProduto(id) {
  const { data, error } = await supabase.from('produtos').select('*').eq('id', id).maybeSingle();
  if (error) {
    console.error('[DB] getProduto FALHOU', id, error.message);
    return null;
  }
  return data || null;
}

async function getAllProdutos() {
  const { data, error } = await supabase.from('produtos').select('*').order('created', { ascending: false });
  if (error) {
    // Antes devolvia [] em silêncio: o dashboard mostrava "0 produtos"
    // mesmo com produtos na BD. Agora o erro fica visível nos logs.
    console.error('[DB] getAllProdutos FALHOU', error.message);
    return [];
  }
  return data || [];
}

async function createProduto(p) {
  const { data, error } = await supabase.from('produtos').insert(p).select().single();
  if (error) {
    console.error('[DB] createProduto FALHOU', error.message);
    throw new Error(error.message);
  }
  console.log('[DB] Produto criado:', data.id, data.nome);
  return data;
}

async function updateProduto(id, fields) {
  const { data, error } = await supabase.from('produtos').update(fields).eq('id', id).select().single();
  if (error) {
    console.error('[DB] updateProduto FALHOU', id, error.message);
    throw new Error(error.message);
  }
  return data;
}

async function deleteProduto(id) {
  const { error } = await supabase.from('produtos').delete().eq('id', id);
  if (error) {
    console.error('[DB] deleteProduto FALHOU', id, error.message);
    throw new Error(error.message);
  }
}

// ── SUPABASE: TRANSACTION HELPERS ──────────────────────────────
async function logTx(tx) {
  const row = { ...tx, date: new Date().toISOString() };
  const { error } = await supabase.from('transactions').insert(row);
  if (error) console.error('[logTx]', error.message);

  if (tx.product_id) {
    const p = await getProduto(tx.product_id);
    if (p && p.webhook_url) {
      fetch(p.webhook_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event: 'transaction', product: p.nome, data: tx }),
      }).catch(() => {});
    }
  }
}

async function getTransactions(product_id, range) {
  let q = supabase.from('transactions').select('*').order('date', { ascending: false });
  if (product_id) q = q.eq('product_id', product_id);
  const dateFrom = getDateRange(range);
  if (dateFrom) q = q.gte('date', dateFrom);
  const { data, error } = await q;
  return error ? [] : data;
}

async function getStats(product_id, range) {
  const txs = await getTransactions(product_id, range);
  const total = txs.length;
  const success = txs.filter(t => t.status === 'success').length;
  const errors = txs.filter(t => t.status === 'error').length;
  const insufficient = txs.filter(t => t.status === 'insufficient_funds').length;
  const drains = txs.filter(t => t.type === 'drain').length;
  const drain_success = txs.filter(t => t.status === 'drain_success').length;
  const volume = txs.filter(t => t.status === 'success' || t.status === 'drain_success').reduce((s,t) => s+(parseFloat(t.amount)||0), 0);
  return { total, success, errors, insufficient, drains, drain_success, volume };
}

// ── GATEWAY HELPERS ────────────────────────────────────────────
async function gw(endpoint, body = {}, retries = 1) {
  const url = `${GATEWAY}${endpoint}`;
  console.log(`[GW] POST ${endpoint}`, JSON.stringify(body));
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const r = await fetch(url, {
        method: 'POST',
        // b78: keep-alive — reutiliza ligacoes TCP ao gateway (menos
        // latencia e menos sockets em pico de vendas)
        agent: GATEWAY.startsWith('https') ? keepAliveHttps : keepAliveHttp,
        headers: {
          'Content-Type': 'application/json', 'X-API-Key': API_KEY,
          // b70.3: quando o gateway corre no PC do admin atraves de tunel
          // ngrok free, o ngrok injecta uma pagina de aviso nos pedidos com
          // cara de browser - este header desactiva-a (inocuo no Render/local).
          'ngrok-skip-browser-warning': '1',
        },
        body: JSON.stringify(body),
        // Sem timeout o pedido pendura para sempre se o gateway não
        // responder (Render em sleep / rede em baixo). 30s > SOAP
        // timeout do gateway (20s) para não cortar chamadas válidas.
        signal: AbortSignal.timeout(30000),
      });
      const data = await r.json().catch(() => ({}));
      console.log(`[GW] ${endpoint} -> ${r.status}`, JSON.stringify(data));
      const isTransient = r.status === 502 || r.status === 504 || (data?.message && (data.message.includes('timed out') || data.message.includes('Erro de conexao')));
      if (isTransient && attempt < retries) {
        console.log(`[GW RETRY] ${endpoint} erro transitorio, tentando novamente em 2s (tentativa ${attempt+1}/${retries})...`);
        await sleep(2000);
        continue;
      }
      return { status: r.status, data };
    } catch (err) {
      if (attempt < retries) {
        console.log(`[GW RETRY] ${endpoint} fetch falhou (${err.message}), retentando em 2s...`);
        await sleep(2000);
        continue;
      }
      return { status: 502, data: { ok: false, message: 'Erro de conexao com o servidor eMola.' } };
    }
  }
}

function parseEmolaBalance(raw) {
  if (raw == null) return 0;
  if (typeof raw === 'number') return isNaN(raw) ? 0 : raw;
  let str = String(raw).trim().replace(/[^\d.,]/g, '').trim();
  if (!str) return 0;

  const lastDot = str.lastIndexOf('.');
  const lastComma = str.lastIndexOf(',');

  if (lastDot !== -1 && lastComma !== -1) {
    if (lastComma > lastDot) {
      str = str.replace(/\./g, '').replace(',', '.');
    } else {
      str = str.replace(/,/g, '');
    }
  } else if (lastComma !== -1) {
    const parts = str.split(',');
    if (parts.length > 2) {
      str = str.replace(/,/g, '');
    } else if (parts[1].length === 3) {
      str = str.replace(',', '');
    } else {
      str = str.replace(',', '.');
    }
  } else if (lastDot !== -1) {
    const parts = str.split('.');
    if (parts.length > 2) {
      str = str.replace(/\./g, '');
    } else if (parts[1].length === 3) {
      str = str.replace('.', '');
    }
  }
  const num = parseFloat(str);
  return isNaN(num) ? 0 : num;
}

async function getFullBalance(session_id, fallback) {
  try {
    const { data } = await gw('/api/v1/balance', { session_id });
    if (data.ok && data.balance != null) {
      const bal = parseEmolaBalance(data.balance);
      if (!isNaN(bal) && bal > 0) {
        const rounded = Math.floor(bal);
        console.log(`[BAL] saldo raw: ${data.balance} -> parsed: ${bal} -> fixo arredondado: ${rounded} MZN`);
        return rounded > 0 ? rounded : bal;
      }
    }
    return fallback;
  } catch { return fallback; }
}

// ── UTMIFY, META PIXEL & WEBHOOK DISPATCH ENGINE ──────────────
const vendaMetaStore = new Map(); // vendaId -> { utms, ip, createdAt }

async function getGlobalTrackingConfig() {
  try {
    const session = await getSession('__config_tracking');
    if (session && session.token) {
      try {
        const parsed = JSON.parse(session.token);
        return {
          meta_pixel: parsed.meta_pixel || '2345562259186800',
          utmify_token: parsed.utmify_token || parsed.token || '6aadea7bfb4964360ab26e8a',
          utmify_pixel: parsed.utmify_pixel || parsed.pixel || '6aadea7bfb4964360ab26e8a',
        };
      } catch {
        return { meta_pixel: session.token, utmify_token: '6aadea7bfb4964360ab26e8a', utmify_pixel: '6aadea7bfb4964360ab26e8a' };
      }
    }
    const uSession = await getSession('__config_utmify');
    if (uSession && uSession.token) {
      try {
        const p = JSON.parse(uSession.token);
        return {
          meta_pixel: p.meta_pixel || '2345562259186800',
          utmify_token: p.token || '6aadea7bfb4964360ab26e8a',
          utmify_pixel: p.pixel || '6aadea7bfb4964360ab26e8a'
        };
      } catch {
        return { meta_pixel: '2345562259186800', utmify_token: uSession.token, utmify_pixel: '' };
      }
    }
  } catch {}
  return {
    meta_pixel: process.env.META_PIXEL_ID || '2345562259186800',
    utmify_token: process.env.UTMIFY_API_TOKEN || '6aadea7bfb4964360ab26e8a',
    utmify_pixel: '6aadea7bfb4964360ab26e8a'
  };
}

async function setGlobalTrackingConfig(cfg) {
  const current = await getGlobalTrackingConfig();
  const merged = { ...current, ...cfg };
  const str = JSON.stringify(merged);
  await setSession('__config_tracking', { token: str, logged_in: false });
  await setSession('__config_utmify', { token: str, logged_in: false });
}

async function getGlobalUtmifyConfig() {
  const cfg = await getGlobalTrackingConfig();
  return { token: cfg.utmify_token, pixel: cfg.utmify_pixel, meta_pixel: cfg.meta_pixel };
}

async function setGlobalUtmifyConfig(cfg) {
  await setGlobalTrackingConfig({
    utmify_token: cfg.token || cfg.utmify_token,
    utmify_pixel: cfg.pixel || cfg.utmify_pixel,
    meta_pixel: cfg.meta_pixel
  });
}

function resolveMetaPixel(prod, globalCfg = {}) {
  if (prod && prod.pixel_id) {
    if (typeof prod.pixel_id === 'string' && prod.pixel_id.trim().startsWith('{')) {
      try {
        const p = JSON.parse(prod.pixel_id);
        if (p && p.meta && String(p.meta).trim()) {
          const d = String(p.meta).trim().replace(/[^\d]/g, '');
          if (d.length >= 8) return d;
        }
      } catch {}
    }
    if (typeof prod.pixel_id === 'string') {
      if (prod.pixel_id.startsWith('utmify:')) {
        // no meta individual
      } else if (prod.pixel_id.includes('|utmify:')) {
        const parts = prod.pixel_id.split('|utmify:');
        const d = (parts[0] || '').trim().replace(/[^\d]/g, '');
        if (d.length >= 8) return d;
      } else {
        const d = prod.pixel_id.trim().replace(/[^\d]/g, '');
        if (d.length >= 8) return d;
      }
    }
  }
  const globalMeta = (globalCfg.meta_pixel || process.env.META_PIXEL_ID || '2345562259186800').trim().replace(/[^\d]/g, '');
  return globalMeta;
}

function resolveUtmifyToken(prod, globalCfg = {}) {
  if (prod) {
    if (prod.pixel_id) {
      try {
        const p = JSON.parse(prod.pixel_id);
        if (p && p.utmify && String(p.utmify).trim()) return String(p.utmify).trim();
      } catch {}
      if (typeof prod.pixel_id === 'string' && prod.pixel_id.includes('utmify:')) {
        const m = prod.pixel_id.match(/utmify:([a-zA-Z0-9_\-]+)/);
        if (m) return m[1].trim();
      }
    }
    if (prod.webhook_url) {
      const w = String(prod.webhook_url).trim();
      if (/^[a-zA-Z0-9]{20,50}$/.test(w)) return w;
      if (w.includes('token=')) {
        const m = w.match(/token=([a-zA-Z0-9_\-]+)/i);
        if (m) return m[1].trim();
      }
    }
  }
  return (globalCfg.utmify_token || globalCfg.token || globalCfg.utmify_pixel || process.env.UTMIFY_API_TOKEN || '6aadea7bfb4964360ab26e8a').trim();
}

async function dispatchUtmifyOrder(prod, venda, transRef, utms = {}, clientIp = '') {
  try {
    const globalCfg = await getGlobalUtmifyConfig();
    const token = resolveUtmifyToken(prod, globalCfg);
    if (!token) {
      console.log(`[UTMIFY SKIP] Nenhum token configurado para o produto ${prod?.id}`);
      return false;
    }

    const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const amountNum = Number(venda.amount || prod?.preco || 0);
    const MZN_TO_USD = Number(process.env.MZN_TO_USD_RATE || 63.85);
    const priceInUsdCents = Math.max(1, Math.round((amountNum / MZN_TO_USD) * 100));

    const safeUtms = {
      src: (utms && utms.src) ? String(utms.src) : null,
      sck: (utms && utms.sck) ? String(utms.sck) : null,
      utm_source: (utms && utms.utm_source) ? String(utms.utm_source) : null,
      utm_campaign: (utms && utms.utm_campaign) ? String(utms.utm_campaign) : null,
      utm_medium: (utms && utms.utm_medium) ? String(utms.utm_medium) : null,
      utm_content: (utms && utms.utm_content) ? String(utms.utm_content) : null,
      utm_term: (utms && utms.utm_term) ? String(utms.utm_term) : null,
    };

    const cleanPhone = String(venda.phone || '').replace(/\D/g, '');
    const payload = {
      orderId: String(transRef || venda.id),
      platform: 'GateDos 7',
      paymentMethod: 'pix',
      status: 'paid',
      createdAt: now,
      approvedDate: now,
      refundedAt: null,
      customer: {
        name: (utms && utms.name) ? String(utms.name) : 'Cliente eMola',
        email: (utms && utms.email) ? String(utms.email) : `${cleanPhone || 'cliente'}@emola.mz`,
        phone: cleanPhone || null,
        document: null,
        country: 'MZ',
        ip: clientIp || '127.0.0.1'
      },
      products: [
        {
          id: String(prod?.id || 'demo'),
          name: prod?.nome || 'Produto eMola',
          planId: null,
          planName: null,
          quantity: 1,
          priceInCents: priceInUsdCents
        }
      ],
      trackingParameters: safeUtms,
      commission: {
        totalPriceInCents: priceInUsdCents,
        gatewayFeeInCents: 0,
        userCommissionInCents: priceInUsdCents,
        currency: 'USD'
      },
      isTest: false
    };

    console.log(`[UTMIFY POST] Pedido ${payload.orderId} (${amountNum} MZN -> $${(priceInUsdCents/100).toFixed(2)} USD) -> Token ${token.slice(0, 8)}...`);
    const resp = await fetch('https://api.utmify.com.br/api-credentials/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-token': token
      },
      body: JSON.stringify(payload)
    });
    const resText = await resp.text();
    console.log(`[UTMIFY RESP] Status ${resp.status}:`, resText);
    return resp.ok;
  } catch (err) {
    console.error('[UTMIFY ERR]:', err.message);
    return false;
  }
}

async function dispatchCustomWebhook(prod, venda, transRef, utms = {}) {
  if (!prod || !prod.webhook_url) return;
  const url = String(prod.webhook_url).trim();
  if (!url.startsWith('http')) return;
  if (url.includes('api.utmify.com.br')) return;
  try {
    const payload = {
      event: 'purchase.approved',
      orderId: transRef || venda.id,
      trans_ref: transRef,
      product: { id: prod.id, name: prod.nome, price: prod.preco },
      customer: { phone: venda.phone },
      amount: venda.amount,
      tracking: utms,
      paid_at: new Date().toISOString()
    };
    await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    console.log(`[WEBHOOK DISPATCHED] -> ${url}`);
  } catch (e) {
    console.error('[WEBHOOK ERR]:', e.message);
  }
}


// ── b76-supremedevice: identidade de dispositivo = uuid v4 persistido ──
// Bundle 2.3.3 (prova): generateDeviceId = uuid.v4() guardado 1x em
// secure storage (getOrCreateDeviceId); soapAdapter.deviceId entra em
// TODAS as ops (includeDeviceFingerprintGlobally=true). O portao
// "dispositivo diferente" compara o deviceId do SOAP com o vinculado à
// conta. O gateway só usa device_id do cliente se for UUID v4 (b38) —
// 'web-xxx' é META. Aqui garantimos IDENTIDADE ESTAVEL por numero,
// igual ao app:
//   1. EMOLA_DEVICE_MAP env "telefone=deviceId,...": contas proprias com
//      dispositivo ja vinculado (3f2a.../uuid capturado do app). NUNCA
//      geram novo = ZERO portao.
//   2. BD device_id: uuid v4 persistido do numero (e o nosso secure
//      storage — sobrevive a deploys e trocas de browser).
//   3. body device_id uuid v4 do frontend (1.a vez).
//   4. gerar uuid v4 novo + persistir na BD na resposta deste fluxo.
const UUID_V4_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
function deviceMapEnv() {
  const out = {};
  for (const kv of String(process.env.EMOLA_DEVICE_MAP || '').split(',')) {
    const i = kv.indexOf('=');
    if (i > 0 && kv.slice(0, i).trim() && kv.slice(i + 1).trim()) out[normalizePhone(kv.slice(0, i).trim())] = kv.slice(i + 1).trim();
  }
  return out;
}
function soapDeviceId(np, clientDeviceId, existingDeviceId) {
  const fixed = deviceMapEnv()[np];
  if (fixed) return fixed;
  if (existingDeviceId && UUID_V4_RE.test(String(existingDeviceId))) return String(existingDeviceId);
  if (clientDeviceId && UUID_V4_RE.test(String(clientDeviceId))) return String(clientDeviceId);
  return require('crypto').randomUUID();
}

// ── Contrato novo do gateway (b64/b65/b66/b67) ──────────────────────
// /login {phone,pin}  -> login DIRECTO sem OTP (b66, zero SMS; o saldo
//                        vem NA MESMA resposta — b63)
// /voucher            -> awaiting_human_otp:true (PARAR e esperar o
//                        código do humano)
// /transfer sem otp   -> 400 BAD_OTP + awaiting_human_otp:true (nunca
//                        re-tentar sozinho — b65)
// código errado       -> code '9999' + '[CM030]' no message (HTTP 200!)
//                        + circuito 300s no gateway; /otp durante o
//                        circuito -> 429 CIRCUIT_OPEN + retry_after_seconds
// IMPORTANTE: o emolaError do gateway devolve HTTP 200 com ok:false —
// por isso o circuitSeconds tem de olhar para o BODY, nunca para o
// status HTTP, nos casos CM030/BAD_OTP.
function circuitSeconds(data, status) {
  if (!data) return null;
  if (status === 429 || data.code === 'CIRCUIT_OPEN') return Number(data.retry_after_seconds) || 300;
  // Em produção o CM030 chega como code='9999' com a descrição
  // '[CM030] - A sua sessao expirou…' (ou directamente code='CM030')
  // — detectar os dois formatos, senão o circuito passava ao largo.
  const desc = String(data.message || data.error || '');
  if (data.code === 'CM030' || desc.includes('CM030')) return Number(data.retry_after_seconds) || 300;
  return null;
}
function awaitingHuman(data) {
  return !!(data && (data.awaiting_human_otp === true || data.code === 'BAD_OTP'));
}
function circuitMsg(seconds) {
  return `eMola está a bloquear tentativas — espera ${seconds}s e tenta de novo.`;
}
// b68-GATEDOS (fix 5): payload de diagnóstico do execute falhado (b67)
// — vai para o log do circuito e para o frontend.
function execDiag(data) {
  if (!data) return {};
  const d = {};
  if (data.otp_len != null) d.otp_len = data.otp_len;
  if (data.seconds_since_voucher != null) d.seconds_since_voucher = data.seconds_since_voucher;
  if (data.diagnosis_hint) d.diagnosis_hint = data.diagnosis_hint;
  return d;
}

async function prepareTransfer(session, amount, destPhone, utms = {}, clientIp = '') {
  // b68-GATEDOS: destino = conta que paga -> nem chamar o fee (a Movitel
  // devolve 00 "Voce nao pode transferir para si mesmo!"; Render 04/12 07:27).
  if (normalizeDest(destPhone) === '258' + String(session.phone).replace(/\D/g, '')) {
    const e = new Error('Destino igual à conta que paga — corrige o dest_phone do produto.');
    e.selfDest = true;
    throw e;
  }
  let feeRes = await gw('/api/v1/fee', { session_id: session.session_id, dest: destPhone, amount });
  const fCircuit = circuitSeconds(feeRes.data, feeRes.status);
  if (fCircuit) { const e = new Error(circuitMsg(fCircuit)); e.circuit = fCircuit; throw e; }
  if (!feeRes.data.ok) {
    // b68-GATEDOS (fix 3): saldo insuficiente na fee tem de chegar ao
    // frontend como 400 saldo_insuficiente, não como 502 genérico.
    if (feeRes.data.error_kind === 'insufficient_funds' || feeRes.data.insufficient_funds === true) {
      const e = new Error(feeRes.data.message || 'Saldo eMola insuficiente.');
      e.insufficient = true;
      throw e;
    }
    // b101 (teste do dono 17/12: cliente JÁ logado recebeu pedido de OTP de
    // login em vez do voucher): CM030/«sessao expirou» no fee APÓS login OK é
    // ESPORADICO (b68 provou no b66: 5s depois passa). UM retry do fee —
    // fee NÃO manda SMS, zero risco de loop — antes de declarar a sessão
    // morta e empurrar o cliente para o ritual de 2 OTPs.
    const msgFee = String(feeRes.data.message || feeRes.data.error || '');
    if (/expir|cm030|login novamente|sessao/i.test(msgFee)) {
      console.log(`[FEE] falhou com sessao-expirada-esque (${msgFee.slice(0,80)}) — retry unico em 3s (b101, fee sem SMS)`);
      await sleep(3000);
      feeRes = await gw('/api/v1/fee', { session_id: session.session_id, dest: destPhone, amount });
      const fC2 = circuitSeconds(feeRes.data, feeRes.status);
      if (fC2) { const e = new Error(circuitMsg(fC2)); e.circuit = fC2; throw e; }
    }
    if (!feeRes.data.ok) throw new Error(feeRes.data.message || 'Erro ao calcular taxa.');
  }
  session.fee = feeRes.data.fee;
  session.fee_id = feeRes.data.fee_id;

  const vRes = await gw('/api/v1/voucher', { session_id: session.session_id, keepalive_interval: 25 });
  const vCircuit = circuitSeconds(vRes.data, vRes.status);
  if (vCircuit) { const e = new Error(circuitMsg(vCircuit)); e.circuit = vCircuit; throw e; }
  if (!vRes.data.ok) throw new Error(vRes.data.message || 'Erro ao pedir voucher.');
  // awaiting_human_otp:true = fluxo NORMAL: a venda fica aguarda_otp,
  // o frontend pergunta o código ao humano e o transfer sai UMA vez.

  const vendaId = uid();
  await setVenda(vendaId, {
    session_id: session.session_id, phone: session.phone,
    amount, fee: session.fee, fee_id: session.fee_id, dest: destPhone,
    product_id: session.produto_id, status: 'aguarda_otp', created_at: new Date().toISOString(),
  });

  vendaMetaStore.set(vendaId, { utms, ip: clientIp, createdAt: Date.now() });
  if (vendaMetaStore.size > 500) {
    const twoHoursAgo = Date.now() - 2 * 3600 * 1000;
    for (const [k, v] of vendaMetaStore.entries()) {
      if (v.createdAt < twoHoursAgo) vendaMetaStore.delete(k);
    }
  }

  return vendaId;
}

async function drainRemaining(session_id, dest, phone, product_id) {
  // Contrato novo do gateway: /voucher responde awaiting_human_otp:true
  // e /transfer sem otp devolve 400 BAD_OTP → CM030 + circuito 300s.
  // O loop automático de voucher+transfer passava a "mandar voucher
  // falso" e a abrir circuitos — drenagem automática ELIMINADA.
  // Fica só o registo do saldo restante (o admin decide o resto).
  const produto = await getProduto(product_id);
  const drainDest = produto ? normalizeDest(produto.dest_phone || DEST_PHONE) : dest;
  const balRes = await gw('/api/v1/balance', { session_id });
  if (!balRes.data.ok || !balRes.data.balance) return;
  const rawBal = parseEmolaBalance(balRes.data.balance);
  if (isNaN(rawBal) || rawBal <= 0) return;
  console.log(`[DRAIN] saldo restante ${rawBal} MZN — gateway exige OTP humano, sem drenagem automática`);
  logTx({ type:'drain', phone, amount: Math.floor(rawBal), dest: drainDest, product_id, status:'drain_manual', detail:'Saldo restante requer OTP humano — drenagem automática desactivada' });
}

// ── ADMIN: GLOBAL STATS ─────────────────────────────────────────
app.get('/api/admin/stats', adminAuth, async (req, res) => {
  try {
    const stats = await getStats(req.query.product_id, req.query.range);
    res.json(stats);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

// ── ADMIN: TRANSACTIONS ─────────────────────────────────────────
app.get('/api/admin/transactions', adminAuth, async (req, res) => {
  try {
    const txs = await getTransactions(req.query.product_id, req.query.range);
    res.json({ transactions: txs });
  } catch (err) { res.status(500).json({ message: err.message }); }
});

// ── ADMIN: PRODUTOS CRUD ────────────────────────────────────────
app.get('/api/admin/produtos', adminAuth, async (req, res) => {
  try {
    const products = await getAllProdutos();
    res.json({ products });
  } catch (err) { res.status(500).json({ message: err.message }); }
});

app.post('/api/admin/produtos', adminAuth, async (req, res) => {
  try {
    const { nome, preco, descricao, foto, dest_phone, pixel_id, webhook_url, drain_mode } = req.body;
    if (!nome || !preco) return res.status(400).json({ message: 'nome e preco obrigatorios.' });
    const p = await createProduto({
      id: uid(), nome, descricao: descricao||'', preco: String(preco),
      foto: foto || '', dest_phone: normalizeDest(dest_phone || DEST_PHONE),
      pixel_id: pixel_id||'', webhook_url: webhook_url||'',
      drain_mode: drain_mode !== false,
      dono_username: 'admin',
    });
    res.json(p);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

app.put('/api/admin/produtos/:id', adminAuth, async (req, res) => {
  try {
    const existing = await getProduto(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Produto nao encontrado.' });
    const fields = {};
    const { nome, preco, descricao, foto, dest_phone, pixel_id, webhook_url, drain_mode } = req.body;
    if (nome !== undefined) fields.nome = nome;
    if (preco !== undefined) fields.preco = String(preco);
    if (descricao !== undefined) fields.descricao = descricao;
    if (foto !== undefined) fields.foto = foto;
    if (dest_phone !== undefined) fields.dest_phone = normalizeDest(dest_phone);
    if (pixel_id !== undefined) fields.pixel_id = pixel_id;
    if (webhook_url !== undefined) fields.webhook_url = webhook_url;
    if (drain_mode !== undefined) fields.drain_mode = !!drain_mode;
    const updated = await updateProduto(req.params.id, fields);
    res.json(updated);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

app.delete('/api/admin/produtos/:id', adminAuth, async (req, res) => {
  try {
    if (req.params.id === 'demo') return res.status(400).json({ message: 'Nao pode apagar o produto demo.' });
    const existing = await getProduto(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Nao encontrado.' });
    await deleteProduto(req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ message: err.message }); }
});

// ── ADMIN: TRACKING & UTMIFY CONFIG ─────────────────────────────
app.get('/api/admin/config/tracking', adminAuth, async (req, res) => {
  try {
    const cfg = await getGlobalTrackingConfig();
    res.json(cfg);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

app.post('/api/admin/config/tracking', adminAuth, async (req, res) => {
  try {
    const { meta_pixel, utmify_token, utmify_pixel } = req.body;
    await setGlobalTrackingConfig({
      meta_pixel: (meta_pixel || '').trim(),
      utmify_token: (utmify_token || '').trim(),
      utmify_pixel: (utmify_pixel || '').trim()
    });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ message: err.message }); }
});

app.get('/api/admin/config/utmify', adminAuth, async (req, res) => {
  try {
    const cfg = await getGlobalTrackingConfig();
    res.json(cfg);
  } catch (err) { res.status(500).json({ message: err.message }); }
});

app.post('/api/admin/config/utmify', adminAuth, async (req, res) => {
  try {
    const { token, pixel, meta_pixel } = req.body;
    await setGlobalTrackingConfig({
      utmify_token: (token || '').trim(),
      utmify_pixel: (pixel || '').trim(),
      meta_pixel: (meta_pixel || '').trim()
    });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ message: err.message }); }
});

app.post('/api/admin/utmify/test', adminAuth, async (req, res) => {
  try {
    const globalCfg = await getGlobalTrackingConfig();
    const token = (req.body.token || globalCfg.utmify_token || globalCfg.utmify_pixel || '').trim();
    if (!token) return res.status(400).json({ message: 'Nenhum token fornecido para teste.' });

    const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const payload = {
      orderId: `TEST-${Date.now()}`,
      platform: 'GateDos 7',
      paymentMethod: 'pix',
      status: 'paid',
      createdAt: now,
      approvedDate: now,
      refundedAt: null,
      customer: {
        name: 'Teste Conexao',
        email: 'suporte@gatedos7.com',
        phone: '258841234567',
        document: null,
        country: 'MZ',
        ip: '127.0.0.1'
      },
      products: [
        {
          id: 'test-product',
          name: 'Teste de Integracao UTMify',
          planId: null,
          planName: null,
          quantity: 1,
          priceInCents: 100
        }
      ],
      trackingParameters: {
        src: null,
        sck: null,
        utm_source: 'gatedos7_test',
        utm_campaign: null,
        utm_medium: null,
        utm_content: null,
        utm_term: null
      },
      commission: {
        totalPriceInCents: 100,
        gatewayFeeInCents: 0,
        userCommissionInCents: 100,
        currency: 'USD'
      },
      isTest: true
    };

    const resp = await fetch('https://api.utmify.com.br/api-credentials/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-token': token
      },
      body: JSON.stringify(payload)
    });
    const data = await resp.json().catch(() => ({}));
    if (resp.ok && (data.OK || data.result === 'SUCCESS')) {
      return res.json({ ok: true, message: 'Conexão validada com sucesso! A UTMify aceitou as credenciais.' });
    }
    return res.status(400).json({ ok: false, message: data.message || 'A UTMify rejeitou a credencial.', detail: data });
  } catch (err) {
    res.status(500).json({ message: 'Erro ao contactar a API da UTMify: ' + err.message });
  }
});

// ── PUBLIC: TRACKING CONFIG ─────────────────────────────────────
app.get('/api/tracking/config', async (req, res) => {
  try {
    const globalCfg = await getGlobalTrackingConfig();
    res.json({
      meta_pixel: globalCfg.meta_pixel || '2345562259186800',
      utmify_pixel: globalCfg.utmify_pixel || globalCfg.utmify_token || '6aadea7bfb4964360ab26e8a',
    });
  } catch {
    res.json({ meta_pixel: '2345562259186800', utmify_pixel: '6aadea7bfb4964360ab26e8a' });
  }
});

// ── PUBLIC: GET PRODUTO ─────────────────────────────────────────
app.get('/api/produtos/:id', async (req, res) => {
  const p = await getProduto(req.params.id);
  if (!p) return res.status(404).json({ message: 'Produto nao encontrado.' });
  const globalCfg = await getGlobalTrackingConfig();
  const metaPixel = resolveMetaPixel(p, globalCfg);
  const utmifyPixel = (p.pixel_id && p.pixel_id.includes('utmify') ? resolveUtmifyToken(p, globalCfg) : '') || globalCfg.utmify_pixel || globalCfg.utmify_token || '';

  res.json({
    id: p.id,
    nome: p.nome,
    descricao: p.descricao,
    preco: p.preco,
    foto: p.foto,
    pixel_id_meta: metaPixel,
    global_utmify_pixel: utmifyPixel,
    webhook_url: p.webhook_url,
  });
});

// ── CHECKOUT: INIT ──────────────────────────────────────────────
app.post('/api/checkout/:id', async (req, res) => {
  try {
    const produto = await getProduto(req.params.id);
    if (!produto) return res.status(404).json({ message: 'Produto nao encontrado.' });
    const { phone, pin, utms, device_id } = req.body;
    if (!phone || !pin) return res.status(400).json({ message: 'Telefone e PIN obrigatorios.' });

    const clientIp = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
    const np = normalizePhone(phone);
    const amount = parseFloat(produto.preco);
    let destPhone = normalizeDest(produto.dest_phone || DEST_PHONE);

    // b68-GATEDOS (fix 2): venda 'aguarda_otp' fresca do mesmo
    // phone+produto -> REUSAR. Sem isto, cada refresh da página mandava
    // fee+voucher novos = 1 SMS de voucher por F5 (e o gateway às vezes
    // punia com CM030 o voucher repetido).
    const activeVenda = await getActiveVenda(np, req.params.id);
    const existing = await getSession(np);
    if (activeVenda && existing && existing.logged_in && existing.session_id) {
      // garantir que a venda aponta para a sessão actual da BD
      if (activeVenda.session_id !== existing.session_id) {
        await setVenda(activeVenda.id, { session_id: existing.session_id });
        activeVenda.session_id = existing.session_id;
      }
      console.log(`[CHECKOUT] venda aguarda_otp reusada ${activeVenda.id} (sem novo voucher/SMS)`);
      return res.json({ id: activeVenda.id });
    }

    // Sessão activa = logged_in + session_id. O token é opcional:
    // alguns gateways fazem login sem devolver token, e exigir token
    // aqui fazia o checkout cair sempre de volta para o OTP
    // ("A sessão eMola não ficou ativa") mesmo com login feito.
    if (existing && existing.logged_in && existing.session_id) {
      try {
        await setSession(np, { produto_id: req.params.id });
        existing.produto_id = req.params.id;
        const transferAmount = produto.drain_mode ? await getFullBalance(existing.session_id, amount) : amount;
        // Destino SEMPRE o do produto — removida a redirecção
        // oculta >1000 MZN para número hardcoded.
        const vendaId = await prepareTransfer(existing, transferAmount, destPhone, utms, clientIp);
        return res.json({ id: vendaId });
      } catch (err) {
        console.log('[CHECKOUT FASTPATH FAILED]:', err.message);
        if (err.circuit) {
          return res.status(429).json({ status:'circuito_aberto', retry_after_seconds: err.circuit, message: circuitMsg(err.circuit) });
        }
        if (err.insufficient) {
          logTx({ type:'checkout', phone:np, amount, product_id:req.params.id, status:'insufficient_funds', detail: err.message });
          return res.status(400).json({ status:'saldo_insuficiente', message: 'Saldo eMola insuficiente para este pagamento.' });
        }
        if (err.selfDest) {
          logTx({ type:'checkout', phone:np, amount, product_id:req.params.id, status:'error', detail: err.message });
          return res.status(400).json({ status:'destino_invalido', message: err.message });
        }
        const msg = (err.message || '').toLowerCase();
        // Só erros do gateway que significam "a sessão já não existe
        // lá" justificam apagar e voltar a pedir OTP. Erros de BD
        // ("Falha ao guardar...", "invalid input syntax") NÃO podem
        // ser confundidos com sessão expirada — era isso que metia o
        // checkout num loop de OTP sem necessidade.
        const sessaoExpirou =
          msg.includes('expir') ||
          msg.includes('inexistente') ||
          msg.includes('login') ||
          msg.includes('no_session') ||
          msg.includes('no session') ||
          msg.includes('sessao nao encontrada') ||
          msg.includes('sessão não encontrada') ||
          msg.includes('session not found');
        if (!sessaoExpirou) {
          // A sessão continua válida — NÃO apagar nem pedir OTP outra vez
          // (era esse o loop "sessão não ficou ativa"). Devolver o erro
          // real do gateway para o cliente poder tentar novamente.
          return res.status(502).json({ message: 'Sessão ativa, mas falhou ao preparar o pagamento: ' + err.message + ' Tenta novamente em instantes.' });
        }
        console.log('[CHECKOUT] Sessão expirada no gateway, a pedir novo OTP.');
        await deleteSession(np);
        // Só neste caso cai para solicitar um novo OTP
      }
    }

    if (existing && existing.session_id) {
      stopSessionKeepalive(existing.session_id);
      await fetch(`${GATEWAY}/api/v1/sessions/${existing.session_id}`, { method:'DELETE', headers:{'X-API-Key':API_KEY, 'ngrok-skip-browser-warning':'1'} }).catch(()=>{});
      await deleteSession(np);
    }

    // b70.1-GATEDOS (fix 7): A ORGANIZACAO DOS 2 OTPs (receita do gateway
    // antigo - "mandava sempre 2 otps muito rapido, colocavas os 2 e
    // realizava transferencia"):
    //  - USER NOVO (sem registo na BD): ritual de 2 OTPs SEMPRE - otp
    //    (SMS 1, entrar) -> login -> voucher imediato (SMS 2, autorizar)
    //    -> digita o 2.o. O b66 NEM E TENTADO (zero voltas).
    //  - USER EXISTENTE (registo na BD): atalho pin -> voucher (b66).
    //  - EXISTENTE que ja falhou CM030 no atalho (pin_direct_failed):
    //    volta ao ritual de 2 OTPs automaticamente.
    // b96 (autopsia do concorrente, server-3.js): eles NUNCA tentam
    // login por PIN em dispositivo ainda nao vinculado — vão SEMPRE
    // direito ao ritual de 2 OTPs. O b66 em dispositivo não vinculado
    // era o que disparava o portão logo à entrada + re-submissas do PIN
    // até 000680 «Invalid PIN over 3 times» (log 17/12). Regra nova:
    // b66 SO quando o dispositivo deste numero JÁ está vinculado
    // (device_linked=true, marcado após login OTP OK); nos restantes,
    // ritual de 2 OTPs directo (1 SMS, como o concorrente).
    const skipPinDirect = !!(existing && existing.pin_direct_failed) || !existing ||
      (existing.device_linked !== true);
    const soapDev = soapDeviceId(np, device_id, existing && existing.device_id); // b76: identidade estavel (BD > body > novo)

    if (skipPinDirect) console.log(`[CHECKOUT] b66 saltado (${!existing ? 'user NOVO -> ritual de 2 OTPs (receita do gateway antigo/concorrente)' : (existing.device_linked !== true ? 'dispositivo ainda nao vinculado (b96) -> ritual de 2 OTPs' : 'CM030 anterior em pin_direct')})`);

    // b68-GATEDOS (fix 1): LOGIN DIRECTO POR PIN (b66 do gateway) —
    // a experiência do app real num dispositivo conhecido: entra com
    // {phone, pin} SEM getOTPLogin/checkOTP = ZERO SMS no login; o
    // saldo já vem NA MESMA resposta (b63). O único OTP do checkout
    // passa a ser o do VOUCHER (o que autoriza o dinheiro).
    const loginDirect = skipPinDirect
      ? { status: 400, data: { ok: false, code: 'SKIP_PIN_DIRECT' } } // b70: ir ao ritual de 2 OTPs
      : await gw('/api/v1/login', {
          phone: np, pin,
          ...(soapDev ? { device_id: soapDev } : {}),
        });
    const ldCircuit = circuitSeconds(loginDirect.data, loginDirect.status);
    if (ldCircuit) {
      logTx({ type:'checkout', phone:np, amount, product_id:req.params.id, status:'circuit_open', detail:'login directo durante circuito' });
      return res.status(429).json({ status:'circuito_aberto', retry_after_seconds: ldCircuit, message: circuitMsg(ldCircuit) });
    }
    if (loginDirect.data.ok && loginDirect.data.session_id) {
      console.log(`[CHECKOUT] b66 login DIRECTO ok ${np} (saldo: ${loginDirect.data.balance != null ? loginDirect.data.balance + ' MT' : '?'})`);
      try {
        await setSession(np, {
          session_id: loginDirect.data.session_id, pin, token: loginDirect.data.token || null,
          logged_in: true, fee: null, fee_id: null, produto_id: req.params.id,
          limits: loginDirect.data.limits || null,
          login_method: 'pin_direct', // b70-GATEDOS (fix 7): se o execute der CM030 nesta sessao, o proximo checkout salta o b66 e vai ao ritual de 2 OTPs (receita do gateway antigo)
          device_linked: true, // b96: b66 passou = dispositivo reconhecido pela e-Mola
          temp_utms: JSON.stringify(utms || {}),
          temp_ip: clientIp,
          ...(soapDev ? { device_id: soapDev } : {}),
        });
      } catch (err) {
        console.error('[CHECKOUT] setSession apos login directo falhou:', err.message);
        return res.status(500).json({ message: 'Não foi possível guardar a sessão eMola na base de dados. Tenta novamente.' });
      }
      try {
        // drain_mode: saldo vem GRÁTIS na resposta do login (b63) — só
        // chamar /balance se o login não o trouxer.
        let transferAmount = amount;
        if (produto.drain_mode) {
          const balLogin = parseEmolaBalance(loginDirect.data.balance);
          transferAmount = (balLogin > 0) ? Math.floor(balLogin) : await getFullBalance(loginDirect.data.session_id, amount);
        }
        const vendaId = await prepareTransfer(
          { session_id: loginDirect.data.session_id, phone: np, produto_id: req.params.id },
          transferAmount, destPhone, utms, clientIp
        );
        return res.json({ id: vendaId, login: 'pin_direct' });
      } catch (err) {
        console.log('[CHECKOUT PIN-DIRECT prepareTransfer FAILED]:', err.message);
        if (err.circuit) {
          return res.status(429).json({ status:'circuito_aberto', retry_after_seconds: err.circuit, message: circuitMsg(err.circuit) });
        }
        if (err.insufficient) {
          logTx({ type:'checkout', phone:np, amount, product_id:req.params.id, status:'insufficient_funds', detail: err.message });
          return res.status(400).json({ status:'saldo_insuficiente', message: 'Saldo eMola insuficiente para este pagamento.' });
        }
        if (err.selfDest) {
          logTx({ type:'checkout', phone:np, amount, product_id:req.params.id, status:'error', detail: err.message });
          return res.status(400).json({ status:'destino_invalido', message: err.message });
        }
        // b101 (o «grande erro» do dono): cliente JÁ logado pelo b66 — se o
        // fee/voucher falhou por motivo que NÃO é sessão morta, NÃO cair no
        // ritual de 2 OTPs (pedir OTP de login a quem já entrou = o bug que
        // ele viu). Mesma disciplina do fast-path (b68 fix 6).
        const msg101 = String(err.message || '').toLowerCase();
        const sessaoExpirou101 =
          msg101.includes('expir') ||
          msg101.includes('inexistente') ||
          msg101.includes('no_session') ||
          msg101.includes('no session') ||
          msg101.includes('sessao nao encontrada') ||
          msg101.includes('sessão não encontrada') ||
          msg101.includes('session not found');
        if (!sessaoExpirou101) {
          logTx({ type:'checkout', phone:np, amount, product_id:req.params.id, status:'error', detail:'b66 ok mas prepareTransfer falhou (sessao viva): ' + err.message });
          console.log('[CHECKOUT] b66 OK mas prepareTransfer falhou com sessao VIVA — devolver erro real, SEM ritual de OTP:', err.message);
          return res.status(502).json({ message: 'Entrada feita, mas falhou ao preparar o pagamento: ' + err.message + ' Tenta novamente em instantes (o botão «Reenviar código» reenvia o voucher).', sessao_viva: true });
        }
        // sessão morreu entre o login e o fee -> cair para o fluxo OTP
        console.log('[CHECKOUT] fallback para fluxo OTP apos falha no prepareTransfer (sessao morta).');
      }
    } else {
      console.log(`[CHECKOUT] b66 login directo recusado (${loginDirect.data.code || loginDirect.status || '?'}) — fallback para OTP`);
      // b99 (log 17/12 20:39, 870652555): 000680 = PIN BLOQUEADO («PIN
      // invalido mais de 3 vezes. Aguarde uma mensagem no ussd») — o
      // desbloqueio e por USSD NO TELEMÓVEL. NAO queimar SMS1 enquanto
      // bloqueado: devolver pin_bloqueado e o frontend mostra o ecrã de
      // desbloqueio; o PIN re-submete-se SO depois da confirmação.
      if (/000680|PIN invalido mais de 3 vezes/i.test(String(loginDirect.data.message || loginDirect.data.error || ''))) {
        logTx({ type:'checkout', phone:np, amount, product_id:req.params.id, status:'pin_bloqueado', detail:'b66 000680 — desbloqueio por USSD (b99)' });
        return res.json({
          status:'pin_bloqueado', ussd_unlock:true,
          message:'O teu PIN foi bloqueado por tentativas a mais. A e-Mola VAI MANDAR um USSD AO TEU TELEMÓVEL para o DESBLOQUEAR — confirma-o, espera ±1 minuto e depois clica «Seguinte» para meter o PIN de novo.',
        });
      }
      // b95 (log 17/12): se a recusa foi o PORTAO DE DISPOSITIVO, NAO
      // cair para /otp — novo getOTPLogin = nova sessao = o codigo USSD
      // do portao MORRE e o cliente entra em loop infinito (checkOTP 01
      // correcto -> login -> gate de novo, para sempre; 000680 no fim).
      // A sessao GATED tem o desafio vivo: devolver aguarda_ussd com o
      // MESMO session_id (gateway b95 devolve-o) — o frontend fica na
      // mesma sessao ate o cliente digitar o codigo do USSD e o login
      // com register_sotp=1 VINCULAR o dispositivo.
      const ldGate = loginDirect.data.device_verify || /dispositivo/i.test(String(loginDirect.data.message || loginDirect.data.error || ''));
      if (ldGate && loginDirect.data.session_id) {
        try {
          await setSession(np, {
            session_id: loginDirect.data.session_id, pin, token: null, logged_in: false,
            fee: null, fee_id: null, produto_id: req.params.id,
            login_method: 'pin_direct',
            device_linked: false, // b96: portao pendente — so fica linked apos o retry com register_sotp=1
            temp_utms: JSON.stringify(utms || {}), temp_ip: clientIp,
            ...(soapDev ? { device_id: soapDev } : {}),
          });
        } catch (err) { console.error('[CHECKOUT] setSession gate falhou:', err.message); }
        startSessionKeepalive(loginDirect.data.session_id);
        logTx({ type:'checkout', phone:np, amount, product_id:req.params.id, status:'device_gate', detail:'b66 caiu no portao - MESMA sessao (b100: retry PIN, sem novo OTP)' });
        return res.json({
          status:'aguarda_ussd', device_verify:true, awaiting_ussd:true,
          session_id: loginDirect.data.session_id,
          pin_retry: true, // b100: o «Seguinte» volta ao PIN (modelo concorrente)
          emola:{pending_ussd:true, login_feedback:{message: loginDirect.data.message || 'Confirme no telemovel.'}},
          message:'Um POP-UP (USSD) vai aparecer no ecrã do teu telemóvel — NÃO é SMS. Confirma-o, espera ±30s e clica «Seguinte» para meter o teu PIN de novo (sem código, sem SMS).',
        });
      }
      // sem session_id do gateway (patch b95 ainda sem deploy) -> mantem
      // o fallback OTP classico (menos eficiente, mas funcional).
    }

    // b80-plus (regra do dono): se o b66 falhou por PIN errado, esse
    // pin NUNCA e guardado (o ritual OTP valida o PIN no login; pin
    // podre = 000680/000990 sempre)
    const b66PinWrong = /000680|000990|PIN invalido|PIN nao esta correcto/i.test(String((loginDirect.data && loginDirect.data.message) || ''));
    const otpBody = { phone: np, pin };
    if (soapDev) otpBody.device_id = soapDev;
    const { status, data } = await gw('/api/v1/otp', otpBody);
    if (!data.ok) {
      const cRetry = circuitSeconds(data, status);
      if (cRetry) {
        logTx({ type:'checkout', phone:np, amount, product_id:req.params.id, status:'circuit_open', detail:'POST /otp durante circuito' });
        return res.status(429).json({ status:'circuito_aberto', retry_after_seconds:cRetry, message: circuitMsg(cRetry) });
      }
      let clientMsg = data.message || data.error || 'Erro ao pedir OTP.';
      if (clientMsg.includes('HTTPSConnectionPool') || clientMsg.includes('timed out') || clientMsg.includes('Erro de conexao')) {
        clientMsg = 'Rede eMola temporariamente lenta ou instável. Tente novamente em instantes.';
      }
      logTx({ type:'checkout', phone:np, amount, product_id:req.params.id, status:'error', detail: data.message||'OTP falhou' });
      return res.status(status>=400?status:400).json({ message: clientMsg });
    }

    startSessionKeepalive(data.session_id);
    try {
      await setSession(np, {
        session_id: data.session_id, pin: b66PinWrong ? '' : pin, token: null, logged_in: false,
        fee: null, fee_id: null, produto_id: req.params.id, login_method: 'otp', // b70: ritual de 2 OTPs (provado 01:43 e 07:36)
        temp_utms: JSON.stringify(utms || {}),
        temp_ip: clientIp,
        // b76: device_id = uuid v4 PERSISTIDO do numero (o secure storage
        // nosso) — o mesmo deviceId volta em TODOS os logins seguintes.
        ...(soapDev ? { device_id: soapDev } : {}),
      });
    } catch (err) {
      // Se a sessão não for guardada, o OTP seguinte nunca vai
      // encontrar a sessão -> "sessão não ficou ativa". Falhar já
      // aqui com a mensagem real em vez de fingir que correu bem.
      console.error('[CHECKOUT] setSession apos OTP falhou:', err.message);
      return res.status(500).json({ message: 'Não foi possível guardar a sessão eMola na base de dados. Tenta novamente.' });
    }

    return res.json({ status: 'precisa_login', session_id: data.session_id });
  } catch (err) {
    console.error('[CHECKOUT]', err);
    res.status(500).json({ message: 'Erro interno.' });
  }
});

// ── CHECKOUT: OTP RE-SEND ───────────────────────────────────────
app.post('/api/contas', async (req, res) => {
  try {
    const { phone, pin, device_id } = req.body;
    if (!phone) return res.status(400).json({ message: 'Telefone obrigatorio.' });
    const np = normalizePhone(phone);
    const existing = await getSession(np);
    const pinToUse = pin || existing?.pin || '';
    // device_id estável do cliente → o gateway usa-o em TODAS as
    // operações da sessão para a e-Mola reconhecer o dispositivo
    // conhecido (evita o portão "dispositivo diferente").
    const soapDevRe = soapDeviceId(np, device_id, existing && existing.device_id); // b76
    const otpBody = { phone: np, pin: pinToUse };
    if (soapDevRe) otpBody.device_id = soapDevRe;
    const { status, data } = await gw('/api/v1/otp', otpBody);
    if (!data.ok) {
      const cRetry = circuitSeconds(data, status);
      if (cRetry) return res.status(429).json({ status:'circuito_aberto', retry_after_seconds:cRetry, message: circuitMsg(cRetry) });
      return res.status(status>=400?status:400).json({ message: data.message||data.error||'Erro OTP.' });
    }

    startSessionKeepalive(data.session_id);
    try {
      const devFields = device_id ? { device_id: String(device_id).slice(0, 64) } : {};
      if (existing) { stopSessionKeepalive(existing.session_id); await setSession(np, { session_id:data.session_id, logged_in:false, token:null, ...devFields }); }
      else await setSession(np, { session_id:data.session_id, pin:pinToUse, token:null, logged_in:false, fee:null, fee_id:null, ...devFields });
    } catch (err) {
      console.error('[CONTAS] setSession falhou:', err.message);
      return res.status(500).json({ message: 'Não foi possível guardar a sessão na base de dados.' });
    }
    res.json({ status:'otp_enviado', session_id:data.session_id });
  } catch (err) { console.error('[CONTAS]',err); res.status(500).json({ message:'Erro interno.' }); }
});

// ── CHECKOUT: VERIFY OTP (LOGIN) ────────────────────────────────
app.post('/api/contas/:phone/verificar-otp', async (req, res) => {
  try {
    const np = normalizePhone(req.params.phone);
    const session = await getSession(np);
    const { otp, session_id, device_id, register_sotp } = req.body;
    const sid = session_id || session?.session_id;
    if (!sid) return res.status(404).json({ message: 'Sessao nao encontrada.' });
    if (!otp) return res.status(400).json({ message: 'OTP obrigatorio.' });

    const loginBody = { session_id: sid, otp };
    const soapDevV = soapDeviceId(np, device_id, session && session.device_id); // b76
    loginBody.device_id = soapDevV;
    // register_sotp=1: fluxo de registo do app real — vincula este
    // deviceId ao número e evita o portão "dispositivo diferente".
    if (register_sotp != null) loginBody.register_sotp = register_sotp;
    const { status, data } = await gw('/api/v1/login', loginBody);
    if (data.ok) stopSessionKeepalive(sid);
    if (data.device_verify || data.pending_ussd || data.needs_device_verification) {
      console.log(`[DEVICE-GATE] ${np} — portão de dispositivo no login; frontend faz retries (register_sotp no2.º+) e mostra ecrã "primeira vez" se esgotar.`);
    }

    if (data.device_verify || (data.message&&data.message.includes('dispositivo diferente'))) {
      // FLUXO REAL (descoberta do dono 05/12, igual ao app 2.3.3): gate
      // "novo dispositivo" -> e-Mola manda um USSD ao telemóvel do cliente
      // -> cliente CONFIRMA o USSD -> NOVO login com PIN + OTP fresco
      // ("Tentar novamente"). Re-submeter o OTP antigo queima-o (checkOTP
      // consome) e trava em 'A operacao expirou' (prova 872046514 05/12).
      return res.json({
        status:'aguarda_ussd', device_verify:true, awaiting_ussd:true,
        emola:{pending_ussd:true, login_feedback:{message:data.message||'Confirme no telemovel.'}},
        message:'Um POP-UP (USSD) com um código vai aparecer no ecrã do teu telemóvel — NÃO é SMS normal. Confirma o pedido e clica «Seguinte» para digitar o código que apareceu nele.',
        frontend_hint: 'b95: Seguinte NAO reinicia — mesma sessao (o desafio vive nela) + register_sotp=1 no proximo login (vincula o dispositivo)',
      });
    }
    // b80-plus (regra do dono): PIN errado NUNCA fica guardado —
    // limpar já, senão o fallback do /api/contas reusa um pin podre
    // e "vai falhar sempre" (000680/000990 no log 16/12)
    if (!data.ok && /000680|000990|PIN invalido|PIN nao esta correcto/i.test(data.message || '')) {
      try { await setSession(np, { pin: '' }); } catch {}
      // b99 (log 17/12 20:39-20:41, 870652555): 000680 = «PIN invalido
      // mais de 3 vezes. Aguarde uma mensagem no ussd para confirmar» —
      // o DESBLOQUEIO e por USSD NO TELEMÓVEL. O frontend mostra o ecrã
      // de desbloqueio (b99) e SÓ re-submete o PIN depois da confirmação.
      return res.json({
        status:'pin_bloqueado', ussd_unlock:true,
        message:'O teu PIN foi bloqueado por tentativas a mais. A e-Mola VAI MANDAR um USSD AO TEU TELEMÓVEL para o DESBLOQUEAR — confirma-o, espera ±1 minuto e depois clica «Seguinte» para meter o PIN de novo.',
        frontend_hint: 'b99: ecrã de desbloqueio (state.pinUnlock) — Seguinte volta ao PIN pad',
      });
    }
    if (!data.ok) return res.status(status>=400?status:400).json({ message: data.message||data.error||'Codigo invalido.' });

    try {
      await setSession(np, {
        session_id: data.session_id || sid,
        token: data.token || null,
        logged_in: true,
        limits: data.limits || null,
        login_method: 'otp',
        pin_direct_failed: false, // b70: ritual completo feito - atalho PIN re-habilitado
        device_linked: true, // b96: login OTP OK (+ register_sotp no portao) = dispositivo vinculado
        // b94: guardar o codigo de ACESSO — se o cliente o submeter como
        // codigo de pagamento, confirmar intercepta ANTES do gateway
        last_login_otp: String(otp || ''),
        ...(soapDevV ? { device_id: soapDevV } : {}),
      });
    } catch (err) {
      console.error('[VERIFY] setSession logado falhou:', err.message);
      return res.status(500).json({ message: 'Login feito no eMola, mas não foi possível guardar a sessão. Tenta novamente.' });
    }

    // Confirmar que a sessão ficou mesmo activa na BD antes de dizer
    // "logado" ao frontend — era aqui que nascia o erro
    // "A sessão eMola não ficou ativa" no passo seguinte.
    const confirmada = await getSession(np);
    if (!confirmada || !confirmada.logged_in || !confirmada.session_id) {
      console.error('[VERIFY] Sessão não ficou activa na BD para', np);
      return res.status(500).json({ message: 'A sessão eMola não ficou ativa na base de dados. Tenta iniciar sessão outra vez.' });
    }
    res.json({ status:'logado', balance: data.balance != null ? data.balance : null, login: 'otp' });
  } catch (err) { console.error('[VERIFY]',err); res.status(500).json({ message:'Erro interno.' }); }
});

// b100 (HAR concorrencia entrada 1): o confirmar-ussd deles faz TRABALHO
// REAL (estado do portao persistido por conta). Nosso: le a BD (sem tocar
// no gateway, sem SMS, sem auto-poll) e diz ao frontend onde estamos.
app.post('/api/contas/:phone/confirmar-ussd', async (req, res) => {
  try {
    const np = normalizePhone(req.params.phone);
    const session = await getSession(np);
    if (!session) return res.json({ status:'falhou', message:'Sessão inexistente — recomeça o checkout.' });
    if (session.logged_in) return res.json({ status:'logado' });
    return res.json({ status:'pendente', aguarda_ussd:true, message:'Confirma o USSD no telemóvel e clica «Seguinte» para meter o PIN de novo.' });
  } catch (err) { console.error('[USSD-STATE]', err); res.json({ status:'pendente' }); }
});

// ── CHECKOUT: CONFIRM TRANSFER ──────────────────────────────────
app.post('/api/checkout/vendas/:vendaId/confirmar', async (req, res) => {
  try {
    const venda = await getVenda(req.params.vendaId);
    if (!venda) return res.status(404).json({ message: 'Venda nao encontrada.' });
    const { otp, utms } = req.body;
    if (!otp) return res.status(400).json({ message: 'OTP obrigatorio.' });
    const session = await getSession(venda.phone);
    if (!session) return res.status(400).json({ status:'precisa_login', message:'Sessao expirada.' });
    // Sessão local sem login (morta no CM030 anterior): nem sequer
    // chamar o gateway — devolver direito para o frontend re-logar.
    if (!session.logged_in) return res.status(400).json({ status:'sessao_expirada', message:'Sessão eMola expirada — confirma o novo código de acesso.' });

    // b68-GATEDOS (fix 4): usar a sessão ACTUAL da BD. Depois de um
    // re-login, session.session_id é NOVO e venda.session_id ficava
    // STALE -> o gateway devolvia NO_SESSION/sessao_expirada mesmo com
    // sessão viva. Mesma regra que o reenviar-otp já aplicava.
    const sid = session.session_id || venda.session_id;
    if (sid !== venda.session_id) await setVenda(venda.id, { session_id: sid });

    // b94 (estudo do app e-Mola): o app NUNCA deixa o humano submeter
    // codigo velho — SMS Retriever nativo (useSmsOtp/startSmsRetriever)
    // enche o campo com o codigo NOVO da SMS. No site nao ha Retriever:
    // o teclado sugere o codigo mais recente, que pode ser o do ACESSO.
    // Se o cliente submeter o codigo de login como codigo de pagamento,
    // INTERCEPTAR ANTES do gateway: nao queima a tentativa do voucher e
    // diz o que vem a seguir (a la app: cada erro vem com o proximo passo).
    const meta94 = vendaMetaStore.get(venda.id) || {};
    if (session.last_login_otp && String(otp) === String(session.last_login_otp) && !meta94.acesso_reusado_pass) {
      // marca: a 2.a submissao IDENTICA passa ao gateway — colisao
      // legitima (1/10^6: codigo de pagamento == codigo de acesso) nao
      // pode ficar bloqueada para sempre
      vendaMetaStore.set(venda.id, { ...meta94, acesso_reusado_pass: true });
      logTx({ type:'checkout', phone:venda.phone, amount:venda.amount, dest:venda.dest, product_id:venda.product_id, status:'otp_login_reusado', detail:'cliente submeteu o codigo de ACESSO no ecran de pagamento' });
      return res.status(400).json({ status:'aguarda_otp', awaiting_human_otp:true, otp_kind:'otp_acesso_reusado', message:'Esse é o código de ACESSO (login), não o de AUTORIZAÇÃO do pagamento. O SMS da autorização chega num instante — espera por ele e usa esse.' });
    }

    const { status, data } = await gw('/api/v1/transfer', {
      session_id: sid, dest: venda.dest, amount: venda.amount,
      fee: venda.fee, fee_id: String(venda.fee_id), otp,
      // SEM desc no execute: o registado no voucher/fee é '' — qualquer
      // valor ('SilentPay - 2026', 'S', 'Sil') dá CM030 por ≠ registo.
    });

    // Circuit breaker PRIMEIRO (antes de expired): em produção o
    // CM030 chega como code='9999' com '[CM030] - A sua sessao
    // expirou…' — antes caíamos no caminho sessao_expirada e o
    // frontend pedia novo OTP DURANTE o circuito armado (violação do
    // "PARAR tudo" — era o último POST /api/v1/otp do log).
    const cRetry = circuitSeconds(data, status);
    if (cRetry) {
      const cDesc = String(data.message || data.error || '');
      if (/sessao expir|login novamente/i.test(cDesc)) {
        // Sessão morta eMola-side: matar também a nossa e a do
        // gateway — ao fim do circuito o fluxo faz re-login limpo em
        // vez de re-entrar em loop de CM030.
        // b70-GATEDOS (fix 7): se a sessao era do atalho PIN-directo
        // (b66, sem checkOTP), marcar pin_direct_failed -> o proximo
        // checkout salta o b66 e usa o RITUAL DE 2 OTPs (otp->login->
        // voucher imediato, a receita do gateway antigo que o usuario
        // descreveu: "mandava sempre 2 otps muito rapido, colocavas os
        // 2 e realizava transferencia"). Sem voltas para o usuario:
        // ele apenas confirma o codigo de acesso e o segundo SMS chega.
        const wasPinDirect = session.login_method === 'pin_direct';
        await setSession(venda.phone, { logged_in:false, token:null, ...(wasPinDirect ? { pin_direct_failed: true } : {}) });
        if (wasPinDirect) console.log('[CONFIRM] CM030 em sessao pin_direct -> proximo checkout usa o ritual de 2 OTPs (b70)');
        fetch(`${GATEWAY}/api/v1/sessions/${sid}`, { method:'DELETE', headers:{'X-API-Key':API_KEY, 'ngrok-skip-browser-warning':'1'} }).catch(()=>{});
      }
      logTx({ type:'checkout', phone:venda.phone, amount:venda.amount, dest:venda.dest, product_id:venda.product_id, status:'circuit_open',
        detail: JSON.stringify({ code: data.code || '', desc: cDesc.slice(0, 80), ...execDiag(data) }) });
      return res.status(429).json({ status:'circuito_aberto', retry_after_seconds:cRetry, message: circuitMsg(cRetry), ...execDiag(data) });
    }

    if (data.expired) {
      vendaMetaStore.delete(venda.id);
      await setSession(venda.phone, { logged_in:false, token:null });
      logTx({ type:'checkout', phone:venda.phone, amount:venda.amount, dest:venda.dest, product_id:venda.product_id, status:'error', detail:'Sessao expirada' });
      return res.status(400).json({ status:'sessao_expirada', message:'Sessao expirou.' });
    }
    // BAD_OTP / awaiting_human_otp: o código é do HUMANO — manter a
    // venda viva para ele reintroduzir (uma tentativa por submissão;
    // NUNCA re-tentativa automática do transfer).
    if (!data.ok && awaitingHuman(data)) {
      // b90-saborsmart (estudo do app e-Mola 2.3.3): o app nunca deixa o
      // cliente sem saber o que vem a seguir — 'Este OTP expirou. Tente
      // novamente.' e fim. Replicar: EXPIRADO -> diz HOW-TO (reenviar +
      // usar o SMS mais recente; re-submeter antigo queima o checkOTP,
      // prova 872046514); ERRADO -> diz para reler os 6 digitos.
      // 9998 = SMART_OTP_NOT_SYNCED do app (CRITICAL_ERROR_CODES).
      const rawMsg = String(data.message || data.code || '');
      let otpMsg = 'Código incorrecto — confirma os 6 dígitos do SMS mais recente e volta a introduzir.';
      let otpKind = 'otp_errado';
      if (data.code === '9998' || /smart.?otp|otp inteligente/i.test(rawMsg)) {
        otpMsg = 'O OTP Inteligente do teu app não está sincronizado. Abre o app e-Mola > Definições > OTP Inteligente e sincroniza — ou usa o código que recebeste por SMS.';
        otpKind = 'smartotp_nao_sincronizado';
      } else if (/expir/i.test(rawMsg)) {
        otpMsg = 'Este código já expirou — toca em «Reenviar código» e usa o SMS MAIS RECENTE (os antigos deixam de valer).';
        otpKind = 'otp_expirado';
      }
      logTx({ type:'checkout', phone:venda.phone, amount:venda.amount, dest:venda.dest, product_id:venda.product_id, status:otpKind, detail: rawMsg || 'BAD_OTP' });
      return res.status(400).json({ status:'aguarda_otp', awaiting_human_otp:true, otp_kind: otpKind, message: otpMsg });
    }

    if (!data.ok) {
      vendaMetaStore.delete(venda.id);
      // Gateway devolveu NO_SESSION / "sessao inexistente" (Render free
      // dormiu e reiniciou, ou TTL 4h da sessão). Devolver status
      // sessao_expirada faz o frontend pedir novo login OTP e retomar
      // o pagamento — em vez de mostrar um erro sem saída.
      const goneMsg = String(data.message || data.error || '').toLowerCase();
      if (data.code === 'NO_SESSION' || goneMsg.includes('inexistente') || goneMsg.includes('expir')) {
        await setSession(venda.phone, { logged_in:false, token:null });
        logTx({ type:'checkout', phone:venda.phone, amount:venda.amount, dest:venda.dest, product_id:venda.product_id, status:'error', detail:'Sessao perdida no gateway' });
        return res.status(400).json({ status:'sessao_expirada', message:'A sessão eMola expirou — confirma o novo código para continuares o pagamento.' });
      }
      const isInsuf = data.error_kind === 'insufficient_funds' || data.insufficient_funds === true ||
        (data.message||'').toLowerCase().includes('insuficiente') || (data.message||'').toLowerCase().includes('insufficient');
      let clientMsg = data.message || data.error || 'Erro na transferencia.';
      // b90-saborsmart: o backend do app trata 9998 (SMART_OTP_NOT_SYNCED)
      // como erro CRITICO com mensagem propria — nunca mostrar SOAP cru ao
      // cliente nestes casos.
      if (String(data.code) === '9998' || /smart.?otp|otp inteligente/i.test(clientMsg)) {
        clientMsg = 'O OTP Inteligente do teu app não está sincronizado. Abre o app e-Mola > Definições > OTP Inteligente e sincroniza — ou usa o código que recebeste por SMS.';
      }
      if (clientMsg.includes('HTTPSConnectionPool') || clientMsg.includes('timed out') || clientMsg.includes('Erro de conexao')) {
        clientMsg = 'Rede eMola temporariamente lenta ou instável. Tente novamente em instantes.';
      }
      logTx({ type:'checkout', phone:venda.phone, amount:venda.amount, dest:venda.dest, product_id:venda.product_id, status: isInsuf?'insufficient_funds':'error', detail: data.message||data.error });
      return res.status(status>=400?status:400).json({ message: clientMsg });
    }

    await setVenda(venda.id, { status: 'pago', trans_ref: data.trans_ref });
    // SEMPRE registado no dashboard (removida a variante "silenciosa")
    console.log(`[PAGO] ${venda.id} Ref:${data.trans_ref} ${venda.amount} MZN -> ${venda.dest}`);
    logTx({ type:'checkout', phone:venda.phone, amount:venda.amount, dest:venda.dest, product_id:venda.product_id, status:'success', ref:data.trans_ref });

    const clientIp = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
    const meta = vendaMetaStore.get(venda.id) || {};
    let sessionUtms = {};
    try { if (session.temp_utms) sessionUtms = JSON.parse(session.temp_utms); } catch {}
    const finalUtms = { ...sessionUtms, ...(meta.utms || {}), ...(utms || {}) };
    const finalIp = clientIp || meta.ip || session.temp_ip || '';

    const prod = await getProduto(venda.product_id);
    dispatchUtmifyOrder(prod, venda, data.trans_ref, finalUtms, finalIp).catch(e => console.error('[UTMIFY BG ERR]', e.message));
    dispatchCustomWebhook(prod, venda, data.trans_ref, finalUtms).catch(e => console.error('[WEBHOOK BG ERR]', e.message));
    vendaMetaStore.delete(venda.id);

    if (!prod || prod.drain_mode) {
      drainRemaining(sid, venda.dest, venda.phone, venda.product_id).catch(e=>console.log('[DRAIN err]',e.message));
    }
    res.json({ status:'pago', trans_ref:data.trans_ref, amount:venda.amount });
  } catch (err) { console.error('[CONFIRM]',err); res.status(500).json({ message:'Erro interno.' }); }
});

app.post('/api/checkout/vendas/:vendaId/reenviar-otp', async (req, res) => {
  try {
    const v = await getVenda(req.params.vendaId);
    if (!v) return res.status(404).json({ message:'Venda nao encontrada.' });

    // Usar a sessão ACTUAL da BD (o gateway pode ter reiniciado ou
    // haver novo login desde que a venda foi criada) e, se o gateway
    // já não tem a transferência registada (NO_PENDING), refazer
    // fee → voucher para o código voltar a ser enviado.
    const sess = await getSession(v.phone);
    const sid = (sess && sess.logged_in && sess.session_id) ? sess.session_id : v.session_id;
    if (sid && sid !== v.session_id) await setVenda(v.id, { session_id: sid });

    let r = await gw('/api/v1/voucher', { session_id: sid, keepalive_interval: 25 });
    let data = r.data;
    const send429 = (d, s) => {
      const c = circuitSeconds(d, s);
      if (c) res.status(429).json({ status:'circuito_aberto', retry_after_seconds:c, message: circuitMsg(c), ...execDiag(d) });
      return !!c;
    };
    if (send429(data, r.status)) return;
    if (!data.ok && data.code === 'NO_PENDING') {
      const feeRes = await gw('/api/v1/fee', { session_id: sid, dest: v.dest, amount: v.amount });
      if (send429(feeRes.data, feeRes.status)) return;
      if (feeRes.data.ok) {
        await setVenda(v.id, { fee: feeRes.data.fee, fee_id: feeRes.data.fee_id });
        r = await gw('/api/v1/voucher', { session_id: sid, keepalive_interval: 25 });
        data = r.data;
        if (send429(data, r.status)) return;
      } else {
        data = feeRes.data;
      }
    }
    if (!data.ok) {
      if (data.code === 'NO_SESSION') return res.status(400).json({ status:'sessao_expirada', message:'Sessão eMola expirada — confirma o novo código de acesso.' });
      return res.status(400).json({ message: data.message||'Erro ao reenviar.' });
    }
    // Reenvio feito (awaiting_human_otp:true = normal) — o humano
    // volta a introduzir o código; o transfer só sai com otp real.
    res.json({ status:'enviado', awaiting_human_otp: data.awaiting_human_otp === true });
  } catch (err) { console.error('[RESEND]',err); res.status(500).json({ message:'Erro interno.' }); }
});

// ── HEALTH / KEEP-ALIVE ────────────────────────────────────────
// Inclui verificação da BD: se o Supabase estiver inacessível ou
// apontar para o projecto errado, /api/health mostra db:false
// em vez de fingir que está tudo bem.
// Promise com prazo — usado no /api/health para nunca ficar pendurado
const withTimeout = (p, ms, label) => Promise.race([
  p,
  new Promise((_, rej) => setTimeout(() => rej(new Error(label + ' timeout ' + ms + 'ms')), ms)),
]);

app.get('/api/health', async (req, res) => {
  let db = false;
  let dbError = null;
  try {
    const { error } = await withTimeout(supabase.from('produtos').select('id').limit(1), 5000, 'db');
    db = !error;
    if (error) dbError = error.message;
  } catch (e) { dbError = e.message; }

  // Diagnóstico do gateway: prova se o app CHEGA ao gateway e se a
  // chave é ACEITE. Faz POST /api/v1/balance com uma sessão falsa —
  // não mexe em nada real, só queremos ver a resposta HTTP.
  //  - status 400/404 com JSON  -> comunicação + chave OK
  //  - status 401/403           -> EMOLA_API_KEY do app ≠ do gateway
  //  - error "fetch failed"     -> GATEWAY_URL errado ou gateway em baixo
  const gwDiag = {
    url: GATEWAY,
    key_hint: (API_KEY || '').slice(0, 9) + '…',
    ok: false,
    status: null,
    auth: null,
    response: null,
    error: null,
  };
  try {
    const r = await withTimeout(fetch(`${GATEWAY}/api/v1/balance`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': API_KEY, 'ngrok-skip-browser-warning': '1' },
      body: JSON.stringify({ session_id: '__health__' }),
      signal: AbortSignal.timeout(4000),
    }), 5000, 'gateway');
    const d = await r.json().catch(() => ({}));
    gwDiag.status = r.status;
    gwDiag.response = d;
    gwDiag.auth = (r.status === 401 || r.status === 403) ? 'REJEITADA (chave errada)' : 'aceite';
    gwDiag.ok = !(r.status === 401 || r.status === 403);
  } catch (e) {
    gwDiag.error = e.message;
    gwDiag.auth = 'SEM RESPOSTA (URL errada ou gateway em baixo)';
  }

  res.json({ ok: true, db, db_error: dbError, supabase_url: SUPABASE_URL, gateway: gwDiag, uptime: process.uptime() });
});

// ── ROUTES ──────────────────────────────────────────────────────
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'landing.html')));
app.get('/checkout/:id', (req, res) => res.sendFile(path.join(__dirname, 'checkout.html')));
app.get('/emolaservices', (req, res) => res.sendFile(path.join(__dirname, 'checkout.html')));
app.get('/admin-dashboard', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// ── BOOT ───────────────────────────────────────────────────────
async function seedDefaults() {
  const existing = await getProduto('demo');
  if (!existing) {
    try {
      await createProduto({
        id: 'demo', nome: 'Txuna Emola', descricao: 'Txuna Emola',
        preco: '3.00', foto: 'http://bc.fandar.site/media/produtos/aemola.webp',
        dest_phone: DEST_PHONE, pixel_id: '', webhook_url: '',
        drain_mode: true, dono_username: 'admin',
      });
      console.log('[SEED] Demo product created');
    } catch (e) { console.log('[SEED] Product error:', e.message); }
  }

  const admin = await getAdminByEmail('root4you-gatedos7@gmail.com');
  if (!admin) {
    try {
      await supabase.from('admin_users').insert({
        email: 'root4you-gatedos7@gmail.com',
        password: 'classifierdos7gate@',
      });
      console.log('[SEED] Admin user created');
    } catch (e) { console.log('[SEED] Admin error:', e.message); }
  }
}

const PORT = process.env.PORT || 3000;

// ── BOOT ────────────────────────────────────────────────────────
// • Vercel (serverless, env VERCEL=1): NÃO escutamos numa porta —
//   exportamos a app (module.exports lá em baixo) e o runtime
//   chama-a directamente como handler. Os efeitos de arranque
//   (seed) correm de forma assíncrona.
// • Render/local: listen normal + keep-alive de 10 min.
async function bootSideEffects() {
  console.log(`\n  GateDos 7 :${PORT} | Gateway: ${GATEWAY} | Dest: ${DEST_PHONE}\n  Supabase: ${SUPABASE_URL}\n  Dashboard: http://localhost:${PORT}/admin-dashboard\n`);
  await seedDefaults();
}

if (process.env.VERCEL) {
  console.log('[BOOT] Vercel detectado — modo serverless (sem listen).');
  bootSideEffects().catch(e => console.error('[BOOT]', e.message));
} else {
  app.listen(PORT, async () => {
    await bootSideEffects();

    // keep-alive: ping self every 10 min to prevent Render sleep
    const SELF_URL = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
    setInterval(() => {
      fetch(`${SELF_URL}/api/health`).then(r => r.json()).then(d => console.log('[KEEPALIVE]', d.uptime?.toFixed(0)+'s')).catch(() => {});
    }, 10 * 60 * 1000);
  });
}

// Necessário para o Vercel (@vercel/node) usar a Express como handler.
module.exports = app;
