const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(`${__dirname}/server.js`, 'utf8');
const start = source.indexOf("app.post('/api/settlements'");
const end = source.indexOf("app.post('/api/people'", start);
const body = { id: 'payment01', from: 'Alice', to: 'Bob', amount: 5, desc: 'Rent', date: '2026-12-07' };

function setup() {
  const historical = { id: 'legacy01', from: 'Alice', to: 'Bob', amount: 2 };
  let data = {
    people: ['Alice', 'Bob'],
    users: [{ id: 'alice', name: 'Alice' }, { id: 'bob', name: 'Bob' }],
    settlements: [historical],
    expenses: [{ id: 'expense01', reminders: [{ amount: 5 }] }],
  };
  let revision = 0;
  let handler;
  const read = () => ({ ...structuredClone(data), revision });
  vm.runInNewContext(source.slice(start, end), {
    app: { post: (_path, _auth, callback) => { handler = callback; } },
    requireAuth() {},
    readData: async () => read(),
    writeData: async (next) => {
      if (next.revision !== revision) throw new Error('Data changed on another device. Refresh and try again.');
      data = structuredClone(next);
      revision++;
    },
  });
  return {
    read,
    async create(payment = body, userId = 'alice') {
      const response = { code: 200, status(code) { this.code = code; return this; }, json(payload) { this.payload = payload; } };
      const authenticatedData = read();
      await Promise.resolve();
      await handler({ body: payment, userId, authenticatedData }, response);
      return response;
    },
  };
}

test('concurrent retries record one payment and preserve older ledger entries', async () => {
  const ledger = setup();
  const before = ledger.read();
  const responses = await Promise.all([ledger.create(), ledger.create()]);
  assert.deepEqual(responses.map(({ code }) => code).sort(), [200, 201]);
  assert.deepEqual({ ...responses[0].payload }, { ...responses[1].payload });
  assert.equal(ledger.read().settlements.length, 2);
  assert.deepEqual(ledger.read().settlements.slice(1), before.settlements);
  assert.deepEqual(ledger.read().expenses, before.expenses);
});

test('a reused ID cannot overwrite an entry; legitimate separate payments can share details', async () => {
  const ledger = setup();
  assert.equal((await ledger.create()).code, 201);
  assert.equal((await ledger.create({ ...body, amount: 6 })).code, 409);
  assert.equal((await ledger.create(body, 'bob')).code, 409);
  assert.equal((await ledger.create({ ...body, id: 'payment02' })).code, 201);
  assert.deepEqual(ledger.read().settlements.map(({ amount }) => amount), [5, 5, 2]);
});
