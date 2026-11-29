import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import bcrypt from 'bcryptjs';

const connection = process.env.TEST_DATABASE_URL;
assert.ok(connection, 'Isi TEST_DATABASE_URL untuk database uji lokal yang sudah dimigrasi.');
const url = new URL(connection);
assert.ok(
  ['postgres:', 'postgresql:'].includes(url.protocol) &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
    /_(qa|test)$/.test(url.pathname),
  'Gunakan PostgreSQL lokal dengan nama database berakhiran _qa atau _test.',
);
process.env.DATABASE_URL = connection;
process.env.JWT_SECRET = randomUUID() + randomUUID();
process.env.NODE_ENV = 'test';

const { app } = await import('../src/app.js');
const { pool, query } = await import('../src/db.js');
const suffix = randomUUID().slice(0, 8);
const date = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta' }).format();
const server = app.listen(0, '127.0.0.1');

try {
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api/v1/`;
  const password = randomUUID();
  const hash = await bcrypt.hash(password, 10);
  const tokens = {};

  async function request(path, { method = 'GET', role, body, status = 200 } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(role && { Authorization: 'Bearer ' + tokens[role] }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${result.error?.message ?? ''}`);
    return result;
  }

  for (const role of ['owner_manager', 'inventory', 'produksi', 'qc']) {
    const username = `t07-${role}-${suffix}`;
    const email = `${username}@maltajaya.test`;
    await query('INSERT INTO users (username, email, full_name, password_hash, role) VALUES ($1, $2, $1, $3, $4)',
      [username, email, hash, role]);
    const login = await request('auth/login', { method: 'POST', body: { email, password } });
    tokens[role] = login.data.access_token;
  }

  const { rows: [worker] } = await query(
    "INSERT INTO employees (employee_code, full_name, employment_type) VALUES ($1, 'Perajin uji T07', 'borongan') RETURNING id",
    ['T07-' + suffix],
  );
  const artisans = await request('production-qc/artisans?limit=100', { role: 'produksi' });
  const choice = artisans.data.find((row) => row.id === worker.id);
  assert.deepEqual(choice, { id: worker.id, employee_code: 'T07-' + suffix, full_name: 'Perajin uji T07' });
  await request('production-qc/artisans', { role: 'qc', status: 403 });
  const sku = 'DEMO T07 ' + suffix.toUpperCase();
  const product = (await request('products', {
    role: 'owner_manager', method: 'POST', status: 201,
    body: { sku_code: sku, name: 'Patung uji T07', main_category: 'patung', initial_qty: 10, selling_price: 120000 },
  })).data;
  await request('invoices', {
    role: 'inventory', method: 'POST', status: 201,
    body: { request_id: randomUUID(), invoice_date: date, payment_type: 'tunai', buyer_name: 'Pembeli uji T07',
      items: [{ product_id: product.id, qty: 3 }] },
  });

  async function stock(id = product.id) {
    return (await request('products/' + id, { role: 'inventory' })).data.current_stock;
  }
  async function queue(type) {
    return (await request('production-qc?queue=' + type, { role: 'qc' })).data;
  }
  function create(productId, qty, overrides = {}) {
    return request('production-qc', { method: 'POST', role: 'produksi', status: 201,
      body: { product_id: productId, employee_id: worker.id, production_date: date, produced_qty: qty }, ...overrides });
  }
  function inspect(id, body, overrides = {}) {
    return request(`production-qc/${id}/inspect`, { method: 'PATCH', role: 'qc', body, ...overrides });
  }

  assert.equal(await stock(), 7);
  const batch = (await create(product.id, 10)).data;
  assert.equal(batch.qc_status, 'pending');
  assert.equal(batch.pending_qc_qty, 10);
  assert.equal(batch.product_sku, sku);
  assert.equal(batch.employee_name, choice.full_name);
  assert.ok((await queue('pending')).some((row) => row.id === batch.id));
  await create(product.id, 10, { role: 'inventory', status: 403 });

  const first = { request_id: randomUUID(), operation_date: date, passed_qty: 8, rework_qty: 2, rejected_qty: 0 };
  await inspect(batch.id, first, { role: 'produksi', status: 403 });
  const [inspection, firstRetry] = await Promise.all([inspect(batch.id, first), inspect(batch.id, first)]);
  assert.deepEqual(firstRetry, inspection);
  assert.equal(inspection.data.batch.pending_qc_qty, 0);
  assert.equal(inspection.data.batch.rework_qty, 2);
  assert.equal(inspection.data.batch.qc_status, 'rework');
  assert.equal(await stock(), 15);
  assert.ok((await queue('rework')).some((row) => row.id === batch.id));

  const conflict = await inspect(batch.id, { ...first, passed_qty: 7 }, { status: 409 });
  assert.equal(conflict.error.code, 'REQUEST_CONFLICT');

  const repairPath = `production-qc/${batch.id}/rework-complete`;
  const repair = { request_id: randomUUID(), operation_date: date, repaired_qty: 2 };
  await request(repairPath, { role: 'qc', method: 'POST', body: repair, status: 403 });
  const reopened = await request(repairPath, { role: 'produksi', method: 'POST', body: repair });
  assert.equal(reopened.data.batch.id, batch.id);
  assert.equal(reopened.data.batch.pending_qc_qty, 2);
  assert.equal(await stock(), 15);

  const second = { request_id: randomUUID(), operation_date: date, passed_qty: 2, rework_qty: 0, rejected_qty: 0 };
  const final = await inspect(batch.id, second, { role: 'owner_manager' });
  assert.equal(final.data.batch.qc_status, 'passed');
  assert.equal(final.data.batch.passed_qty, 10);
  assert.equal(final.data.batch.pending_qc_qty, 0);
  assert.equal(await stock(), 17);

  assert.deepEqual(await inspect(batch.id, first), inspection);
  assert.deepEqual(await request(repairPath, { role: 'produksi', method: 'POST', body: repair }), reopened);
  assert.deepEqual(await inspect(batch.id, second), final);
  const excess = await inspect(batch.id, { ...second, request_id: randomUUID() }, { status: 422 });
  assert.equal(excess.error.code, 'QC_QTY_EXCEEDS_AVAILABLE');
  assert.equal(await stock(), 17);

  const historyPath = `production-qc/inspections?batch_id=${batch.id}`;
  await request(historyPath, { role: 'inventory', status: 403 });
  const history = await request(historyPath, { role: 'qc' });
  assert.equal(history.meta.total, 2);
  assert.deepEqual(new Set(history.data.map((event) => event.id)), new Set([inspection.data.event.id, final.data.event.id]));
  assert.ok(history.data.every((event) => event.batch_code === batch.batch_code && event.product_name === batch.product_name && event.inspector_name));

  const movements = (await request('stock-movements?product_id=' + product.id + '&movement_type=qc_in', { role: 'inventory' })).data;
  assert.deepEqual(movements.sort((a, b) => a.stock_before - b.stock_before).map((movement) => [
    movement.qty_change, movement.stock_before, movement.stock_after, movement.reference_id,
  ]), [[8, 7, 15, inspection.data.event.id], [2, 15, 17, final.data.event.id]]);

  const competingBatch = (await create(product.id, 1)).data;
  const rejection = { operation_date: date, passed_qty: 0, rework_qty: 0, rejected_qty: 1 };
  const competing = await Promise.all([1, 2].map(async () => {
    const response = await fetch(base + `production-qc/${competingBatch.id}/inspect`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tokens.qc },
      body: JSON.stringify({ ...rejection, request_id: randomUUID() }),
    });
    return response.status;
  }));
  assert.deepEqual(competing.sort(), [200, 422]);

  const uninitialized = (await request('products', {
    role: 'owner_manager', method: 'POST', status: 201,
    body: { sku_code: 'DEMO QC NO SALDO ' + suffix, name: 'Belum ada saldo awal', main_category: 'salib' },
  })).data;
  const blockedBatch = (await create(uninitialized.id, 1)).data;
  const blocked = await inspect(blockedBatch.id, { ...second, request_id: randomUUID(), passed_qty: 1 }, { status: 422 });
  assert.equal(blocked.error.code, 'STOCK_UNINITIALIZED');
  assert.equal((await request(`production-qc/inspections?batch_id=${blockedBatch.id}`, { role: 'qc' })).meta.total, 0);
  assert.equal((await queue('pending')).find((row) => row.id === blockedBatch.id).pending_qc_qty, 1);

  console.log('PASS T07: stok 7 → 15 → 17, dua mutasi, retry aman, konkurensi, RBAC, dan rollback saldo awal.');
} finally {
  await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  await pool.end();
}
