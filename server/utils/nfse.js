const fs = require('fs');
const tls = require('tls');
const { config } = require('../config');

/**
 * Preparação da NFS-e padrão nacional (Emissor Nacional / Sefin Nacional).
 *
 * O sistema guarda os dados fiscais do prestador, coleta os dados do tomador
 * (cliente), enfileira uma NFS-e "Pendente" para cada fatura paga e, com
 * NFSE_ENABLED=true, transmite a DPS assinada à Sefin Nacional (produção
 * restrita em homologação). A ativação exige CNPJ, certificado A1 ICP-Brasil
 * e cadastro municipal confirmados.
 */

// Campos do prestador exigidos para emitir
const REQUIRED_FISCAL_FIELDS = {
  cnpj: 'CNPJ do prestador',
  razao_social: 'Razão social',
  inscricao_municipal: 'Inscrição municipal',
  municipio_ibge: 'Código IBGE do município',
  regime_tributario: 'Regime tributário',
  codigo_tributacao_nacional: 'Código de tributação nacional (item da LC 116)',
  aliquota_iss: 'Alíquota de ISS',
  descricao_servico: 'Descrição do serviço',
};

const loadCertificate = () => {
  if (config.nfse.certBase64) return Buffer.from(config.nfse.certBase64, 'base64');
  if (config.nfse.certPath && fs.existsSync(config.nfse.certPath)) return fs.readFileSync(config.nfse.certPath);
  return null;
};

/** Verifica se o certificado A1 (.pfx) abre com a senha informada, sem expor o conteúdo. */
const checkCertificate = () => {
  const pfx = loadCertificate();
  if (!pfx) return { ok: false, message: 'Certificado A1 não configurado (NFSE_CERT_BASE64 ou NFSE_CERT_PATH)' };
  try {
    tls.createSecureContext({ pfx, passphrase: config.nfse.certPassword || '' });
    return { ok: true, message: 'Certificado A1 carregado' };
  } catch (err) {
    return { ok: false, message: `Certificado inválido ou senha incorreta (${err.message})` };
  }
};

/** Lista o que falta para emitir: usada no painel fiscal do backoffice. */
const getReadiness = (settings) => {
  const checks = Object.entries(REQUIRED_FISCAL_FIELDS).map(([field, label]) => ({
    item: label,
    ok: settings?.[field] !== null && settings?.[field] !== undefined && settings?.[field] !== '',
  }));
  const cert = checkCertificate();
  checks.push({ item: cert.message, ok: cert.ok });
  checks.push({ item: `Ambiente: ${config.nfse.ambiente === 'producao' ? 'produção' : 'homologação (produção restrita)'}`, ok: true });
  checks.push({ item: config.nfse.enabled ? 'Emissão ativada (NFSE_ENABLED=true)' : 'Emissão desativada (NFSE_ENABLED=false)', ok: config.nfse.enabled });
  return { ready: checks.every((c) => c.ok), checks };
};

/** Enfileira a NFS-e de uma fatura paga (idempotente). Chamado dentro da transação da baixa. */
const enqueueForInvoice = async (q, invoice) => {
  await q(
    'INSERT IGNORE INTO nfse (invoice_id, tenant_id, valor, ambiente) VALUES (?, ?, ?, ?)',
    [invoice.id, invoice.tenant_id, invoice.valor, config.nfse.ambiente]
  );
};

module.exports = { getReadiness, enqueueForInvoice, REQUIRED_FISCAL_FIELDS };

const { buildDpsXml, extractPemFromPfx, signDpsXml } = require('./nfseDps');
const { transmitDps, httpsTransport } = require('./nfseClient');
const logger = require('./logger');

/**
 * Processa a fila de NFS-e pendentes: reserva o número da DPS, monta e assina o
 * XML, transmite à Sefin Nacional e grava o resultado. Com NFSE_ENABLED=false
 * (padrão) não transmite nada. Dependências injetáveis para testes locais.
 */
const processPendingNfse = async (deps = {}) => {
  const nfseConfig = deps.config || config.nfse;
  if (!nfseConfig.enabled) return { processed: 0, emitted: 0, rejected: 0, skipped: 'desativado' };

  const query = deps.query || (async (sql, params) => (await require('../db').query(sql, params))[0]);
  const settings = deps.settings || (await query('SELECT * FROM fiscal_settings WHERE id = 1'))[0] || {};
  const missing = Object.keys(REQUIRED_FISCAL_FIELDS).filter((field) => !settings[field]);
  const pfx = deps.pfx || loadCertificate();
  if (missing.length || !pfx) {
    logger.warn({ missing, cert: Boolean(pfx) }, 'NFS-e ativada, mas faltam dados fiscais ou certificado A1');
    return { processed: 0, emitted: 0, rejected: 0, skipped: 'configuracao-incompleta' };
  }

  const pem = deps.pem || extractPemFromPfx(pfx, nfseConfig.certPassword);
  const transport = deps.transport || httpsTransport({
    pfx, passphrase: nfseConfig.certPassword, timeoutMs: nfseConfig.timeoutMs,
  });
  const limit = deps.limit || 20;
  const pendentes = await query(
    `SELECT n.*, i.mes_ref, t.name, t.razao_social, t.cnpj, t.email_financeiro, t.contact_email,
            t.cep, t.logradouro, t.numero, t.bairro, t.municipio_ibge
       FROM nfse n JOIN invoices i ON i.id = n.invoice_id JOIN tenants t ON t.id = n.tenant_id
      WHERE n.status = 'Pendente' AND n.ambiente = ? ORDER BY n.id LIMIT ?`,
    [nfseConfig.ambiente, limit]
  );

  const result = { processed: 0, emitted: 0, rejected: 0 };
  for (const nota of pendentes) {
    // Reivindica a nota: outra instância processando a mesma linha perde a corrida
    const claim = await query(
      "UPDATE nfse SET attempts = attempts + 1 WHERE id = ? AND status = 'Pendente'", [nota.id]
    );
    if (!claim.affectedRows) continue;
    result.processed += 1;

    try {
      let signedXml = nota.dps_xml;
      if (!signedXml) {
        // Reserva o nDPS antes do envio e grava a DPS assinada: retry de rede
        // reenvia o mesmo documento, sem reutilizar número em outra nota
        await query(
          `INSERT INTO nfse_dps_counter (cnpj, ambiente, serie, last_n_dps) VALUES (?, ?, ?, 1)
           ON DUPLICATE KEY UPDATE last_n_dps = last_n_dps + 1`,
          [settings.cnpj, nfseConfig.ambiente, nfseConfig.serie]
        );
        const [{ last_n_dps: nDps }] = await query(
          'SELECT last_n_dps FROM nfse_dps_counter WHERE cnpj = ? AND ambiente = ? AND serie = ?',
          [settings.cnpj, nfseConfig.ambiente, nfseConfig.serie]
        );
        const { xml, id } = buildDpsXml({
          prestador: settings,
          tomador: nota,
          fatura: nota,
          opcoes: { ambiente: nfseConfig.ambiente, serie: nfseConfig.serie, nDps, enviarIm: nfseConfig.enviarIm },
        });
        signedXml = signDpsXml(xml, pem);
        await query(
          'UPDATE nfse SET serie = ?, n_dps = ?, dps_id = ?, dps_xml = ? WHERE id = ?',
          [nfseConfig.serie, nDps, id, signedXml, nota.id]
        );
      }

      const resposta = await transmitDps({
        signedXml, ambiente: nfseConfig.ambiente, apiUrl: nfseConfig.apiUrl, transport,
      });
      if (resposta.ok) {
        await query(
          `UPDATE nfse SET status = 'Emitida', numero = ?, chave_acesso = ?, nfse_xml = ?,
                  erro_codigo = NULL, error_message = NULL, emitted_at = NOW() WHERE id = ?`,
          [resposta.numero, resposta.chaveAcesso, resposta.nfseXml, nota.id]
        );
        result.emitted += 1;
      } else {
        await query(
          "UPDATE nfse SET status = 'Erro', erro_codigo = ?, error_message = ? WHERE id = ?",
          [resposta.codigo, resposta.mensagem, nota.id]
        );
        result.rejected += 1;
      }
    } catch (err) {
      // Rede/timeout/5xx: continua Pendente para a próxima rodada tentar de novo
      logger.error({ err, nfseId: nota.id }, 'falha ao transmitir NFS-e');
      await query('UPDATE nfse SET error_message = ? WHERE id = ?', [String(err.message).slice(0, 2000), nota.id]);
    }
  }
  return result;
};

/** Rotina periódica de emissão; só roda com NFSE_ENABLED=true. */
const startNfseScheduler = () => {
  if (!config.nfse.enabled) return null;
  const run = () => processPendingNfse()
    .then((r) => { if (r.processed) logger.info(r, 'rotina de NFS-e'); })
    .catch((err) => logger.error({ err }, 'falha na rotina de NFS-e'));
  run();
  const timer = setInterval(run, 15 * 60 * 1000);
  timer.unref();
  return timer;
};

module.exports.processPendingNfse = processPendingNfse;
module.exports.startNfseScheduler = startNfseScheduler;
