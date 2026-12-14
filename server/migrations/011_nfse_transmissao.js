// Transmissão da NFS-e à Sefin Nacional: colunas do resultado e contador de nDPS.
// O número da DPS é reservado (e confirmado) antes do envio e nunca reutilizado:
// uma DPS rejeitada queima o número, o que é permitido; reutilizar gera duplicidade.
module.exports = {
  id: '011_nfse_transmissao',
  up: async (q, h) => {
    for (const [column, definition] of [
      ['serie', 'INT NULL'],
      ['n_dps', 'BIGINT NULL'],
      ['dps_xml', 'MEDIUMTEXT NULL'],
      ['nfse_xml', 'MEDIUMTEXT NULL'],
      ['erro_codigo', 'VARCHAR(30) NULL'],
      ['updated_at', 'TIMESTAMP NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP'],
    ]) {
      await h.addColumn('nfse', column, definition);
    }
    await h.addIndex('nfse', 'uq_nfse_dps', '(ambiente, serie, n_dps)');
    await h.addIndex('nfse', 'idx_nfse_status', '(status, id)');

    await q(`CREATE TABLE IF NOT EXISTS nfse_dps_counter (
      cnpj VARCHAR(14) NOT NULL,
      ambiente VARCHAR(20) NOT NULL,
      serie INT NOT NULL,
      last_n_dps BIGINT NOT NULL DEFAULT 0,
      updated_at TIMESTAMP NULL DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (cnpj, ambiente, serie)
    )`);
  },
};
