// Baixa manual protegida: registra forma de recebimento, observação, autor e momento
// da baixa feita pelo backoffice, para distinguir do pagamento via Stripe e permitir estorno.
module.exports = {
  id: '012_baixa_manual',
  up: async (q, h) => {
    for (const [column, definition] of [
      ['baixa_manual_motivo', 'VARCHAR(30) NULL'],
      ['baixa_manual_obs', 'VARCHAR(500) NULL'],
      ['baixa_manual_por', 'VARCHAR(255) NULL'],
      ['baixa_manual_em', 'DATETIME NULL'],
    ]) {
      await h.addColumn('invoices', column, definition);
    }
  },
};
