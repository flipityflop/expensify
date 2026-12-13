// Checks the read-only MCP connector (mcp.js) end to end: the real server,
// against a throwaway SQLite file, never Turso.
//
//   node scripts/test-mcp.js
//
// - The secret gates everything; a missing or short secret turns it off.
// - The MCP handshake and the three tools answer correctly.
// - Every table is identical before and after, and a write is refused.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SECRET = 'test-secret-0123456789abcdef0123456789';
const dbFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-test-')), 'test.db');

process.env.TURSO_DATABASE_URL = `file:${dbFile}`;
process.env.TURSO_AUTH_TOKEN = 'x';
process.env.APP_PASSWORD = 'pw';
process.env.MCP_SECRET = SECRET;
delete process.env.MCP_TURSO_AUTH_TOKEN;

const { createClient } = require('@libsql/client');
const { createMcpHandler, isReadOnlySql } = require('../mcp.js');
const app = require('../server.js');

const TABLES = ['expenses', 'budget_goals', 'budget_targets', 'debts', 'fixed_expenses', 'credit_cards',
    'investment_accounts', 'retirement_accounts', 'savings_goals', 'cash_flow_items', 'cash_balance'];

(async () => {
    const server = app.listen(0);
    const base = `http://127.0.0.1:${server.address().port}`;
    const db = createClient({ url: `file:${dbFile}` });

    let nextId = 1;
    const rpc = async (method, params, secret = SECRET) => {
        const res = await fetch(`${base}/mcp/${secret}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params })
        });
        return { status: res.status, body: res.status === 200 ? await res.json() : null };
    };
    const tool = async (name, args = {}) => {
        const { body } = await rpc('tools/call', { name, arguments: args });
        assert.ok(body.result, `${name}: ${JSON.stringify(body)}`);
        return { data: JSON.parse(body.result.content[0].text), isError: body.result.isError === true };
    };

    try {
        // ---- secret ---------------------------------------------------------
        assert.strictEqual((await rpc('ping', {}, 'wrong')).status, 404);
        assert.strictEqual((await rpc('ping', {}, SECRET + 'x')).status, 404);
        assert.strictEqual((await fetch(`${base}/mcp`, { method: 'POST' })).status, 404);
        assert.strictEqual((await fetch(`${base}/mcp/${SECRET}`)).status, 405, 'GET has no stream');

        // ---- handshake --------------------------------------------------------
        const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        assert.strictEqual(init.body.result.protocolVersion, '2025-06-18');
        assert.ok(init.body.result.capabilities.tools);
        const old = await rpc('initialize', { protocolVersion: '1999-01-01' });
        assert.strictEqual(old.body.result.protocolVersion, '2025-06-18', 'unknown version gets the latest');

        const note = await fetch(`${base}/mcp/${SECRET}`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
        });
        assert.strictEqual(note.status, 202);

        const list = await rpc('tools/list', {});
        const names = list.body.result.tools.map(t => t.name);
        assert.deepStrictEqual(names, ['get_overview', 'get_transactions', 'get_spending_summary']);
        assert.ok(list.body.result.tools.every(t => t.annotations.readOnlyHint === true));

        assert.strictEqual((await rpc('resources/list', {})).body.error.code, -32601);
        assert.strictEqual((await rpc('tools/call', { name: 'delete_everything' })).body.error.code, -32602);

        // ---- seed data (tables exist once the first tool call has run) --------
        await tool('get_overview');
        await db.batch([
            "INSERT INTO expenses (amount, is_positive, expense_date, category, what, merchant, event) VALUES (-50.25, 0, '2026-11-03', 'Groceries', 'Weekly shop', 'Trader Joes', '')",
            "INSERT INTO expenses (amount, is_positive, expense_date, category, what, merchant, event) VALUES (-20, 0, '2026-11-20', 'Groceries', 'Milk', 'Corner store', '')",
            "INSERT INTO expenses (amount, is_positive, expense_date, category, what, merchant, event) VALUES (-300, 0, '2026-12-02', 'Car', 'Tyres', 'Tire shop', 'Winter')",
            "INSERT INTO expenses (amount, is_positive, expense_date, category, what, merchant, event, is_taxable) VALUES (4000, 1, '2026-12-01', 'work', 'Salary', '', '', 1)",
            "INSERT INTO budget_goals (category, amount, period) VALUES ('__income__', 5000, 'monthly'), ('__debt_payment__', 400, 'monthly'), ('__savings__', 600, 'monthly'), ('Tzedakah', 1200, 'yearly')",
            "INSERT INTO budget_targets (category, month, amount) VALUES ('Groceries', '2026-12', 450)",
            "INSERT INTO debts (name, total, paid, as_of) VALUES ('Car loan', 10000, 2500, '2026-12-01')",
            "INSERT INTO savings_goals (name, target, target_date, saved) VALUES ('Trip', 3000, '2027-06-01', 3500)",
            "INSERT INTO credit_cards (name, balance, apr, annual_fee) VALUES ('Visa', 1200.5, 24.99, 95)",
            "INSERT INTO cash_balance (id, amount, as_of) VALUES (1, 250, '2026-12-10')"
        ], 'write');

        const snapshot = async () => {
            const out = {};
            for (const t of TABLES) out[t] = (await db.execute(`SELECT * FROM ${t} ORDER BY rowid`)).rows.map(r => Object.values(r));
            return JSON.stringify(out);
        };
        const before = await snapshot();

        // ---- get_overview -----------------------------------------------------
        const ov = (await tool('get_overview')).data;
        assert.deepStrictEqual(ov.monthly_plan, { income: 5000, debt_payment: 400, savings: 600, left_for_spending: 4000 });
        assert.deepStrictEqual(ov.budget_goals.map(g => g.category), ['Tzedakah'], 'plan rows are not categories');
        assert.strictEqual(ov.debts[0].remaining, 7500);
        assert.strictEqual(ov.savings_goals[0].left, 0, 'a goal already met has nothing left');
        assert.strictEqual(ov.cash_on_hand.amount, 250);
        assert.strictEqual(ov.credit_cards[0].apr, 24.99);
        assert.ok(ov.categories.includes('Groceries'));
        assert.deepStrictEqual(ov.transactions, { first: '2026-11-03', last: '2026-12-02', count: 4 });

        // ---- get_transactions -------------------------------------------------
        let tx = (await tool('get_transactions')).data;
        assert.strictEqual(tx.matching, 4);
        assert.strictEqual(tx.transactions[0].date, '2026-12-02', 'newest first');
        assert.strictEqual(tx.net_total, 3629.75);

        tx = (await tool('get_transactions', { category: 'Groceries', from: '2026-11-01', to: '2026-11-30' })).data;
        assert.deepStrictEqual(tx.transactions.map(t => t.what), ['Milk', 'Weekly shop']);
        assert.strictEqual(tx.net_total, -70.25);

        tx = (await tool('get_transactions', { type: 'income' })).data;
        assert.deepStrictEqual(tx.transactions.map(t => [t.what, t.is_taxable]), [['Salary', true]]);

        tx = (await tool('get_transactions', { search: 'winter' })).data;
        assert.deepStrictEqual(tx.transactions.map(t => t.what), ['Tyres'], 'search covers event');

        tx = (await tool('get_transactions', { limit: 1 })).data;
        assert.deepStrictEqual([tx.matching, tx.returned, tx.truncated], [4, 1, true]);

        // A search that looks like SQL is just text.
        tx = (await tool('get_transactions', { search: "'; DROP TABLE expenses; --" })).data;
        assert.strictEqual(tx.matching, 0);

        for (const bad of [{ from: '2026-1-1' }, { from: '2026-12-02', to: '2026-11-01' }, { limit: 0 },
            { limit: 5000 }, { type: 'transfer' }, { category: 7 }]) {
            const r = await tool('get_transactions', bad);
            assert.ok(r.isError && r.data.error, `rejects ${JSON.stringify(bad)}`);
        }

        // ---- get_spending_summary -------------------------------------------
        let sum = (await tool('get_spending_summary', { from: '2026-11-01', to: '2026-12-31' })).data;
        assert.deepStrictEqual(sum.rows.map(r => [r.category, r.spent, r.earned]),
            [['Car', 300, 0], ['Groceries', 70.25, 0], ['work', 0, 4000]]);
        assert.deepStrictEqual([sum.total_spent, sum.total_earned], [370.25, 4000]);

        sum = (await tool('get_spending_summary', { by_month: true })).data;
        assert.deepStrictEqual(sum.rows.map(r => [r.month, r.category, r.spent]),
            [['2026-12', 'Car', 300], ['2026-12', 'work', 0], ['2026-11', 'Groceries', 70.25]]);

        assert.ok((await tool('get_spending_summary', { by_month: 'yes' })).isError);

        // ---- nothing changed --------------------------------------------------
        assert.strictEqual(await snapshot(), before, 'the connector changed the database');
    } finally {
        server.close();
        db.close();
    }

    // ---- read-only guard -------------------------------------------------------
    for (const sql of ['SELECT * FROM expenses', ' select 1', 'SELECT\n1']) assert.ok(isReadOnlySql(sql), sql);
    for (const sql of ['DELETE FROM expenses', 'UPDATE expenses SET amount = 0', 'INSERT INTO debts VALUES (1)',
        'DROP TABLE expenses', 'SELECT 1; DELETE FROM expenses', 'WITH x AS (SELECT 1) DELETE FROM expenses',
        'PRAGMA writable_schema = 1', 'SELECTX', '', null]) {
        assert.ok(!isReadOnlySql(sql), `allows ${sql}`);
    }

    // The handler puts the guard around the query it is given: real tools,
    // all SELECTs, still get through.
    let reached = false;
    const guarded = createMcpHandler({ secret: SECRET, query: async () => { reached = true; return []; } });
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; }, set() {} };
    await guarded({ method: 'POST', params: { secret: SECRET }, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_overview' } } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(reached, 'SELECTs pass the guard');

    // ---- secret off ------------------------------------------------------------------
    for (const secret of [undefined, '', 'short']) {
        const h = createMcpHandler({ secret, query: async () => [] });
        const r = { ...res, statusCode: 200 };
        await h({ method: 'POST', params: { secret: secret || '' }, body: { jsonrpc: '2.0', id: 1, method: 'ping' } }, r);
        assert.strictEqual(r.statusCode, 404, `secret ${JSON.stringify(secret)} must disable the connector`);
    }

    fs.rmSync(path.dirname(dbFile), { recursive: true, force: true });
    console.log('mcp: all assertions pass');
})().catch(err => { console.error(err); process.exit(1); });
