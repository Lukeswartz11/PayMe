const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('shared bills preserve concurrent entries and safely replay a save', async () => {
  const source = fs.readFileSync(`${__dirname}/server.js`, 'utf8');
  const start = source.indexOf("app.post('/api/expenses'");
  const end = source.indexOf("app.post('/api/settlements'", start);
  let handler;
  let bills = null;
  let revision = 0;
  let conflicts = 0;
  let remove;
  const deletion = source.slice(source.indexOf("app.delete('/api/expenses/"), source.indexOf("app.delete('/api/settlements/"));
  vm.runInNewContext(source.slice(start, end) + deletion, {
    app: {
      post: (_, auth, callback) => { handler = callback; },
      delete: (_, auth, callback) => { remove = callback; },
    },
    requireAuth() {},
    firebaseDbUrl: 'mock',
    async firebaseFetch(path, options) {
      assert.equal(path, '/state/expenses.json');
      if (!options.method) return Response.json(bills, { headers: { etag: String(revision) } });
      if (options.headers['if-match'] !== String(revision)) {
        conflicts++;
        return new Response(null, { status: 412 });
      }
      bills = JSON.parse(options.body);
      revision++;
      return Response.json(bills);
    },
  });
  async function save(id, amount = 15) {
    const body = { id, amount, category: 'gas', date: '2026-12-22', month: '2026-12', splitAmong: ['A', 'B'] };
    const authenticatedData = { people: ['A', 'B'], users: [{ id: 'a', name: 'A' }] };
    const res = { code: 200, status(code) { this.code = code; return this; }, json() {} };
    await handler({ body, userId: 'a', authenticatedData }, res);
    return res.code;
  }
  assert.deepEqual(await Promise.all([save('bill01'), save('bill02')]), [201, 201]);
  assert.equal(conflicts, 1);
  assert.equal(await save('bill01'), 200);
  assert.equal(await save('bill01', 22), 409);
  assert.deepEqual(bills.map(item => item.id).sort(), ['bill01', 'bill02']);
  assert.equal(revision, 2);
  async function deleteBill(id, userId, isDeveloper = false) {
    const authenticatedData = { users: [{ id: userId, isDeveloper }] };
    const res = { status(code) { this.code = code; return this; }, json() {}, end() {} };
    await remove({ params: { id }, userId, authenticatedData }, res);
    return res.code;
  }
  assert.equal(await deleteBill('bill01', 'b'), 403);
  assert.equal(revision, 2);
  assert.deepEqual(await Promise.all([save('bill03'), deleteBill('bill01', 'a')]), [201, 204]);
  assert.equal(conflicts, 2);
  assert.equal(await deleteBill('bill01', 'a'), 204);
  assert.equal(revision, 4);
  assert.deepEqual(bills.map(item => item.id), ['bill03', 'bill02']);
  assert.equal(await deleteBill('bill02', 'b', true), 204);
  assert.deepEqual(bills.map(item => item.id), ['bill03']);
});
