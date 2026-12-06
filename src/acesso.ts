import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { App } from './app.ts';
import { carregarSmtp } from './configuracao.ts';
import { consultar } from './db.ts';
import { normalizarWhatsapp } from './domain/documento.ts';
import { segundoFatorAtivo } from './env.ts';
import { confereHash, gerarHash } from './senha.ts';

export const SESSAO_OCIOSA_MS = 12 * 60 * 60 * 1000;
const OCIOSA_MS = SESSAO_OCIOSA_MS;
const CODIGO_MS = 10 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type Sessao = {
  id: string;
  csrf: string;
  ultimoUsoEm: Date;
};

export type Flash = {
  tipo: 'ok' | 'erro';
  texto: string;
};

export type CanalCodigo = 'whatsapp' | 'email';

type LinhaSessao = {
  id: string;
  csrf: string;
  ultimo_uso_em: Date;
  flash: string | null;
};

type ConfigLogin = {
  usuario_painel: string;
  senha_painel_hash: string;
  email_dono: string;
  telefone_2fa: string | null;
};

const AVISO_LOGIN = 'Usuário ou senha inválidos.';
const TEXTO_WHATSAPP =
  'Seu código de acesso do PagaEu chega na mensagem seguinte. Vale 10 minutos e só pode ser usado uma vez.';
const TEXTO_EMAIL = (codigo: string) =>
  `Seu código de acesso é ${codigo}. Ele vale por 10 minutos e só pode ser usado uma vez.`;

export async function entrarComSenha(
  app: App,
  usuario: string,
  senha: string,
  agora = app.clock(),
): Promise<{ ok: true; sessaoId: string } | { ok: true; codigoId: string; canal: CanalCodigo } | { ok: false; aviso: string }> {
  const linhas = await consultar<ConfigLogin>(
    app.pool,
    'SELECT usuario_painel, senha_painel_hash, email_dono, telefone_2fa FROM configuracao WHERE id = 1',
  );
  const config = linhas[0];
  if (!config || config.usuario_painel !== usuario || !(await confereHash(senha, config.senha_painel_hash))) {
    return { ok: false, aviso: AVISO_LOGIN };
  }
  if (!segundoFatorAtivo(app.env)) {
    const sessaoId = await abrirSessao(app, agora);
    return { ok: true, sessaoId };
  }
  const gerado = await criarCodigo(app, agora);
  const envio = await enviarCodigo(app, config, gerado.codigo);
  if (!envio.ok) return envio;
  return { ok: true, codigoId: gerado.id, canal: envio.canal };
}

export async function confirmarCodigo(
  app: App,
  codigoId: string,
  codigo: string,
  agora = app.clock(),
): Promise<{ ok: true; sessaoId: string } | { ok: false; aviso: string }> {
  const invalido = { ok: false as const, aviso: 'Código inválido ou vencido.' };
  if (!UUID.test(codigoId)) return invalido;
  const linhas = await consultar<{ id: string; codigo_hash: string; expira_em: Date; usado_em: Date | null }>(
    app.pool,
    'SELECT id, codigo_hash, expira_em, usado_em FROM codigo_login WHERE id = $1',
    [codigoId],
  );
  const pendente = linhas[0];
  if (!pendente || pendente.usado_em || agora.getTime() >= pendente.expira_em.getTime()) return invalido;
  if (!(await confereHash(codigo.trim(), pendente.codigo_hash))) return invalido;
  await app.pool.query('UPDATE codigo_login SET usado_em = $1 WHERE id = $2 AND usado_em IS NULL', [agora, codigoId]);
  const sessaoId = await abrirSessao(app, agora);
  return { ok: true, sessaoId };
}

export async function reenviarCodigo(
  app: App,
  codigoId: string,
  agora = app.clock(),
): Promise<{ ok: true; codigoId: string; canal: CanalCodigo } | { ok: false; aviso: string }> {
  if (!UUID.test(codigoId)) return { ok: false, aviso: 'Entre novamente com usuário e senha.' };
  const existe = await app.pool.query('SELECT 1 FROM codigo_login WHERE id = $1', [codigoId]);
  if (!existe.rowCount) return { ok: false, aviso: 'Entre novamente com usuário e senha.' };
  const config = await consultar<ConfigLogin>(
    app.pool,
    'SELECT usuario_painel, senha_painel_hash, email_dono, telefone_2fa FROM configuracao WHERE id = 1',
  );
  const atual = config[0];
  if (!atual) return { ok: false, aviso: 'E-mail do dono não configurado.' };
  const gerado = await criarCodigo(app, agora);
  const envio = await enviarCodigo(app, atual, gerado.codigo);
  if (!envio.ok) return { ok: false, aviso: envio.aviso.includes('WhatsApp') ? envio.aviso : 'Não foi possível reenviar o código.' };
  return { ok: true, codigoId: gerado.id, canal: envio.canal };
}

async function criarCodigo(app: App, agora: Date): Promise<{ id: string; codigo: string }> {
  const codigo = randomInt(0, 1_000_000).toString().padStart(6, '0');
  const id = randomUUID();
  await app.pool.query(`UPDATE codigo_login SET usado_em = $1 WHERE usado_em IS NULL`, [agora]);
  await app.pool.query(`INSERT INTO codigo_login (id, codigo_hash, expira_em) VALUES ($1, $2, $3)`, [
    id,
    await gerarHash(codigo),
    new Date(agora.getTime() + CODIGO_MS),
  ]);
  return { id, codigo };
}

async function enviarCodigo(
  app: App,
  config: ConfigLogin,
  codigo: string,
): Promise<{ ok: true; canal: CanalCodigo } | { ok: false; aviso: string }> {
  const telefone = config.telefone_2fa ? normalizarWhatsapp(config.telefone_2fa) : null;
  if (telefone) {
    const explicacao = await app.evolution.enviarTexto(telefone, TEXTO_WHATSAPP);
    if (explicacao.ok) {
      const whatsapp = await app.evolution.enviarTexto(telefone, codigo);
      if (whatsapp.ok) return { ok: true, canal: 'whatsapp' };
    }
  }
  const smtp = await carregarSmtp(app.pool);
  const envio = await app.correio.enviar(smtp, {
    to: config.email_dono,
    subject: 'Código de acesso do PagaEu',
    text: TEXTO_EMAIL(codigo),
  });
  if (envio.ok) return { ok: true, canal: 'email' };
  if (telefone) {
    return {
      ok: false,
      aviso: 'Não foi possível enviar o código por WhatsApp nem por e-mail. Use a chave de emergência no servidor se o Evolution ou o SMTP estiverem fora.',
    };
  }
  return { ok: false, aviso: 'Não foi possível enviar o código por e-mail. Use a chave de emergência no servidor se o SMTP estiver fora.' };
}

async function abrirSessao(app: App, agora: Date): Promise<string> {
  const id = randomUUID();
  const csrf = randomBytes(24).toString('hex');
  await app.pool.query('INSERT INTO sessao (id, csrf, ultimo_uso_em) VALUES ($1, $2, $3)', [id, csrf, agora]);
  return id;
}

export async function lerSessao(app: App, id: string, agora = app.clock()): Promise<Sessao | null> {
  if (!UUID.test(id)) return null;
  const linhas = await consultar<LinhaSessao>(app.pool, 'SELECT id, csrf, ultimo_uso_em, flash FROM sessao WHERE id = $1', [id]);
  const sessao = linhas[0];
  if (!sessao) return null;
  if (agora.getTime() - sessao.ultimo_uso_em.getTime() > OCIOSA_MS) {
    await app.pool.query('DELETE FROM sessao WHERE id = $1', [id]);
    return null;
  }
  await app.pool.query('UPDATE sessao SET ultimo_uso_em = $1 WHERE id = $2', [agora, id]);
  return { id: sessao.id, csrf: sessao.csrf, ultimoUsoEm: agora };
}

export async function encerrarSessao(app: App, id: string): Promise<void> {
  await app.pool.query('DELETE FROM sessao WHERE id = $1', [id]);
}

export async function definirFlash(app: App, sessaoId: string, flash: Flash): Promise<void> {
  await app.pool.query('UPDATE sessao SET flash = $1 WHERE id = $2', [JSON.stringify(flash), sessaoId]);
}

export async function pegarFlash(app: App, sessaoId: string): Promise<Flash | null> {
  const linhas = await consultar<{ flash: string | null }>(app.pool, 'SELECT flash FROM sessao WHERE id = $1', [sessaoId]);
  const texto = linhas[0]?.flash;
  if (!texto) return null;
  await app.pool.query('UPDATE sessao SET flash = NULL WHERE id = $1', [sessaoId]);
  try {
    const flash = JSON.parse(texto) as Flash;
    if (flash.tipo !== 'ok' && flash.tipo !== 'erro') return null;
    return flash;
  } catch {
    return null;
  }
}
