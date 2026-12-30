// ============================================================================
// PONTE DE ENVIOS: leva o rastreio do Melhor Envio para o pedido na Shopify.
//
// Não calcula frete, não compra etiqueta e não mexe em nada do /api/frete.
// Usa um token próprio do Melhor Envio (PONTE_ME_TOKEN), nunca o do frete.
// ============================================================================

import { USER_AGENT } from './config.js';

const VERSAO = process.env.SHOPIFY_API_VERSION || '2026-07';
const ME = 'https://melhorenvio.com.br/api/v2/me/orders';
const RETIRADA = /shopping|showroom|retirada|motoboy/i;
const espera = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Cruzamento (funções puras, cobertas por test/ponte.test.js)
// ---------------------------------------------------------------------------
export const soDigitos = (s) => String(s ?? '').replace(/\D/g, '');

export function inicioNome(s) {
  const limpo = String(s ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z\s]/g, '').trim();
  return limpo.split(/\s+/)[0].slice(0, 3);
}

// Dígito verificador dos Correios (padrão S10).
export function rastreioValido(cod) {
  const m = /^[A-Z]{2}(\d{8})(\d)BR$/.exec(cod ?? '');
  if (!m) return false;
  const soma = [8, 6, 4, 2, 3, 5, 9, 7].reduce((a, p, i) => a + p * Number(m[1][i]), 0);
  const r = 11 - (soma % 11);
  return Number(m[2]) === (r === 10 ? 0 : r === 11 ? 5 : r);
}

// Dia no fuso de São Paulo. O Melhor Envio manda "AAAA-MM-DD HH:MM:SS" já local.
export function dia(data) {
  if (/^\d{4}-\d\d-\d\d( |$)/.test(data)) return data.slice(0, 10);
  return new Date(data).toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}

const chave = (nome, cep) => {
  const n = inicioNome(nome); const c = soDigitos(cep);
  return n && c.length === 8 ? `${n}|${c}` : null;
};

/**
 * Só entra em "baixa" quando há UM pedido e UM envio para o mesmo nome e CEP,
 * postado no dia do pedido ou depois. Qualquer dúvida vai para "conferir".
 */
export function cruzar(pedidos, envios, usados = new Set()) {
  const porChave = new Map();
  for (const e of envios) {
    const k = chave(e.nome, e.cep);
    if (!k || !e.postadoEm || usados.has(e.rastreio)) continue;
    if (!porChave.has(k)) porChave.set(k, new Map());
    porChave.get(k).set(e.rastreio, e);
  }
  const grupos = new Map(); const r = { baixa: [], conferir: [], semEnvio: [], semEndereco: [] };
  for (const p of pedidos) {
    const k = RETIRADA.test(p.entrega ?? '') ? null : chave(p.nome, p.cep);
    if (!k) { r.semEndereco.push(p.numero); continue; }
    if (!grupos.has(k)) grupos.set(k, []);
    grupos.get(k).push(p);
  }
  for (const [k, ps] of grupos) {
    const primeiro = ps.map((p) => dia(p.criadoEm)).sort()[0];
    const es = [...(porChave.get(k)?.values() ?? [])].filter((e) => dia(e.postadoEm) >= primeiro);
    if (!es.length) { r.semEnvio.push(...ps.map((p) => p.numero)); continue; }
    const [e] = es;
    if (ps.length === 1 && es.length === 1 && e.entregavel && rastreioValido(e.rastreio)) {
      r.baixa.push({ pedido: ps[0], rastreio: e.rastreio });
    } else {
      r.conferir.push({ pedidos: ps.map((p) => p.numero), rastreios: es.map((x) => x.rastreio) });
    }
  }
  return r;
}

// ---------------------------------------------------------------------------
// Melhor Envio
// ---------------------------------------------------------------------------
async function paginaME(token, status, page) {
  for (let i = 0; ; i++) {
    const r = await fetch(`${ME}?status=${status}&page=${page}`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, 'User-Agent': USER_AGENT },
    });
    if (r.status === 429 && i < 4) { await espera(1500 * (i + 1)); continue; }
    if (!r.ok) throw new Error(`Melhor Envio respondeu ${r.status} ao listar etiquetas (${status})`);
    return r.json();
  }
}

export async function lerEnvios(token, desde) {
  const saida = [];
  for (const status of ['posted', 'delivered', 'undelivered']) {
    const primeira = await paginaME(token, status, 1);
    const lista = Array.isArray(primeira) ? primeira : primeira.data;
    if (!Array.isArray(lista)) throw new Error('Resposta inesperada do Melhor Envio');
    const total = primeira.last_page ?? 1; const paginas = [lista];
    let prox = 2;
    await Promise.all(Array.from({ length: 6 }, async () => {
      while (prox <= total) { const p = prox++; paginas.push((await paginaME(token, status, p)).data ?? []); }
    }));
    for (const o of paginas.flat()) {
      const postadoEm = o.posted_at; const rastreio = o.tracking;
      if (!postadoEm || !rastreio || dia(postadoEm) < desde) continue;
      saida.push({
        rastreio, postadoEm, nome: o.to?.name, cep: o.to?.postal_code,
        entregavel: status !== 'undelivered' && !o.suspended_at,
      });
    }
  }
  return saida;
}

// ---------------------------------------------------------------------------
// Shopify
// ---------------------------------------------------------------------------
let cache = null;
async function tokenShopify() {
  if (process.env.SHOPIFY_ADMIN_TOKEN) return process.env.SHOPIFY_ADMIN_TOKEN;
  if (cache && cache.ate > Date.now()) return cache.token;
  const r = await fetch(`https://${process.env.SHOPIFY_LOJA}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: process.env.SHOPIFY_CLIENT_ID,
      client_secret: process.env.SHOPIFY_CLIENT_SECRET,
    }),
  });
  if (!r.ok) throw new Error(`Shopify recusou as credenciais da ponte (${r.status})`);
  const j = await r.json();
  cache = { token: j.access_token, ate: Date.now() + ((j.expires_in ?? 3600) - 120) * 1000 };
  return cache.token;
}

export async function shopify(query, variables = {}, leitura = true) {
  for (let i = 0; ; i++) {
    const r = await fetch(`https://${process.env.SHOPIFY_LOJA}/admin/api/${VERSAO}/graphql.json`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': await tokenShopify() },
      body: JSON.stringify({ query, variables }),
    });
    const j = r.ok ? await r.json() : null;
    // THROTTLED é recusado antes de executar: pode repetir até na escrita.
    const lotado = r.status === 429 || j?.errors?.some?.((e) => e.extensions?.code === 'THROTTLED');
    if ((lotado || (leitura && r.status >= 500)) && i < 5) { await espera(1000 * (i + 1)); continue; }
    if (!r.ok) throw new Error(`Shopify respondeu ${r.status}`);
    if (j.errors) throw new Error(`Shopify: ${JSON.stringify(j.errors).slice(0, 300)}`);
    return j.data;
  }
}

async function listar(filtro, campos) {
  const saida = []; let after = null;
  do {
    const d = await shopify(`query($q:String!,$after:String){orders(first:100,after:$after,sortKey:CREATED_AT,query:$q){pageInfo{hasNextPage endCursor} nodes{${campos}}}}`, { q: filtro, after });
    saida.push(...d.orders.nodes);
    after = d.orders.pageInfo.hasNextPage ? d.orders.pageInfo.endCursor : null;
  } while (after);
  return saida;
}

export async function lerPedidos(desde) {
  const ns = await listar(
    `financial_status:paid AND fulfillment_status:unfulfilled AND status:open AND created_at:>='${desde}T00:00:00-03:00'`,
    'id name createdAt shippingAddress{name zip} shippingLine{title}',
  );
  return ns.map((o) => ({
    id: o.id, numero: o.name, criadoEm: o.createdAt,
    nome: o.shippingAddress?.name, cep: o.shippingAddress?.zip, entrega: o.shippingLine?.title,
  }));
}

export async function lerRastreiosUsados(desde) {
  const ns = await listar(
    `(fulfillment_status:shipped OR fulfillment_status:partial) AND created_at:>='${desde}T00:00:00-03:00'`,
    'fulfillments(first:5){trackingInfo(first:5){number}}',
  );
  return new Set(ns.flatMap((o) => o.fulfillments.flatMap((f) => f.trackingInfo.map((t) => t.number))).filter(Boolean));
}

export async function darBaixa({ pedido, rastreio }, avisar) {
  // Relê o pedido na hora: alguém pode ter processado enquanto a ponte rodava.
  const d = await shopify(
    'query($id:ID!){order(id:$id){displayFulfillmentStatus cancelledAt fulfillmentOrders(first:20){nodes{id status assignedLocation{location{id}}}}}}',
    { id: pedido.id },
  );
  const o = d.order;
  if (!o || o.cancelledAt) return { pedido: pedido.numero, erro: 'pedido cancelado' };
  const vivos = o.fulfillmentOrders.nodes.filter((f) => !['CLOSED', 'CANCELLED'].includes(f.status));
  if (!vivos.length) return { pedido: pedido.numero, erro: 'já processado' };
  if (vivos.some((f) => !['OPEN', 'IN_PROGRESS'].includes(f.status))) return { pedido: pedido.numero, erro: 'pedido em espera' };
  if (new Set(vivos.map((f) => f.assignedLocation?.location?.id)).size > 1) return { pedido: pedido.numero, erro: 'itens em lojas diferentes' };
  const r = await shopify(
    'mutation($f:FulfillmentInput!){fulfillmentCreate(fulfillment:$f){fulfillment{status} userErrors{message}}}',
    { f: {
      notifyCustomer: avisar,
      trackingInfo: { company: 'Correios', number: rastreio },
      lineItemsByFulfillmentOrder: vivos.map((f) => ({ fulfillmentOrderId: f.id })),
    } },
    false,
  );
  const erros = r.fulfillmentCreate.userErrors;
  return erros.length ? { pedido: pedido.numero, erro: erros[0].message } : { pedido: pedido.numero, rastreio };
}
