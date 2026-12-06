import { normalizarTxid } from './pix.ts';

export type PixPendenteConciliacao = {
  pixId: string;
  cobrancaId: string;
  pessoaId: string;
  valorCentavos: number;
  competenciaAno: number;
  competenciaMes: number;
  txid: string | null;
};

export type EntradaPixRecebida = {
  mpPaymentId: string;
  valorCentavos: number;
  txid: string | null;
  aprovadoEm: Date;
};

export type ParConciliado = {
  pendente: PixPendenteConciliacao;
  entrada: EntradaPixRecebida;
  criterio: 'txid' | 'valor';
};

export function casarPixNativos(
  pendentes: PixPendenteConciliacao[],
  entradas: EntradaPixRecebida[],
  competenciaDoPagamento: (data: Date) => { ano: number; mes: number },
  idsSemValorAutomatico: ReadonlySet<string> = new Set(),
): ParConciliado[] {
  const pares: ParConciliado[] = [];
  const usadosPix = new Set<string>();
  const usadosEntrada = new Set<string>();

  const porTxid = new Map<string, PixPendenteConciliacao>();
  for (const pendente of pendentes) {
    const chave = normalizarTxid(pendente.txid);
    if (chave && !porTxid.has(chave)) porTxid.set(chave, pendente);
  }

  for (const entrada of entradas) {
    const chave = normalizarTxid(entrada.txid);
    if (!chave) continue;
    const pendente = porTxid.get(chave);
    if (!pendente || usadosPix.has(pendente.pixId) || usadosEntrada.has(entrada.mpPaymentId)) continue;
    if (pendente.valorCentavos !== entrada.valorCentavos) continue;
    pares.push({ pendente, entrada, criterio: 'txid' });
    usadosPix.add(pendente.pixId);
    usadosEntrada.add(entrada.mpPaymentId);
  }

  for (const entrada of entradas) {
    if (usadosEntrada.has(entrada.mpPaymentId) || idsSemValorAutomatico.has(entrada.mpPaymentId)) continue;
    const { ano, mes } = competenciaDoPagamento(entrada.aprovadoEm);
    const candidatos = pendentes.filter(
      (pendente) =>
        !usadosPix.has(pendente.pixId)
        && pendente.valorCentavos === entrada.valorCentavos
        && pendente.competenciaAno === ano
        && pendente.competenciaMes === mes,
    );
    if (candidatos.length !== 1) continue;
    const pendente = candidatos[0]!;
    pares.push({ pendente, entrada, criterio: 'valor' });
    usadosPix.add(pendente.pixId);
    usadosEntrada.add(entrada.mpPaymentId);
  }

  return pares;
}

function porValor<T>(itens: T[], valorDe: (item: T) => number): Map<number, T[]> {
  const grupos = new Map<number, T[]>();
  for (const item of itens) {
    const valor = valorDe(item);
    const grupo = grupos.get(valor);
    if (grupo) grupo.push(item);
    else grupos.set(valor, [item]);
  }
  return grupos;
}

/** Pagamentos que o dono precisa ligar. Entram na fila com 2+ Pix e 2+ cobranças do mesmo valor. Quem já está na fila permanece enquanto ainda houver cobrança aberta daquele valor. */
export function filaPixSemDono(
  pendentes: PixPendenteConciliacao[],
  entradas: EntradaPixRecebida[],
  idsJaNaFila: ReadonlySet<string>,
): EntradaPixRecebida[] {
  const pagamentos = porValor(entradas, (entrada) => entrada.valorCentavos);
  const cobrancas = porValor(pendentes, (pendente) => pendente.valorCentavos);
  const fila: EntradaPixRecebida[] = [];
  for (const entrada of entradas) {
    const quantidadePagamentos = pagamentos.get(entrada.valorCentavos)?.length ?? 0;
    const quantidadeCobrancas = cobrancas.get(entrada.valorCentavos)?.length ?? 0;
    const entraAgora = quantidadePagamentos >= 2 && quantidadeCobrancas >= 2;
    const permanece = idsJaNaFila.has(entrada.mpPaymentId) && quantidadeCobrancas >= 1;
    if (entraAgora || permanece) fila.push(entrada);
  }
  return fila;
}
