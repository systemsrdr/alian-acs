// ============================================================================
// PONTE DE ENVIOS
//   GET  /api/ponte                 simulação, não altera nada
//   POST /api/ponte                 dá baixa (exige PONTE_ATIVA=true)
//   GET  /api/ponte?rotina=1        agendamento diário da Vercel (idem)
// Sempre com o cabeçalho  Authorization: Bearer <CRON_SECRET>
// ============================================================================

import { timingSafeEqual, createHash } from 'node:crypto';
import { lerEnvios, lerPedidos, lerRastreiosUsados, cruzar, darBaixa } from '../lib/ponte.js';

const LIMITE_MS = 45000;

export function autorizado(cabecalho, segredo) {
  if (!segredo || segredo.length < 16) return false;
  const h = (s) => createHash('sha256').update(String(s)).digest();
  return timingSafeEqual(h(cabecalho ?? ''), h(`Bearer ${segredo}`));
}

export default async function handler(req, res) {
  const inicio = Date.now();
  res.setHeader('Cache-Control', 'no-store');
  if (!autorizado(req.headers.authorization, process.env.CRON_SECRET)) return res.status(401).json({ erro: 'Senha incorreta ou CRON_SECRET não configurado.' });
  if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({ erro: 'Método não aceito.' });

  const falta = ['PONTE_ME_TOKEN', 'SHOPIFY_LOJA'].filter((k) => !process.env[k]);
  if (!process.env.SHOPIFY_ADMIN_TOKEN) falta.push(...['SHOPIFY_CLIENT_ID', 'SHOPIFY_CLIENT_SECRET'].filter((k) => !process.env[k]));
  if (falta.length) return res.status(500).json({ erro: `Faltam variáveis na Vercel: ${falta.join(', ')}` });

  const escrever = req.method === 'POST' || req.query?.rotina === '1';
  const ativa = process.env.PONTE_ATIVA === 'true';
  if (req.method === 'POST' && !ativa) return res.status(409).json({ erro: 'A ponte está em simulação. Para valer, configure PONTE_ATIVA=true.' });

  try {
    const dias = Math.min(Math.max(Number(req.query?.dias) || 75, 1), 120);
    const desde = new Date(inicio - dias * 864e5).toISOString().slice(0, 10);
    const [envios, pedidos, usados] = await Promise.all([
      lerEnvios(process.env.PONTE_ME_TOKEN, desde), lerPedidos(desde), lerRastreiosUsados(desde),
    ]);
    const r = cruzar(pedidos, envios, usados);
    const feitos = []; const falhas = [];
    if (escrever && ativa) {
      const avisar = process.env.PONTE_AVISAR === 'true';
      for (const b of r.baixa) {
        if (Date.now() - inicio > LIMITE_MS) break;
        const x = await darBaixa(b, avisar);
        (x.erro ? falhas : feitos).push(x);
      }
    }
    const saida = {
      modo: escrever && ativa ? 'valendo' : 'simulacao',
      lidos: { pedidos: pedidos.length, envios: envios.length },
      prontos: r.baixa.length, feitos: feitos.length, falhas,
      restam: r.baixa.length - feitos.length - falhas.length,
      conferir: r.conferir, semEnvioNoMelhorEnvio: r.semEnvio, semEnderecoOuRetirada: r.semEndereco.length,
      lista: escrever && ativa ? feitos : r.baixa.map((b) => ({ pedido: b.pedido.numero, rastreio: b.rastreio })),
    };
    console.log(`Ponte ${saida.modo}: ${saida.prontos} prontos, ${saida.feitos} feitos, ${falhas.length} falhas`);
    return res.status(200).json(saida);
  } catch (e) {
    console.error('Ponte falhou:', e.message);
    return res.status(502).json({ erro: e.message });
  }
}
