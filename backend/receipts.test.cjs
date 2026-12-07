const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const source = fs.readFileSync(`${__dirname}/server.js`, 'utf8');

function setup({ firebase = false } = {}) {
  const initial = { users: [{ id: 'me' }, { id: 'other' }], budgetExpenses: [
    { id: 'legacy', ownerId: 'me', desc: 'Existing expense' },
    { id: 'private', ownerId: 'other' },
  ], personalReceipts: [{ id: 'legacy-photo', ownerId: 'me', store: 'Existing expense' },
    { id: 'private-photo', ownerId: 'other', expenseId: 'private' }], settlements: [{ id: 'untouched' }] };
  let saved = structuredClone(initial), writes = 0, failWrite = false;
  const handlers = {};
  const images = new Map();
  const backups = new Map();
  const firebasePaths = [];
  const legacyImage = 'data:image/jpeg;base64,bGVnYWN5';
  if (firebase) {
    initial.personalReceipts[0].image = legacyImage;
    saved = structuredClone(initial);
  }
  const context = {
    app: { get: (path, auth, fn) => { handlers[`GET ${path}`] = fn; }, post: (path, auth, fn) => { handlers[`POST ${path}`] = fn || auth; }, delete: (path, auth, fn) => { handlers[`DELETE ${path}`] = fn; } },
    requireAuth() {}, crypto, console: { error() {} },
    firebaseDbUrl: firebase ? 'mock-firebase' : '',
    backupCronSecret: 'fixture-backup-secret',
    firebaseFetch: async (path, { method = 'GET', body } = {}) => {
      firebasePaths.push(path);
      if (path === '/backups.json?shallow=true') return { ok: true, json: async () => Object.fromEntries([...backups.keys()].map((key) => [key, true])) };
      const match = path.match(/^\/(receiptImages|backups)\/([^/]+)\.json(?:\?print=silent)?$/);
      assert.ok(match, path);
      const [, collection, key] = match;
      const records = collection === 'receiptImages' ? images : backups;
      if (method === 'PUT') records.set(key, JSON.parse(body));
      if (method === 'DELETE') records.delete(key);
      return { ok: true, json: async () => records.get(key) ?? null };
    },
    readData: async () => structuredClone(saved),
    writeData: async (data) => { if (failWrite) throw new Error('Simulated write failure'); saved = structuredClone(data); writes++; },
  };
  vm.createContext(context);
  const start = source.indexOf("app.post('/api/personal-receipts'");
  const end = source.indexOf("app.post('/api/expenses'", start);
  const helpersStart = source.indexOf('function receiptMetadata(');
  const helpersEnd = source.indexOf("app.put('/api/auth/budget-settings'", helpersStart);
  const imageStart = source.indexOf("app.get('/api/personal-receipts/:id/image'");
  vm.runInContext(source.slice(helpersStart, helpersEnd) + source.slice(imageStart, end), context);
  return {
    initial, images, backups, firebasePaths, legacyImage, data: () => saved, writes: () => writes, fail: () => { failWrite = true; },
    async call(route, { body = {}, id, userId = 'me', query = {}, backupSecret } = {}) {
      const result = { status: 200 };
      await handlers[route]({ body, params: { id }, userId, query, get: () => backupSecret, authenticatedData: structuredClone(saved) }, {
        status(status) { result.status = status; return this; },
        json(body) { result.body = body; }, end() {},
      });
      return result;
    },
  };
}
const body = { id: 'new', category: 'fuel', desc: 'Car receipt', amount: 20, date: '2026-09-16', receiptImage: 'data:image/jpeg;base64,/9j/' };

test('expense and linked receipt save in one write; retries do not duplicate either', async () => {
  const s = setup();
  const result = await s.call('POST /api/budget-expenses', { body });
  assert.equal(result.status, 201);
  assert.equal(result.body.receipt.expenseId, body.id);
  assert.equal(s.writes(), 1);
  const beforeRetry = structuredClone(s.data());
  const retry = await s.call('POST /api/budget-expenses', { body });
  assert.equal(retry.status, 200);
  assert.deepEqual(s.data(), beforeRetry);
  assert.equal(s.writes(), 1);
  assert.equal((await s.call('POST /api/budget-expenses', { body: { ...body, amount: 30 } })).status, 409);
});

for (const target of ['expense', 'receipt']) test(`deleting linked ${target} deletes both, preserves legacy and other users`, async () => {
  const s = setup();
  const result = await s.call('POST /api/budget-expenses', { body });
  const route = target === 'expense' ? 'DELETE /api/budget-expenses/:id' : 'DELETE /api/personal-receipts/:id';
  const id = target === 'expense' ? body.id : result.body.receipt.id;
  assert.equal((await s.call(route, { id, userId: 'other' })).status, 404);
  assert.equal((await s.call(route, { id })).status, 204);
  assert.deepEqual(s.data(), s.initial);
});

test('legacy receipt deletion does not guess an expense association', async () => {
  const s = setup();
  await s.call('DELETE /api/personal-receipts/:id', { id: 'legacy-photo' });
  assert.deepEqual(s.data().budgetExpenses, s.initial.budgetExpenses);
});

test('invalid images and failed writes persist neither expense nor receipt', async () => {
  const s = setup();
  assert.equal((await s.call('POST /api/budget-expenses', { body: { ...body, receiptImage: 'bad' } })).status, 400);
  assert.deepEqual(s.data(), s.initial);
  s.fail();
  assert.equal((await s.call('POST /api/budget-expenses', { body })).status, 500);
  assert.deepEqual(s.data(), s.initial);
});

test('an expense without an image still saves', async () => {
  const s = setup();
  const { receiptImage, ...plain } = body;
  const result = await s.call('POST /api/budget-expenses', { body: plain });
  assert.equal(result.status, 201);
  assert.equal(result.body.receipt, null);
  assert.deepEqual(s.data().personalReceipts, s.initial.personalReceipts);
});


test('failed camera decoding keeps the form and photo; retry saves both without duplicates', async () => {
  const appSource = fs.readFileSync(`${__dirname}/../app.js`, 'utf8');
  const start = appSource.indexOf('let budgetSaveInProgress = false;');
  const end = appSource.indexOf('\nasync function deleteBudgetExpense(', start);
  let submit, fail = true, calls = 0;
  const button = { disabled: false };
  const photo = { name: 'camera.jpg' };
  const context = {
    budgetForm: { addEventListener: (_, fn) => { submit = fn; }, querySelector: () => button },
    budgetCategory: { value: 'fuel' }, budgetDescription: { value: 'Receipt' }, budgetAmount: { value: '20' }, budgetDate: { value: '2026-09-16' },
    budgetReceiptImage: { files: [photo], value: 'camera.jpg' }, budgetReceiptStatus: {},
    BUDGET_CATEGORIES: ['fuel'], uid: () => 'new-id', state: { budgetExpenses: [], personalReceipts: [] },
    invalidateBudgetReceiptScan() {}, clearBudgetReceiptScan() {},
    prepareBudgetReceipt: async (file) => { assert.equal(file, photo); if (fail) throw new Error('Cannot decode camera photo'); return body.receiptImage; },
    createBudgetExpense: async (expense) => { calls++; assert.equal(expense.receiptImage, body.receiptImage); return { id: expense.id, receipt: { id: 'photo', expenseId: expense.id } }; },
    noteLedgerMutation() {}, autofillBudgetDescription() {}, currentEasternDate: () => '2026-09-16', renderBudget() {},
  };
  vm.createContext(context); vm.runInContext(appSource.slice(start, end), context);
  await submit({ preventDefault() {} });
  assert.equal(calls, 0);
  assert.equal(context.budgetDescription.value, 'Receipt');
  assert.equal(context.budgetReceiptImage.value, 'camera.jpg');
  assert.equal(button.disabled, false);
  assert.equal(context.budgetReceiptStatus.textContent, 'Cannot decode camera photo');
  fail = false;
  await submit({ preventDefault() {} });
  assert.equal(calls, 1);
  assert.equal(context.state.budgetExpenses.length, 1);
  assert.equal(context.state.personalReceipts[0].expenseId, context.state.budgetExpenses[0].id);
  assert.equal(context.budgetReceiptImage.value, '');
  assert.equal(button.disabled, false);
});

test('Firebase saves new photos outside the ledger and keeps old photos readable and restorable', async () => {
  const ledger = setup({ firebase: true });
  const saved = await ledger.call('POST /api/budget-expenses', { body });
  assert.equal(saved.status, 201);
  const receiptId = saved.body.receipt.id;
  assert.equal(saved.body.receipt.image, body.receiptImage);
  assert.equal('imageKey' in saved.body.receipt, false);
  const stored = ledger.data().personalReceipts[0];
  assert.equal('image' in stored, false);
  assert.equal(ledger.images.get(stored.imageKey), body.receiptImage);

  const retry = await ledger.call('POST /api/budget-expenses', { body });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.receipt.id, receiptId);
  assert.equal(ledger.images.size, 1);
  assert.equal((await ledger.call('POST /api/budget-expenses', { body: { ...body, receiptImage: 'data:image/jpeg;base64,YQ==' } })).status, 409);

  const beforeMetadata = ledger.firebasePaths.length;
  const metadata = await ledger.call('GET /api/state', { query: { receiptImages: 'false' } });
  assert.equal(metadata.body.personalReceipts.length, 2);
  assert.ok(metadata.body.personalReceipts.every((receipt) => !('image' in receipt) && !('imageKey' in receipt)));
  assert.equal(ledger.firebasePaths.length, beforeMetadata);
  assert.equal((await ledger.call('GET /api/personal-receipts/:id/image', { id: receiptId, userId: 'other' })).status, 404);
  assert.equal((await ledger.call('GET /api/personal-receipts/:id/image', { id: receiptId })).body.image, body.receiptImage);
  assert.equal((await ledger.call('GET /api/personal-receipts/:id/image', { id: 'legacy-photo' })).body.image, ledger.legacyImage);
  const exportState = await ledger.call('GET /api/state');
  assert.equal(exportState.body.personalReceipts[0].image, body.receiptImage);

  const backup = await ledger.call('POST /api/backups/run', { backupSecret: 'fixture-backup-secret' });
  assert.equal(backup.status, 201);
  const copy = ledger.backups.get(backup.body.backupId);
  assert.equal(copy.personalReceipts[0].image, body.receiptImage);
  assert.equal(copy.personalReceipts[1].image, ledger.legacyImage);
  assert.equal('imageKey' in copy.personalReceipts[0], false);
  assert.ok(ledger.firebasePaths.includes('/backups.json?shallow=true'));

  assert.equal((await ledger.call('DELETE /api/budget-expenses/:id', { id: body.id })).status, 204);
  assert.equal(ledger.images.size, 0);
  assert.equal(copy.personalReceipts[0].image, body.receiptImage);
  assert.deepEqual(ledger.data(), ledger.initial);
});
