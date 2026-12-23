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
  vm.runInNewContext(source.slice(start, end), {
    app: { post: (_, auth, callback) => { handler = callback; } },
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
});
