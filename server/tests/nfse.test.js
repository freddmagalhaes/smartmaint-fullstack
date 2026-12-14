// Testes locais da transmissão NFS-e: sem MySQL, sem rede e sem dados reais.
// O certificado é autogerado em tempo de teste e o transporte é simulado.
process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const forge = require('node-forge');
const { SignedXml } = require('xml-crypto');
const {
  buildDpsXml, buildDpsId, extractPemFromPfx, signDpsXml, gzipBase64, gunzipBase64,
} = require('../utils/nfseDps');
const { transmitDps, baseUrlFor } = require('../utils/nfseClient');
const { processPendingNfse } = require('../utils/nfse');

const prestador = {
  cnpj: '11222333000181',
  razao_social: 'Prestador de Teste Ltda',
  inscricao_municipal: '123456',
  municipio_ibge: '3106200',
  regime_tributario: 'simples_nacional',
  codigo_tributacao_nacional: '010701',
  codigo_tributacao_municipal: null,
  aliquota_iss: 2,
  descricao_servico: 'Licença de uso de software SmartMaint',
};

const tomador = {
  name: 'Cliente Teste',
  razao_social: 'Cliente Teste Ltda',
  cnpj: '44555666000199',
  email_financeiro: 'financeiro@cliente-teste.example',
  cep: '30110000',
  logradouro: 'Rua de Teste',
  numero: '100',
  bairro: 'Centro',
  municipio_ibge: '3106200',
};

const fatura = { valor: 199.9, mes_ref: '2026-12' };

/** Certificado A1 de mentira (.pfx autogerado), só para assinar nos testes. */
const makeTestPfx = (password = 'senha-teste') => {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01';
  cert.validity.notBefore = new Date();
  cert.validity.notAfter = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
  const attrs = [{ name: 'commonName', value: 'Prestador de Teste:11222333000181' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, cert, password);
  return Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary');
};

test('monta a DPS de homologação no leiaute 1.02, na ordem do schema', () => {
  const { xml, id, leiaute } = buildDpsXml({
    prestador, tomador, fatura,
    opcoes: { ambiente: 'homologacao', serie: 1, nDps: 42, agora: new Date('2026-12-14T15:00:00Z') },
  });
  assert.equal(leiaute, '1.02');
  assert.equal(id, 'DPS310620021122233300018100001000000000000042');
  assert.match(xml, /versao="1\.02"/);
  assert.match(xml, /<tpAmb>2<\/tpAmb>/);
  assert.match(xml, /<dhEmi>2026-12-14T12:00:00-03:00<\/dhEmi>/);
  assert.match(xml, /<dCompet>2026-12-31<\/dCompet>/);
  assert.match(xml, /<finNFSe>0<\/finNFSe>/);
  assert.match(xml, /<indDest>0<\/indDest>/);
  // Simples Nacional: regApTribSN presente, alíquota e IM omitidas (E0166/E0625/E0120)
  assert.match(xml, /<opSimpNac>3<\/opSimpNac><regApTribSN>1<\/regApTribSN><regEspTrib>0<\/regEspTrib>/);
  assert.doesNotMatch(xml, /<pAliq>/);
  assert.doesNotMatch(xml, /<IM>/);
  assert.match(xml, /<vServ>199\.90<\/vServ>/);
  const ordem = ['tpAmb', 'dhEmi', 'verAplic', 'serie', 'nDPS', 'dCompet', 'tpEmit', 'cLocEmi',
    'prest', 'toma', 'indDest', 'serv', 'valores'];
  const posicoes = ordem.map((nome) => xml.indexOf(`<${nome}>`));
  assert.deepEqual(posicoes, [...posicoes].sort((a, b) => a - b));
});

test('monta a DPS de produção no leiaute 1.01, sem finNFSe/indDest', () => {
  const { xml, leiaute } = buildDpsXml({
    prestador: { ...prestador, regime_tributario: 'lucro_presumido' },
    tomador, fatura,
    opcoes: { ambiente: 'producao', serie: 1, nDps: 1, enviarIm: true },
  });
  assert.equal(leiaute, '1.01');
  assert.match(xml, /<tpAmb>1<\/tpAmb>/);
  assert.doesNotMatch(xml, /finNFSe|indDest/);
  assert.match(xml, /<IM>123456<\/IM>/);
  assert.match(xml, /<opSimpNac>1<\/opSimpNac><regEspTrib>0<\/regEspTrib>/);
  assert.match(xml, /<pAliq>2\.00<\/pAliq>/);
});

test('identificador da DPS tem 45 caracteres e série/número com zeros', () => {
  const id = buildDpsId({ municipioIbge: '3550308', cnpj: '11222333000181', serie: 1, nDps: 7 });
  assert.equal(id.length, 45);
  assert.equal(id, 'DPS355030821122233300018100001000000000000007');
});

test('assina a DPS com o certificado e a assinatura verifica', () => {
  const pem = extractPemFromPfx(makeTestPfx(), 'senha-teste');
  assert.ok(pem.expiresAt > new Date());
  const { xml } = buildDpsXml({
    prestador, tomador, fatura, opcoes: { ambiente: 'homologacao', serie: 1, nDps: 1 },
  });
  const signed = signDpsXml(xml, pem);
  assert.ok(signed.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
  assert.match(signed, /rsa-sha256/);
  assert.match(signed, /<X509Certificate>/);

  const verifier = new SignedXml({ publicCert: pem.certificatePem });
  verifier.loadSignature(/<Signature[\s\S]*<\/Signature>/.exec(signed)[0]);
  assert.equal(verifier.checkSignature(signed), true);
  // Documento adulterado não verifica
  assert.equal(verifier.checkSignature(signed.replace('199.90', '1.00')), false);
});

test('transmite a DPS em gzip+base64 e lê a autorização', async () => {
  const nfseXml = '<NFSe><infNFSe><nNFSe>123</nNFSe></infNFSe></NFSe>';
  let captured;
  const transport = async ({ url, body }) => {
    captured = { url, dpsXml: gunzipBase64(body.dpsXmlGZipB64) };
    return {
      status: 201,
      json: { chaveAcesso: '3106200'.padEnd(50, '0'), nfseXmlGZipB64: gzipBase64(nfseXml) },
      text: '',
    };
  };
  const resposta = await transmitDps({
    signedXml: '<DPS/>', ambiente: 'homologacao', transport,
  });
  assert.equal(captured.url, 'https://sefin.producaorestrita.nfse.gov.br/SefinNacional/nfse');
  assert.equal(captured.dpsXml, '<DPS/>');
  assert.equal(resposta.ok, true);
  assert.equal(resposta.numero, '123');
  assert.equal(resposta.nfseXml, nfseXml);
  assert.equal(baseUrlFor({ ambiente: 'producao' }), 'https://sefin.nfse.gov.br');
});

test('rejeição da Sefin vira resultado com código e mensagem', async () => {
  const transport = async () => ({
    status: 422,
    json: { erros: [{ codigo: 'E0120', mensagem: 'IM do prestador não deve ser informada' }] },
    text: '',
  });
  const resposta = await transmitDps({ signedXml: '<DPS/>', ambiente: 'homologacao', transport });
  assert.deepEqual(resposta, {
    ok: false, rejeitada: true, codigo: 'E0120', mensagem: 'IM do prestador não deve ser informada',
  });
});

test('erro 5xx lança exceção para a nota continuar pendente', async () => {
  const transport = async () => ({ status: 503, json: null, text: 'indisponível' });
  await assert.rejects(
    transmitDps({ signedXml: '<DPS/>', ambiente: 'homologacao', transport }),
    /HTTP 503/
  );
});

/** Banco simulado em memória, só com as consultas que a fila faz. */
const makeFakeDb = (notas) => {
  const state = { notas, contador: 0, updates: [] };
  const query = async (sql, params) => {
    if (sql.includes('FROM nfse n')) return state.notas.filter((n) => n.status === 'Pendente');
    if (sql.includes('attempts = attempts + 1')) {
      const nota = state.notas.find((n) => n.id === params[0] && n.status === 'Pendente');
      if (nota) nota.attempts += 1;
      return { affectedRows: nota ? 1 : 0 };
    }
    if (sql.includes('INSERT INTO nfse_dps_counter')) { state.contador += 1; return { affectedRows: 1 }; }
    if (sql.includes('SELECT last_n_dps')) return [{ last_n_dps: state.contador }];
    if (sql.startsWith('UPDATE nfse SET')) {
      state.updates.push({ sql, params });
      const nota = state.notas.find((n) => n.id === params[params.length - 1]);
      if (sql.includes("status = 'Emitida'")) Object.assign(nota, { status: 'Emitida', numero: params[0], chave_acesso: params[1] });
      if (sql.includes("status = 'Erro'")) Object.assign(nota, { status: 'Erro', erro_codigo: params[0], error_message: params[1] });
      if (sql.includes('dps_xml = ?')) Object.assign(nota, { serie: params[0], n_dps: params[1], dps_id: params[2], dps_xml: params[3] });
      return { affectedRows: 1 };
    }
    throw new Error(`consulta não simulada: ${sql}`);
  };
  return { query, state };
};

const notaPendente = () => ({
  id: 1, status: 'Pendente', attempts: 0, dps_xml: null, ...tomador, ...fatura,
});

const depsBase = (extra) => ({
  config: { enabled: true, ambiente: 'homologacao', serie: 1, enviarIm: false, certPassword: 'senha-teste' },
  settings: prestador,
  pfx: makeTestPfx(),
  ...extra,
});

test('com NFSE_ENABLED=false não transmite nada', async () => {
  let chamou = false;
  const resultado = await processPendingNfse({
    config: { enabled: false, ambiente: 'homologacao' },
    transport: async () => { chamou = true; },
  });
  assert.equal(resultado.skipped, 'desativado');
  assert.equal(chamou, false);
});

test('processa a fila: autoriza, grava chave/XML e reserva o nDPS', async () => {
  const db = makeFakeDb([notaPendente()]);
  const transport = async () => ({
    status: 201,
    json: {
      chaveAcesso: '3106200'.padEnd(50, '1'),
      nfseXmlGZipB64: gzipBase64('<NFSe><infNFSe><nNFSe>77</nNFSe></infNFSe></NFSe>'),
    },
    text: '',
  });
  const resultado = await processPendingNfse(depsBase({ query: db.query, transport }));
  assert.deepEqual(resultado, { processed: 1, emitted: 1, rejected: 0 });
  const [nota] = db.state.notas;
  assert.equal(nota.status, 'Emitida');
  assert.equal(nota.numero, '77');
  assert.equal(nota.n_dps, 1);
  assert.match(nota.dps_xml, /<Signature/);
});

test('rejeição marca a nota como Erro com o código da Sefin', async () => {
  const db = makeFakeDb([notaPendente()]);
  const transport = async () => ({
    status: 400,
    json: { erros: [{ codigo: 'E0310', mensagem: 'Código de tributação inválido' }] },
    text: '',
  });
  const resultado = await processPendingNfse(depsBase({ query: db.query, transport }));
  assert.deepEqual(resultado, { processed: 1, emitted: 0, rejected: 1 });
  assert.equal(db.state.notas[0].status, 'Erro');
  assert.equal(db.state.notas[0].erro_codigo, 'E0310');
});

test('falha de rede mantém Pendente e o retry reenvia a mesma DPS', async () => {
  const db = makeFakeDb([notaPendente()]);
  const semRede = async () => { throw new Error('ECONNRESET'); };
  const primeira = await processPendingNfse(depsBase({ query: db.query, transport: semRede }));
  assert.deepEqual(primeira, { processed: 1, emitted: 0, rejected: 0 });
  assert.equal(db.state.notas[0].status, 'Pendente');
  const dpsOriginal = db.state.notas[0].dps_xml;
  assert.ok(dpsOriginal);

  let reenviada;
  const comRede = async ({ body }) => {
    reenviada = gunzipBase64(body.dpsXmlGZipB64);
    return {
      status: 201,
      json: { chaveAcesso: '3106200'.padEnd(50, '2'), nfseXmlGZipB64: gzipBase64('<NFSe/>') },
      text: '',
    };
  };
  const segunda = await processPendingNfse(depsBase({ query: db.query, transport: comRede }));
  assert.equal(segunda.emitted, 1);
  assert.equal(reenviada, dpsOriginal);
  assert.equal(db.state.contador, 1); // nenhum número novo foi queimado no retry
});
