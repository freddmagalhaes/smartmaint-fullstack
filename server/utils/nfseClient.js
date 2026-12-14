const https = require('https');
const { gzipBase64, gunzipBase64, parseNumeroNfse } = require('./nfseDps');

/**
 * Cliente da API da Sefin Nacional (NFS-e padrão nacional).
 * Emissão síncrona: POST /SefinNacional/nfse com { dpsXmlGZipB64 } sobre mTLS
 * com o certificado A1; 201 devolve { chaveAcesso, nfseXmlGZipB64 } e as
 * rejeições de negócio chegam como 4xx com { erros: [{ codigo, mensagem }] }.
 * O transporte é injetável para testes locais sem rede nem certificado real.
 */

const BASE_URLS = {
  homologacao: 'https://sefin.producaorestrita.nfse.gov.br',
  producao: 'https://sefin.nfse.gov.br',
};

const baseUrlFor = ({ ambiente, apiUrl }) => (apiUrl || BASE_URLS[ambiente] || BASE_URLS.homologacao).replace(/\/$/, '');

/** Transporte real: HTTPS com mTLS usando o .pfx A1. */
const httpsTransport = ({ pfx, passphrase, timeoutMs = 30000 }) => ({ url, body }) => new Promise((resolve, reject) => {
  const target = new URL(url);
  const payload = JSON.stringify(body);
  const req = https.request({
    hostname: target.hostname,
    port: target.port || 443,
    path: target.pathname,
    method: 'POST',
    agent: new https.Agent({ pfx, passphrase: passphrase || '' }),
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    timeout: timeoutMs,
  }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch { /* resposta não-JSON: tratada pelo chamador */ }
      resolve({ status: res.statusCode, json, text });
    });
  });
  req.on('timeout', () => req.destroy(new Error('Tempo esgotado ao falar com a Sefin Nacional')));
  req.on('error', reject);
  req.end(payload);
});

/**
 * Transmite a DPS assinada. Devolve:
 * { ok: true, chaveAcesso, numero, nfseXml } em caso de autorização, ou
 * { ok: false, rejeitada: true, codigo, mensagem } em rejeição de negócio (4xx).
 * Erro de rede/timeout/5xx lança exceção: a nota continua pendente para retry,
 * sem reutilizar o número da DPS já reservado.
 */
const transmitDps = async ({ signedXml, ambiente, apiUrl, transport }) => {
  const url = `${baseUrlFor({ ambiente, apiUrl })}/SefinNacional/nfse`;
  const response = await transport({ url, body: { dpsXmlGZipB64: gzipBase64(signedXml) } });

  if (response.status >= 200 && response.status < 300 && response.json?.chaveAcesso) {
    const nfseXml = response.json.nfseXmlGZipB64 ? gunzipBase64(response.json.nfseXmlGZipB64) : null;
    return {
      ok: true,
      chaveAcesso: response.json.chaveAcesso,
      numero: parseNumeroNfse(nfseXml),
      nfseXml,
    };
  }

  if (response.status >= 400 && response.status < 500) {
    const erros = response.json?.erros || response.json?.errors || [];
    const primeiro = erros[0] || {};
    return {
      ok: false,
      rejeitada: true,
      codigo: primeiro.codigo || primeiro.code || `HTTP_${response.status}`,
      mensagem: erros.map((e) => e.mensagem || e.message).filter(Boolean).join('; ')
        || response.text?.slice(0, 500) || 'Rejeitada pela Sefin Nacional',
    };
  }

  throw new Error(`Sefin Nacional respondeu HTTP ${response.status}`);
};

module.exports = { transmitDps, httpsTransport, baseUrlFor, BASE_URLS };
