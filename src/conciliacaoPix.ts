import type { App } from './app.ts';
import { baixarPixNativoConciliado } from './cobrancas.ts';
import { carregarTokenMp, janelaConciliacaoPix, marcarConciliacaoPix } from './configuracao.ts';
import { consultar, transacao, type Consultavel, type PoolCliente } from './db.ts';
import { formatarCompetencia, partesNoFuso } from './domain/calendar.ts';
import {
  casarPixNativos,
  filaPixSemDono,
  type EntradaPixRecebida,
  type PixPendenteConciliacao,
} from './domain/conciliacao.ts';
import { normalizarWhatsapp } from './domain/documento.ts';
import { formatarReais } from './domain/money.ts';
import { txidCobranca } from './domain/pix.ts';
import type { PixRecebidoMp } from './gateways.ts';
import { mensagemErro } from './texto.ts';

export type ResultadoConciliacaoNativa = {
  consultadas: number;
  pendentes: number;
  conciliadas: number;
  confirmacoes: number;
  semDono: number;
  falhas: string[];
};

export type CobrancaParaLigar = {
  cobrancaId: string;
  nome: string;
  competenciaAno: number;
  competenciaMes: number;
};

export type PixSemDonoPainel = {
  mpPaymentId: string;
  valorCentavos: number;
  txid: string | null;
  aprovadoEm: Date;
  cobrancas: CobrancaParaLigar[];
};

const CHAVE_FILA = 'pagaeu:pix-sem-dono';

function entradaRecebida(entrada: PixRecebidoMp): EntradaPixRecebida {
  return {
    mpPaymentId: entrada.id,
    valorCentavos: entrada.valorCentavos,
    txid: entrada.txid,
    aprovadoEm: entrada.dateApproved,
  };
}

function mesclarEntradas(guardadas: EntradaPixRecebida[], novas: EntradaPixRecebida[]): EntradaPixRecebida[] {
  const mapa = new Map<string, EntradaPixRecebida>();
  for (const entrada of guardadas) mapa.set(entrada.mpPaymentId, entrada);
  for (const entrada of novas) mapa.set(entrada.mpPaymentId, entrada);
  return [...mapa.values()];
}

async function comTravaFila<T>(pool: PoolCliente, fn: () => Promise<T>): Promise<T> {
  const cliente = await pool.connect();
  let travado = false;
  try {
    await cliente.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [CHAVE_FILA]);
    travado = true;
    return await fn();
  } finally {
    if (travado) {
      try {
        await cliente.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [CHAVE_FILA]);
      } catch (erro) {
        console.error(`Falha ao soltar a fila de PIX sem dono: ${mensagemErro(erro)}`);
      }
    }
    cliente.release();
  }
}

async function pendentesNativos(app: App): Promise<PixPendenteConciliacao[]> {
  const linhas = await consultar<{
    pix_id: string;
    cobranca_id: string;
    pessoa_id: string;
    valor_centavos: number;
    competencia_ano: number;
    competencia_mes: number;
    txid: string | null;
    nome: string;
  }>(
    app.pool,
    `SELECT px.id AS pix_id, c.id AS cobranca_id, c.pessoa_id, px.valor_centavos,
            c.competencia_ano, c.competencia_mes, px.txid, p.nome
     FROM pix px
     JOIN cobranca c ON c.id = px.cobranca_id
     JOIN pessoa p ON p.id = c.pessoa_id
     WHERE px.provedor = 'nativo'
       AND px.status_local IN ('pendente', 'falha_cancelamento')
       AND c.status = 'aberta'`,
  );
  return linhas.map((linha) => ({
    pixId: linha.pix_id,
    cobrancaId: linha.cobranca_id,
    pessoaId: linha.pessoa_id,
    valorCentavos: linha.valor_centavos,
    competenciaAno: linha.competencia_ano,
    competenciaMes: linha.competencia_mes,
    txid: linha.txid ?? txidCobranca(linha.nome, linha.competencia_ano, linha.competencia_mes),
  }));
}

async function filtrarEntradasNovas(app: App, entradas: PixRecebidoMp[]): Promise<PixRecebidoMp[]> {
  if (!entradas.length) return [];
  const ids = entradas.map((item) => item.id);
  const usados = await consultar<{ mp_payment_id: string }>(
    app.pool,
    'SELECT mp_payment_id FROM evento_pagamento WHERE mp_payment_id = ANY($1::text[])',
    [ids],
  );
  const vistos = new Set(usados.map((item) => item.mp_payment_id));
  return entradas.filter((item) => !vistos.has(item.id));
}

async function lerFila(app: App): Promise<EntradaPixRecebida[]> {
  const linhas = await consultar<{
    mp_payment_id: string;
    valor_centavos: number;
    txid: string | null;
    aprovado_em: Date;
  }>(
    app.pool,
    `SELECT s.mp_payment_id, s.valor_centavos, s.txid, s.aprovado_em
     FROM pix_sem_dono s
     WHERE NOT EXISTS (
       SELECT 1 FROM evento_pagamento e
       WHERE e.mp_payment_id = s.mp_payment_id AND e.efeito IN ('baixa', 'excedente')
     )`,
  );
  return linhas.map((linha) => ({
    mpPaymentId: linha.mp_payment_id,
    valorCentavos: linha.valor_centavos,
    txid: linha.txid,
    aprovadoEm: linha.aprovado_em,
  }));
}

async function gravarFila(app: App, entradas: EntradaPixRecebida[], agora: Date): Promise<void> {
  const cliente = await app.pool.connect();
  try {
    await transacao(cliente, async () => {
      await cliente.query('DELETE FROM pix_sem_dono');
      for (const entrada of entradas) {
        await cliente.query(
          `INSERT INTO pix_sem_dono (mp_payment_id, valor_centavos, txid, aprovado_em, visto_em)
           VALUES ($1, $2, $3, $4, $5)`,
          [entrada.mpPaymentId, entrada.valorCentavos, entrada.txid, entrada.aprovadoEm, agora],
        );
      }
    });
  } finally {
    cliente.release();
  }
}

async function conciliarDentro(app: App, agora: Date): Promise<ResultadoConciliacaoNativa> {
  const resultado: ResultadoConciliacaoNativa = {
    consultadas: 0,
    pendentes: 0,
    conciliadas: 0,
    confirmacoes: 0,
    semDono: 0,
    falhas: [],
  };
  const pendentes = await pendentesNativos(app);
  resultado.pendentes = pendentes.length;
  if (!pendentes.length) {
    await gravarFila(app, [], agora);
    const falhaAviso = await avisarPixSemDono(app, []);
    if (falhaAviso) resultado.falhas.push(falhaAviso);
    return resultado;
  }

  const token = await carregarTokenMp(app.pool);
  if (!token) return resultado;

  const { inicio, fim } = await janelaConciliacaoPix(app.pool, agora);
  const busca = await app.mp.buscarPixRecebidos(token, inicio, fim);
  if (!busca.ok) {
    resultado.falhas.push(busca.motivo);
    return resultado;
  }

  const guardadas = await lerFila(app);
  const idsNaFila = new Set(guardadas.map((entrada) => entrada.mpPaymentId));
  const novas = (await filtrarEntradasNovas(app, busca.entradas)).map(entradaRecebida);
  resultado.consultadas = novas.length;
  const entradas = mesclarEntradas(guardadas, novas);
  const pares = casarPixNativos(
    pendentes,
    entradas,
    (data) => {
      const partes = partesNoFuso(data);
      return { ano: partes.year, mes: partes.month };
    },
    idsNaFila,
  );

  const cobrancasPagas = new Set<string>();
  const pagamentosLiquidados = new Set<string>();
  for (const par of pares) {
    try {
      const efeito = await baixarPixNativoConciliado(app, par.pendente.pixId, par.pendente.pessoaId, par.entrada, agora);
      if (efeito.tipo === 'baixa' || efeito.tipo === 'excedente' || efeito.tipo === 'repetido') {
        pagamentosLiquidados.add(par.entrada.mpPaymentId);
      }
      if (efeito.tipo === 'baixa') {
        cobrancasPagas.add(par.pendente.cobrancaId);
        resultado.conciliadas += 1;
        if (efeito.confirmacao === 'enviada') resultado.confirmacoes += 1;
        if (efeito.confirmacao === 'falha') {
          resultado.falhas.push(`Confirmação não enviada: ${efeito.motivo ?? 'falha'}`);
        }
      } else if (efeito.tipo === 'divergencia') {
        resultado.falhas.push('Valor recebido não bate com o PIX pendente.');
      }
    } catch (erro) {
      resultado.falhas.push(mensagemErro(erro));
    }
  }

  const pendentesRestantes = pendentes.filter((pendente) => !cobrancasPagas.has(pendente.cobrancaId));
  const entradasRestantes = entradas.filter((entrada) => !pagamentosLiquidados.has(entrada.mpPaymentId));
  const fila = filaPixSemDono(pendentesRestantes, entradasRestantes, idsNaFila);
  await gravarFila(app, fila, agora);
  const falhaAviso = await avisarPixSemDono(app, fila);
  if (falhaAviso) resultado.falhas.push(falhaAviso);
  resultado.semDono = fila.length;
  await marcarConciliacaoPix(app.pool, fim);
  return resultado;
}

function textoAvisoPixSemDono(fila: EntradaPixRecebida[]): string {
  const quantidade = fila.length;
  const valores = fila.map((entrada) => formatarReais(entrada.valorCentavos)).join(', ');
  const verbo = quantidade === 1 ? 'precisa' : 'precisam';
  return `PagaEu: ${quantidade} Pix sem dono ${verbo} de conciliação manual (${valores}). Abra o painel e ligue cada um à cobrança. O painel não escolhe pelo nome.`;
}

function chaveConjuntoPixSemDono(fila: EntradaPixRecebida[]): string {
  return fila.map((entrada) => entrada.mpPaymentId).sort().join('\n');
}

async function avisarPixSemDono(app: App, fila: EntradaPixRecebida[]): Promise<string | null> {
  const chave = chaveConjuntoPixSemDono(fila);
  const linhas = await consultar<{ pix_sem_dono_aviso: string | null; telefone_2fa: string | null }>(
    app.pool,
    'SELECT pix_sem_dono_aviso, telefone_2fa FROM configuracao WHERE id = 1',
  );
  const atual = linhas[0];
  if (!atual) return null;
  if (!chave) {
    if (atual.pix_sem_dono_aviso) {
      await app.pool.query('UPDATE configuracao SET pix_sem_dono_aviso = NULL WHERE id = 1');
    }
    return null;
  }
  if (atual.pix_sem_dono_aviso === chave) return null;
  const telefone = atual.telefone_2fa ? normalizarWhatsapp(atual.telefone_2fa) : null;
  if (!telefone) return null;
  try {
    const envio = await app.evolution.enviarTexto(telefone, textoAvisoPixSemDono(fila));
    if (!envio.ok) return 'Não foi possível avisar o Pix sem dono no WhatsApp.';
  } catch (erro) {
    return mensagemErro(erro);
  }
  await app.pool.query('UPDATE configuracao SET pix_sem_dono_aviso = $1 WHERE id = 1', [chave]);
  return null;
}

export async function conciliarPixNativos(app: App, agora = app.clock()): Promise<ResultadoConciliacaoNativa> {
  return comTravaFila(app.pool, () => conciliarDentro(app, agora));
}

export async function listarPixSemDono(app: App): Promise<PixSemDonoPainel[]> {
  const linhas = await consultar<{
    mp_payment_id: string;
    valor_centavos: number;
    txid: string | null;
    aprovado_em: Date;
    cobranca_id: string | null;
    nome: string | null;
    competencia_ano: number | null;
    competencia_mes: number | null;
  }>(
    app.pool,
    `SELECT s.mp_payment_id, s.valor_centavos, s.txid, s.aprovado_em,
            c.id AS cobranca_id, p.nome, c.competencia_ano, c.competencia_mes
     FROM pix_sem_dono s
     LEFT JOIN pix px
       ON px.valor_centavos = s.valor_centavos
      AND px.provedor = 'nativo'
      AND px.status_local IN ('pendente', 'falha_cancelamento')
     LEFT JOIN cobranca c ON c.id = px.cobranca_id AND c.status = 'aberta'
     LEFT JOIN pessoa p ON p.id = c.pessoa_id
     ORDER BY s.aprovado_em, s.mp_payment_id, p.nome NULLS LAST, c.competencia_ano, c.competencia_mes`,
  );
  const mapa = new Map<string, PixSemDonoPainel>();
  for (const linha of linhas) {
    let item = mapa.get(linha.mp_payment_id);
    if (!item) {
      item = {
        mpPaymentId: linha.mp_payment_id,
        valorCentavos: linha.valor_centavos,
        txid: linha.txid,
        aprovadoEm: linha.aprovado_em,
        cobrancas: [],
      };
      mapa.set(linha.mp_payment_id, item);
    }
    if (!linha.cobranca_id || !linha.nome || linha.competencia_ano === null || linha.competencia_mes === null) continue;
    if (item.cobrancas.some((cobranca) => cobranca.cobrancaId === linha.cobranca_id)) continue;
    item.cobrancas.push({
      cobrancaId: linha.cobranca_id,
      nome: linha.nome,
      competenciaAno: linha.competencia_ano,
      competenciaMes: linha.competencia_mes,
    });
  }
  return [...mapa.values()].filter((item) => item.cobrancas.length > 0);
}

export async function cobrancaSuspensaPorPixSemDono(cliente: Consultavel, cobrancaId: string): Promise<boolean> {
  const totais = await consultar<{ total: number }>(
    cliente,
    `SELECT COALESCE((SELECT SUM(valor_centavos) FROM linha_cobranca WHERE cobranca_id = $1), 0)::int AS total`,
    [cobrancaId],
  );
  const valor = totais[0]?.total ?? 0;
  if (valor <= 0) return false;
  const fila = await consultar<{ presente: boolean }>(
    cliente,
    'SELECT EXISTS (SELECT 1 FROM pix_sem_dono WHERE valor_centavos = $1) AS presente',
    [valor],
  );
  return Boolean(fila[0]?.presente);
}

export async function valoresComPixSemDono(cliente: Consultavel): Promise<ReadonlySet<number>> {
  const linhas = await consultar<{ valor_centavos: number }>(cliente, 'SELECT DISTINCT valor_centavos FROM pix_sem_dono');
  return new Set(linhas.map((linha) => linha.valor_centavos));
}

export async function ligarPixSemDono(
  app: App,
  mpPaymentId: string,
  cobrancaId: string,
  agora = app.clock(),
): Promise<{ ok: true; aviso: string } | { ok: false; aviso: string }> {
  const mpId = mpPaymentId.trim();
  const cobranca = cobrancaId.trim();
  if (!mpId || !cobranca) return { ok: false, aviso: 'Informe o PIX e a cobrança.' };
  return comTravaFila(app.pool, async () => {
    const fila = await consultar<{ valor_centavos: number; aprovado_em: Date }>(
      app.pool,
      'SELECT valor_centavos, aprovado_em FROM pix_sem_dono WHERE mp_payment_id = $1',
      [mpId],
    );
    const guardado = fila[0];
    if (!guardado) return { ok: false, aviso: 'Esse PIX não está mais sem dono.' };
    const alvos = await consultar<{
      pix_id: string;
      pessoa_id: string;
      valor_centavos: number;
      nome: string;
      competencia_ano: number;
      competencia_mes: number;
    }>(
      app.pool,
      `SELECT px.id AS pix_id, c.pessoa_id, px.valor_centavos, p.nome, c.competencia_ano, c.competencia_mes
       FROM cobranca c
       JOIN pessoa p ON p.id = c.pessoa_id
       JOIN pix px ON px.cobranca_id = c.id
       WHERE c.id = $1
         AND c.status = 'aberta'
         AND px.provedor = 'nativo'
         AND px.status_local IN ('pendente', 'falha_cancelamento')
       ORDER BY px.criado_em DESC
       LIMIT 1`,
      [cobranca],
    );
    const alvo = alvos[0];
    if (!alvo) return { ok: false, aviso: 'A cobrança não está aberta ou não tem PIX pendente.' };
    if (Number(alvo.valor_centavos) !== Number(guardado.valor_centavos)) {
      return { ok: false, aviso: 'O valor da cobrança não é o deste PIX.' };
    }
    const efeito = await baixarPixNativoConciliado(
      app,
      alvo.pix_id,
      alvo.pessoa_id,
      { mpPaymentId: mpId, valorCentavos: Number(guardado.valor_centavos), aprovadoEm: guardado.aprovado_em },
      agora,
    );
    if (efeito.tipo !== 'baixa') {
      const aviso = efeito.tipo === 'repetido' ? 'Esse PIX já foi ligado a uma cobrança.' : 'Não foi possível ligar este PIX.';
      return { ok: false, aviso };
    }
    await app.pool.query('DELETE FROM pix_sem_dono WHERE mp_payment_id = $1', [mpId]);
    const competencia = formatarCompetencia(alvo.competencia_ano, alvo.competencia_mes);
    let aviso = `PIX de ${formatarReais(Number(guardado.valor_centavos))} ligado à cobrança de ${alvo.nome} (${competencia}).`;
    if (efeito.confirmacao === 'falha') aviso += ' A confirmação não foi enviada.';
    if (efeito.confirmacao === 'sem_canal') aviso += ' Sem canal de confirmação ligado.';
    return { ok: true, aviso };
  });
}
