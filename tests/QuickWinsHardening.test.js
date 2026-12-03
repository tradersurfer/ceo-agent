// Regression tests for issues #148 (PostgREST filter injection), #149
// (terminal escape injection) and #150 (tracked logs with personal paths).
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const path = require('path');

const MemoryClient = require('../sdk/MemoryClient');
const { stripControlSequences } = require('../lib/terminalSafe');

// Minimal PostgREST-builder fake that records every filter call and serves
// rows by naive in-memory evaluation of ilike/eq.
function fakeSupabase(rows) {
  const calls = [];
  return {
    calls,
    from(table) {
      const filters = [];
      let lim = Infinity;
      const builder = {
        select() { return builder; },
        or(expr) { calls.push(['or', expr]); throw new Error('or() must not be used'); },
        ilike(col, pattern) { calls.push(['ilike', col, pattern]); filters.push(r => likeMatch(String(r[col] || ''), pattern)); return builder; },
        eq(col, val) { calls.push(['eq', col, val]); filters.push(r => r[col] === val); return builder; },
        order() { return builder; },
        limit(n) { lim = n; return builder; },
        then(resolve, reject) {
          try {
            resolve({ data: rows.filter(r => filters.every(f => f(r))).slice(0, lim), error: null, table });
          } catch (err) { reject(err); }
        },
      };
      return builder;
    },
  };
}

// SQL ILIKE with backslash escape.
function likeMatch(value, pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) { re += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); continue; }
    if (ch === '%') re += '[\\s\\S]*';
    else if (ch === '_') re += '[\\s\\S]';
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i').test(value);
}

const ROWS = [
  { id: 1, tenant_id: 't1', title: 'Q3 plan', content: 'secret roadmap', created_at: '2026-01-01' },
  { id: 2, tenant_id: 't2', title: 'other tenant', content: 'plan b', created_at: '2026-01-03' },
  { id: 3, tenant_id: 't1', title: 'notes', content: 'the plan, revised', created_at: '2026-01-02' },
];

test('#148 searchByText never builds a PostgREST .or() filter string from user text', async () => {
  const supabase = fakeSupabase(ROWS);
  const client = new MemoryClient({ supabase });
  // Filter-syntax characters that used to let text append extra filters.
  const rows = await client.searchByText('x%,id.gt.0,title.ilike.%', { tenantId: 't1' });
  assert.deepEqual(rows, []);
  assert.ok(!supabase.calls.some(c => c[0] === 'or'));
  for (const call of supabase.calls.filter(c => c[0] === 'ilike')) {
    assert.equal(call[2], '%x\\%,id.gt.0,title.ilike.\\%%');
  }
});

test('#148 searchByText still finds title and content matches, deduped, newest first, tenant-scoped', async () => {
  const client = new MemoryClient({ supabase: fakeSupabase(ROWS) });
  const rows = await client.searchByText('plan', { tenantId: 't1' });
  assert.deepEqual(rows.map(r => r.id), [3, 1]);
  const all = await client.searchByText('PLAN');
  assert.deepEqual(all.map(r => r.id), [2, 3, 1]);
  assert.equal((await client.searchByText('plan', { limit: 1 })).length, 1);
});

test('#148 LIKE wildcards in search text match literally', async () => {
  const client = new MemoryClient({ supabase: fakeSupabase([...ROWS, { id: 9, title: '100% done', content: '', created_at: '2026-02-01' }]) });
  assert.deepEqual((await client.searchByText('100%')).map(r => r.id), [9]);
  assert.deepEqual(await client.searchByText('_'), []);
});

test('#149 stripControlSequences removes ANSI, OSC (title, hyperlink, clipboard), C1 and CR spoofing', () => {
  const ESC = '\x1b';
  const cases = [
    [`${ESC}[31mred${ESC}[0m text`, 'red text'],
    [`${ESC}]0;pwned title\x07hello`, 'hello'],
    [`${ESC}]52;c;ZXZpbA==\x07ok`, 'ok'],
    [`${ESC}]8;;https://evil.example${ESC}\\click${ESC}]8;;${ESC}\\`, 'click'],
    [`safe\rFAKE`, 'safeFAKE'],
    ['\u009b31mC1 CSI', '31mC1 CSI'],
    [`${ESC}P1$qm${ESC}\\after`, 'after'],
    [`bell\x07 and backspace\x08`, 'bell and backspace'],
    [`unterminated ${ESC}]0;title`, 'unterminated '],
  ];
  for (const [input, expected] of cases) assert.equal(stripControlSequences(input), expected, JSON.stringify(input));
});

test('#149 stripControlSequences keeps ordinary text, tabs, newlines and unicode', () => {
  const text = 'Plan:\n\t- ship café 🚀\n| a | b |\n**bold** `code`';
  assert.equal(stripControlSequences(text), text);
  assert.equal(stripControlSequences(undefined), '');
});

test('#149 the CLI sanitizes model output before rendering it', () => {
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'bin', 'chat.js'), 'utf8');
  assert.match(src, /renderMarkdown\(stripControlSequences\(text\)/);
});

test('#150 no tracked file is matched by .gitignore (keeps local logs/state out of the repo)', () => {
  const root = path.join(__dirname, '..');
  let out;
  try {
    out = execFileSync('git', ['ls-files', '-ci', '--exclude-standard'], { cwd: root, encoding: 'utf8' });
  } catch (err) {
    test.skip?.('git unavailable');
    return;
  }
  assert.equal(out.trim(), '', `tracked but gitignored:\n${out}`);
});
