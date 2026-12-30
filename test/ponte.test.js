import test from 'node:test';
import assert from 'node:assert/strict';
import { cruzar, rastreioValido, inicioNome, dia } from '../lib/ponte.js';
import handler, { autorizado } from '../api/ponte.js';

const A = 'AA473124829BR'; const B = 'AA100000003BR';
const p = (numero, x = {}) => ({ id: numero, numero, criadoEm: '2026-12-10T15:00:00Z', nome: 'José Teste', cep: '01001-000', entrega: 'SEDEX', ...x });
const e = (rastreio, x = {}) => ({ rastreio, postadoEm: '2026-12-12 10:00:00', nome: 'JOSE T', cep: '01001000', entregavel: true, ...x });

test('dígito dos Correios', () => { assert.ok(rastreioValido(A)); assert.ok(rastreioValido(B)); assert.ok(!rastreioValido('AA473124828BR')); });
test('nome e fuso', () => { assert.equal(inicioNome('  Ícaro mello'), 'ica'); assert.equal(dia('2026-12-11T01:00:00Z'), '2026-12-10'); assert.equal(dia('2026-12-11 01:00:00'), '2026-12-11'); });
test('um pedido e um envio dá baixa', () => assert.equal(cruzar([p('#1')], [e(A)]).baixa[0].rastreio, A));
test('dois pedidos ou dois envios vai para conferir', () => {
  assert.equal(cruzar([p('#1'), p('#2')], [e(A)]).conferir.length, 1);
  assert.equal(cruzar([p('#1')], [e(A), e(B)]).conferir.length, 1);
});
test('envio anterior, já usado, de outro CEP ou devolvido não dá baixa', () => {
  assert.deepEqual(cruzar([p('#1')], [e(A, { postadoEm: '2026-12-09 10:00:00' })]).semEnvio, ['#1']);
  assert.deepEqual(cruzar([p('#1')], [e(A)], new Set([A])).semEnvio, ['#1']);
  assert.deepEqual(cruzar([p('#1')], [e(A, { cep: '02002000' })]).semEnvio, ['#1']);
  assert.equal(cruzar([p('#1')], [e(A, { entregavel: false })]).baixa.length, 0);
});
test('retirada e pedido sem endereço ficam fora', () => {
  const r = cruzar([p('#1', { entrega: 'Shopping Suzano' }), p('#2', { cep: null })], [e(A)]);
  assert.deepEqual(r.semEndereco, ['#1', '#2']); assert.equal(r.baixa.length, 0);
});
test('senha', () => { const s = 'x'.repeat(20); assert.ok(autorizado(`Bearer ${s}`, s)); assert.ok(!autorizado('Bearer y', s)); assert.ok(!autorizado('Bearer undefined', undefined)); });

test('ponta a ponta com serviços simulados', async () => {
  const seg = 'segredo-de-teste-123'; const mutacoes = [];
  Object.assign(process.env, { CRON_SECRET: seg, PONTE_ME_TOKEN: 'teste', SHOPIFY_LOJA: 'teste.myshopify.com', SHOPIFY_CLIENT_ID: 'a', SHOPIFY_CLIENT_SECRET: 'b' });
  const real = globalThis.fetch; const hoje = new Date().toISOString();
  globalThis.fetch = async (url, o = {}) => {
    const ok = (j) => ({ ok: true, status: 200, json: async () => j });
    if (url.includes('melhorenvio')) return ok({ last_page: 1, data: url.includes('status=posted') ? [{ tracking: A, posted_at: hoje, to: { name: 'José T', postal_code: '01001000' } }] : [] });
    if (url.includes('oauth')) return ok({ access_token: 't', expires_in: 86399 });
    const { query, variables } = JSON.parse(o.body);
    if (query.startsWith('mutation')) { mutacoes.push(variables.f); return ok({ data: { fulfillmentCreate: { fulfillment: { status: 'SUCCESS' }, userErrors: [] } } }); }
    if (query.includes('order(id')) return ok({ data: { order: { cancelledAt: null, fulfillmentOrders: { nodes: [{ id: 'f1', status: 'OPEN' }, { id: 'f0', status: 'CLOSED' }] } } } });
    const abertos = variables.q.includes('unfulfilled');
    return ok({ data: { orders: { pageInfo: { hasNextPage: false }, nodes: abertos ? [{ id: 'g1', name: '#1', createdAt: hoje, shippingAddress: { name: 'Jose Teste', zip: '01001-000' }, shippingLine: { title: 'SEDEX' } }] : [] } } });
  };
  const chama = async (method, query = {}, auth = `Bearer ${seg}`) => { const res = { setHeader() {}, status(c) { this.c = c; return this; }, json(j) { this.j = j; return this; } }; return handler({ method, query, headers: { authorization: auth } }, res); };
  try {
    assert.equal((await chama('GET', {}, 'x')).c, 401);
    assert.equal((await chama('GET')).j.prontos, 1);
    assert.equal((await chama('POST')).c, 409);
    assert.equal((await chama('GET', { rotina: '1' })).j.modo, 'simulacao');
    assert.equal(mutacoes.length, 0);
    process.env.PONTE_ATIVA = 'true';
    assert.equal((await chama('GET')).j.modo, 'simulacao'); assert.equal(mutacoes.length, 0);
    assert.equal((await chama('POST')).j.feitos, 1);
    assert.deepEqual(mutacoes[0], { notifyCustomer: false, trackingInfo: { company: 'Correios', number: A }, lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: 'f1' }] });
  } finally { globalThis.fetch = real; }
});
