const zlib = require('zlib');
const forge = require('node-forge');
const { SignedXml } = require('xml-crypto');

/**
 * Montagem e assinatura da DPS (Declaração de Prestação de Serviço) da NFS-e
 * padrão nacional, para envio à Sefin Nacional.
 *
 * Leiautes: produção usa 1.01 no endpoint atual; a produção restrita
 * (homologação) valida contra o 1.02 (NT SE/CGNFS-e 009) e recusa 1.01.
 * No 1.02, finNFSe e indDest vão na raiz do infDPS (indDest depois do toma).
 * A ordem dos elementos é validada pelo schema: não reordenar.
 */

const NAMESPACE = 'http://www.sped.fazenda.gov.br/nfse';

const escapeXml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

const digits = (value) => String(value ?? '').replace(/\D/g, '');

const tag = (name, value) => (value === null || value === undefined || value === ''
  ? '' : `<${name}>${escapeXml(value)}</${name}>`);

const money = (value) => Number(value || 0).toFixed(2);

/** Identificador da DPS: "DPS" + cLocEmi(7) + tpInsc(1=CPF,2=CNPJ) + inscrição(14) + série(5) + nDPS(15). */
const buildDpsId = ({ municipioIbge, cnpj, serie, nDps }) => {
  const inscricao = digits(cnpj).padStart(14, '0');
  return `DPS${digits(municipioIbge).padStart(7, '0')}2${inscricao}`
    + `${String(serie).padStart(5, '0')}${String(nDps).padStart(15, '0')}`;
};

/** Data/hora de emissão em ISO 8601 com offset de Brasília (-03:00, sem horário de verão). */
const formatDhEmi = (date = new Date()) => {
  const brasilia = new Date(date.getTime() - 3 * 60 * 60 * 1000);
  return `${brasilia.toISOString().slice(0, 19)}-03:00`;
};

/** Competência: último dia do mês de referência da fatura (mes_ref "AAAA-MM") ou da emissão. */
const competencia = (mesRef, date = new Date()) => {
  const match = /^(\d{4})-(\d{2})/.exec(String(mesRef || ''));
  const [ano, mes] = match ? [Number(match[1]), Number(match[2])] : [date.getUTCFullYear(), date.getUTCMonth() + 1];
  const ultimoDia = new Date(Date.UTC(ano, mes, 0)).getUTCDate();
  return `${ano}-${String(mes).padStart(2, '0')}-${String(ultimoDia).padStart(2, '0')}`;
};

// opSimpNac: 1 = não optante, 2 = MEI, 3 = ME/EPP optante pelo Simples Nacional
const OP_SIMP_NAC = { mei: '2', simples_nacional: '3', lucro_presumido: '1', lucro_real: '1' };

/**
 * Monta o XML da DPS (sem assinatura e sem prólogo).
 * prestador: linha de fiscal_settings; tomador: linha de tenants;
 * fatura: { valor, mes_ref }; opcoes: { ambiente, leiaute, serie, nDps, enviarIm, agora }.
 */
const buildDpsXml = ({ prestador, tomador, fatura, opcoes }) => {
  const { ambiente, serie, nDps, enviarIm = false, agora = new Date() } = opcoes;
  const leiaute = opcoes.leiaute || (ambiente === 'producao' ? '1.01' : '1.02');
  const id = buildDpsId({ municipioIbge: prestador.municipio_ibge, cnpj: prestador.cnpj, serie, nDps });
  const opSimpNac = OP_SIMP_NAC[prestador.regime_tributario] || '1';
  const simples = opSimpNac !== '1';

  const regTrib = '<regTrib>'
    + tag('opSimpNac', opSimpNac)
    // regApTribSN é obrigatório para ME/EPP do Simples (rejeição E0166 sem ele)
    + (opSimpNac === '3' ? tag('regApTribSN', '1') : '')
    + tag('regEspTrib', '0')
    + '</regTrib>';

  // A inscrição municipal só vai se o município tiver o cadastro complementar (CNC);
  // enviar sem isso gera a rejeição E0120, por isso o padrão é omitir.
  const prest = '<prest>'
    + tag('CNPJ', digits(prestador.cnpj))
    + (enviarIm ? tag('IM', prestador.inscricao_municipal) : '')
    + regTrib
    + '</prest>';

  const documentoTomador = digits(tomador.cnpj);
  const endereco = (tomador.cep || tomador.logradouro)
    ? '<end><endNac>'
      + tag('cMun', digits(tomador.municipio_ibge))
      + tag('CEP', digits(tomador.cep))
      + '</endNac>'
      + tag('xLgr', tomador.logradouro)
      + tag('nro', tomador.numero || 'S/N')
      + tag('xBairro', tomador.bairro)
      + '</end>'
    : '';
  const toma = '<toma>'
    + (documentoTomador.length === 11 ? tag('CPF', documentoTomador) : tag('CNPJ', documentoTomador))
    + tag('xNome', tomador.razao_social || tomador.name)
    + endereco
    + tag('email', tomador.email_financeiro || tomador.contact_email)
    + '</toma>';

  const serv = '<serv><locPrest>'
    + tag('cLocPrestacao', digits(prestador.municipio_ibge))
    + '</locPrest><cServ>'
    + tag('cTribNac', digits(prestador.codigo_tributacao_nacional))
    + tag('cTribMun', prestador.codigo_tributacao_municipal)
    + tag('xDescServ', prestador.descricao_servico)
    + '</cServ></serv>';

  // Simples Nacional sem retenção: a alíquota não deve ser informada (rejeição E0625)
  const tribMun = '<tribMun>'
    + tag('tribISSQN', '1')
    + tag('tpRetISSQN', '1')
    + (!simples && prestador.aliquota_iss != null ? tag('pAliq', money(prestador.aliquota_iss)) : '')
    + '</tribMun>';
  const valores = '<valores><vServPrest>'
    + tag('vServ', money(fatura.valor))
    + `</vServPrest><trib>${tribMun}<totTrib><indTotTrib>0</indTotTrib></totTrib></trib></valores>`;

  const infDps = `<infDPS Id="${id}">`
    + tag('tpAmb', ambiente === 'producao' ? '1' : '2')
    + tag('dhEmi', formatDhEmi(agora))
    + tag('verAplic', 'SmartMaint-1.0')
    + tag('serie', String(serie))
    + tag('nDPS', String(nDps))
    + tag('dCompet', competencia(fatura.mes_ref, agora))
    + tag('tpEmit', '1')
    + tag('cLocEmi', digits(prestador.municipio_ibge))
    + (leiaute === '1.02' ? tag('finNFSe', '0') : '')
    + prest
    + toma
    // 1.02: destinatário é o próprio tomador (indDest=0), sem grupo dest
    + (leiaute === '1.02' ? tag('indDest', '0') : '')
    + serv
    + valores
    + '</infDPS>';

  return { xml: `<DPS xmlns="${NAMESPACE}" versao="${leiaute}">${infDps}</DPS>`, id, leiaute };
};

/** Extrai chave privada e certificado (PEM) do .pfx A1, para a assinatura XMLDSig. */
const extractPemFromPfx = (pfxBuffer, password) => {
  const asn1 = forge.asn1.fromDer(forge.util.createBuffer(pfxBuffer.toString('binary')));
  const p12 = forge.pkcs12.pkcs12FromAsn1(asn1, password || '');
  const keyBags = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag]
    || p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag];
  const certBags = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag];
  if (!keyBags?.length || !certBags?.length) throw new Error('Certificado A1 sem chave privada ou certificado');
  const certificate = certBags[0].cert;
  return {
    privateKeyPem: forge.pki.privateKeyToPem(keyBags[0].key),
    certificatePem: forge.pki.certificateToPem(certificate),
    expiresAt: certificate.validity.notAfter,
  };
};

/**
 * Assina o infDPS (XMLDSig enveloped, RSA-SHA256, C14N) e devolve o documento
 * completo, com o prólogo UTF-8 que a Sefin exige (rejeição E1229 sem ele).
 */
const signDpsXml = (xml, { privateKeyPem, certificatePem }) => {
  const signer = new SignedXml({
    privateKey: privateKeyPem,
    publicCert: certificatePem,
    signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
    canonicalizationAlgorithm: 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315',
  });
  signer.addReference({
    xpath: "//*[local-name(.)='infDPS']",
    transforms: [
      'http://www.w3.org/2000/09/xmldsig#enveloped-signature',
      'http://www.w3.org/TR/2001/REC-xml-c14n-20010315',
    ],
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
  });
  signer.computeSignature(xml, {
    location: { reference: "//*[local-name(.)='infDPS']", action: 'after' },
  });
  return `<?xml version="1.0" encoding="UTF-8"?>${signer.getSignedXml()}`;
};

const gzipBase64 = (text) => zlib.gzipSync(Buffer.from(text, 'utf8')).toString('base64');
const gunzipBase64 = (base64) => zlib.gunzipSync(Buffer.from(base64, 'base64')).toString('utf8');

/** Número da NFS-e (nNFSe) dentro do XML autorizado devolvido pela Sefin. */
const parseNumeroNfse = (xml) => /<nNFSe>(\d+)<\/nNFSe>/.exec(xml || '')?.[1] || null;

module.exports = {
  buildDpsXml,
  buildDpsId,
  extractPemFromPfx,
  signDpsXml,
  gzipBase64,
  gunzipBase64,
  parseNumeroNfse,
  competencia,
};
