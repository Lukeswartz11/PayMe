const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(`${__dirname}/server.js`, 'utf8');
const start = source.indexOf('async function updateLedgerList(');
const end = source.indexOf("app.post('/api/people'", start);
const body = { id: 'payment01', from: 'Alice', to: 'Bob', amount: 5, desc: 'Rent', date: '2026-12-07' };

function setup(firebase = false) {
  const historical = { id: 'legacy01', from: 'Alice', to: 'Bob', amount: 2 };
  let data = {
    people: ['Alice', 'Bob'],
    users: [{ id: 'alice', name: 'Alice' }, { id: 'bob', name: 'Bob' }],
    settlements: [historical],
    expenses: [{ id: 'expense01', reminders: [{ amount: 5 }] }],
  };
  let revision = 0;
  let handler;
  let remove;
  const read = () => ({ ...structuredClone(data), revision });
  const deletion = source.slice(source.indexOf("app.delete('/api/settlements/"), source.indexOf("app.delete('/api/people/"));
  vm.runInNewContext(source.slice(start, end) + deletion, {
    app: {
      post: (_path, _auth, callback) => { handler = callback; },
      delete: (_path, _auth, callback) => { remove = callback; },
    },
    requireAuth() {},
    firebaseDbUrl: firebase ? 'mock' : '',
    async firebaseFetch(path, options) {
      assert.equal(path, '/state/settlements.json');
      if (!options.method) return Response.json(data.settlements, { headers: { etag: String(revision) } });
      assert.equal(options.method, 'PUT');
      if (options.headers['if-match'] !== String(revision)) return new Response(null, { status: 412 });
      data.settlements = JSON.parse(options.body);
      revision++;
      return Response.json(data.settlements);
    },
    readData: async () => read(),
    writeData: async (next) => {
      assert.equal(firebase, false);
      if (next.revision !== revision) throw new Error('Data changed on another device. Refresh and try again.');
      data = structuredClone(next);
      revision++;
    },
  });
  return {
    read,
    async remove(id, userId = 'alice') {
      const response = { status(code) { this.code = code; return this; }, json() {}, end() {} };
      await remove({ params: { id }, userId, authenticatedData: read() }, response);
      return response.code;
    },
    async create(payment = body, userId = 'alice') {
      const response = { code: 200, status(code) { this.code = code; return this; }, json(payload) { this.payload = payload; } };
      const authenticatedData = read();
      await Promise.resolve();
      await handler({ body: payment, userId, authenticatedData }, response);
      return response;
    },
  };
}

test('Firebase payment retries, ownership and concurrent deletion preserve unrelated entries', async () => {
  const ledger = setup(true);
  const original = ledger.read();
  const responses = await Promise.all([ledger.create(), ledger.create()]);
  assert.deepEqual(responses.map(({ code }) => code).sort(), [200, 201]);
  assert.equal(await ledger.remove(body.id, 'bob'), 403);
  const [created, deleted] = await Promise.all([
    ledger.create({ ...body, id: 'payment02' }), ledger.remove(body.id),
  ]);
  assert.equal(created.code, 201);
  assert.equal(deleted, 204);
  assert.equal(await ledger.remove(body.id), 204);
  assert.equal(ledger.read().revision, 3);
  assert.deepEqual(ledger.read().settlements.map(item => item.id), ['payment02', 'legacy01']);
  assert.deepEqual(ledger.read().expenses, original.expenses);
});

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
