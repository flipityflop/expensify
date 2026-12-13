// Checks the Plans section of the Goals page: the template a plan starts as,
// and how an imported file finds the plan it replaces.
//
//   node scripts/test-plans.js
//
// Runs the real shipped auth.js, helpers.js, goals.js and plans.js in a vm with
// a stub DOM, as the page loads them, so a name clash between them fails here.
// No database.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PUBLIC = path.join(__dirname, '..', 'public');

const stubEl = () => new Proxy({}, {
    get: (_, prop) => {
        if (prop === 'style') return {};
        if (prop === 'classList') return { add() {}, remove() {}, toggle() {} };
        if (prop === 'dataset') return {};
        if (['value', 'innerHTML', 'textContent'].includes(prop)) return '';
        return () => stubEl();
    },
    set: () => true
});

const ctx = vm.createContext({
    document: { getElementById: stubEl, addEventListener() {}, querySelectorAll: () => [] },
    window: { location: {} },
    localStorage: { getItem: () => 'x' },
    console
});

for (const file of ['auth.js', 'helpers.js', 'goals.js', 'plans.js']) {
    vm.runInContext(fs.readFileSync(path.join(PUBLIC, file), 'utf8'), ctx);
}

const call = expr => vm.runInContext(`out = ${expr}; out`, ctx);

// ---- the template --------------------------------------------------------
const plan = call(`planTemplate('Car payoff', '2026-12-13', false)`);
const sample = call(`planTemplate('Untitled plan', '2026-12-13', true)`);

assert.ok(plan.startsWith('# Plan: Car payoff\n'));
assert.ok(plan.includes('Updated: 2026-12-13'));
assert.ok(plan.includes('- 2026-12-13: Plan created.'));
for (const heading of ['Instructions for the AI', 'Summary', 'Goal', 'Current situation', 'Decisions', 'Steps', 'Numbers', 'Open questions', 'Log']) {
    assert.ok(plan.includes(`\n## ${heading}\n`), `plan has ${heading}`);
    assert.ok(sample.includes(`\n## ${heading}\n`), `sample has ${heading}`);
}
// The owner's how-to is in the sample only; the AI's instructions are in both.
assert.ok(sample.includes('## How to use this file'));
assert.ok(!plan.includes('## How to use this file'));
assert.ok(plan.includes('return the whole file'));

// ---- the name a file is for ---------------------------------------------
assert.strictEqual(call(`planNameFrom(${JSON.stringify(plan)}, 'x.md')`), 'Car payoff');
assert.strictEqual(call(`planNameFrom('# Plan:  House deposit \\r\\nStatus: idea', 'x.md')`), 'House deposit');
assert.strictEqual(call(`planNameFrom('Some notes\\n# Wedding\\n', 'x.md')`), 'Wedding');
assert.strictEqual(call(`planNameFrom('just text', 'retirement ideas.txt')`), 'retirement ideas');
// "## Plan:" further down is a section, not the plan's name.
assert.strictEqual(call(`planNameFrom('# Trip\\n## Plan: B', 'x.md')`), 'Trip');

// ---- file names and matching ---------------------------------------------
assert.strictEqual(call(`planFileName('Car payoff')`), 'plan-car-payoff.md');
assert.strictEqual(call(`planFileName("Mom's 60th!")`), 'plan-mom-s-60th.md');
assert.strictEqual(call(`planFileName('!!!')`), 'plan-plan.md');

const list = JSON.stringify([{ id: 1, name: 'Car payoff' }, { id: 2, name: 'House deposit' }]);
const match = (name, file) => {
    const found = call(`matchPlan(${list}, ${JSON.stringify(name)}, ${JSON.stringify(file)})`);
    return found ? found.id : null;
};
assert.strictEqual(match('Car payoff', 'anything.md'), 1);
assert.strictEqual(match('car  PAYOFF', 'anything.md'), 1);          // heading retyped
assert.strictEqual(match('Car payoff v2', 'plan-house-deposit.md'), 2); // renamed heading, exported file
assert.strictEqual(match('Car payoff v2', 'Plan-House-Deposit.MD'), 2);
assert.strictEqual(match('Wedding', 'wedding.md'), null);           // new plan

// ---- a code fence around the file ----------------------------------------
const unfence = text => call(`unfencePlan(${JSON.stringify(text)})`);
assert.strictEqual(unfence('````markdown\n# Plan: A\n```\ncode\n```\n````\n'), '# Plan: A\n```\ncode\n```\n');
assert.strictEqual(unfence('```\n# Plan: A\nx\n```'), '# Plan: A\nx\n');
assert.strictEqual(unfence('\n```md\n# Plan: A\n```\n\n'), '# Plan: A\n');
// A fence that is only part of the file stays.
const partial = '# Plan: A\n```\ncode\n```\n';
assert.strictEqual(unfence(partial), partial);
// The template's own instruction line about fences survives a round trip.
assert.strictEqual(unfence(plan), plan);

console.log('plans: all assertions pass');
