const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setupDatabase, login, api, teardown } = require('./helpers');

let db;
let rootToken;
let adminToken;

before(async () => {
  await setupDatabase();
  db = require('../db');
  rootToken = await login('root@test.com');
  adminToken = await login('admin@acme.com');
});

after(teardown);

const criarFatura = async (vencimento = '2099-01-10') => {
  const [r] = await db.query(
    "INSERT INTO invoices (tenant_id, valor, vencimento, status, mes_ref) VALUES ('acme', 150, ?, 'Pendente', '12/2026')",
    [vencimento]
  );
  return r.insertId;
};

describe('baixa manual protegida', () => {
  it('recusa baixa sem motivo ou com motivo inválido', async () => {
    const id = await criarFatura();
    assert.equal((await api(rootToken).put(`/api/admin/invoices/${id}/status`).send({ status: 'Paga' })).status, 400);
    assert.equal((await api(rootToken).put(`/api/admin/invoices/${id}/status`).send({ status: 'Paga', motivo: 'cheque' })).status, 400);
    const [[inv]] = await db.query('SELECT status FROM invoices WHERE id = ?', [id]);
    assert.equal(inv.status, 'Pendente');
  });

  it('baixa com motivo registra autor, observação e auditoria', async () => {
    const id = await criarFatura();
    const res = await api(rootToken).put(`/api/admin/invoices/${id}/status`)
      .send({ status: 'Paga', motivo: 'pix', obs: 'comprovante recebido' });
    assert.equal(res.status, 200);
    const [[inv]] = await db.query('SELECT * FROM invoices WHERE id = ?', [id]);
    assert.equal(inv.status, 'Paga');
    assert.equal(inv.baixa_manual_motivo, 'pix');
    assert.equal(inv.baixa_manual_obs, 'comprovante recebido');
    assert.ok(inv.baixa_manual_por);
    assert.ok(inv.baixa_manual_em);
    const [[log]] = await db.query(
      "SELECT changes FROM audit_logs WHERE action = 'baixa_manual' AND entity_id = ?", [String(id)]
    );
    assert.ok(log, 'baixa manual fica no log de auditoria');
    assert.match(JSON.stringify(log.changes), /pix/);
  });

  it('estorno de baixa manual exige motivo e volta ao status pelo vencimento', async () => {
    const id = await criarFatura('2020-01-10'); // vencida
    await api(rootToken).put(`/api/admin/invoices/${id}/status`).send({ status: 'Paga', motivo: 'boleto' });
    assert.equal((await api(rootToken).put(`/api/admin/invoices/${id}/status`).send({ status: 'Pendente' })).status, 400);
    const res = await api(rootToken).put(`/api/admin/invoices/${id}/status`)
      .send({ status: 'Pendente', motivo: 'baixa feita por engano' });
    assert.equal(res.status, 200);
    const [[inv]] = await db.query('SELECT * FROM invoices WHERE id = ?', [id]);
    assert.equal(inv.status, 'Atrasada');
    assert.equal(inv.paid_at, null);
    assert.equal(inv.baixa_manual_motivo, null);
    const [[log]] = await db.query(
      "SELECT id FROM audit_logs WHERE action = 'estorno_baixa_manual' AND entity_id = ?", [String(id)]
    );
    assert.ok(log, 'estorno fica no log de auditoria');
  });

  it('fatura paga via Stripe não pode ser estornada pelo backoffice', async () => {
    const id = await criarFatura();
    await db.query("UPDATE invoices SET status = 'Paga', paid_at = NOW(), stripe_session_id = 'cs_test_x' WHERE id = ?", [id]);
    const res = await api(rootToken).put(`/api/admin/invoices/${id}/status`)
      .send({ status: 'Pendente', motivo: 'tentativa de estorno' });
    assert.equal(res.status, 400);
    const [[inv]] = await db.query('SELECT status FROM invoices WHERE id = ?', [id]);
    assert.equal(inv.status, 'Paga');
  });

  it('cliente não acessa a baixa manual do backoffice', async () => {
    const id = await criarFatura();
    const res = await api(adminToken).put(`/api/admin/invoices/${id}/status`).send({ status: 'Paga', motivo: 'pix' });
    assert.equal(res.status, 403);
  });
});
