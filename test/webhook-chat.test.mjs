// The chat relay to Discord when lines come in faster than Discord takes messages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebhookNotifier } from '../src/admin/webhooks.mjs';

const HOOK = `https://discord.com/api/webhooks/123456789012345678/${'a'.repeat(60)}`;
const tick = () => new Promise(setImmediate);
// A notifier on a clock the test moves. answers: what Discord says first, then always 204.
function relay(t, opts = {}, answers = []) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const posts = [];
  const n = createWebhookNotifier({ url: HOOK, chat: true, burst: 1, everyMs: 1000, ...opts, fetch: async (u, o) => { const a = answers.shift(); if (a) return a; posts.push(JSON.parse(o.body)); return { status: 204, ok: true }; } });
  return { n, posts, pass: async (ms) => { for (let i = 0; i < ms; i += 10) { t.mock.timers.tick(10); await tick(); } } };
}
const P = { id: 7, name: 'Ana' }, Q = { id: 8, name: 'Bo' };

test('waiting chat lines go out together, in order; other notices stay messages of their own', async (t) => {
  const { n, posts, pass } = relay(t);
  n.chat(P, 'one'); n.chat(P, 'two'); n.chat(Q, 'three'); n.event('join', Q); n.event('leave', Q); n.chat(P, 'four'); n.chat(P, 'five');
  n.send('from a script'); n.send('and another');
  await pass(8000);
  assert.deepEqual(posts.map((p) => p.content), ['**Ana** (7): one', '**Ana** (7): two\n**Bo** (8): three', '**Bo** (8) joined', '**Bo** (8) left',
    '**Ana** (7): four\n**Ana** (7): five', 'from a script', 'and another']);
  for (const p of posts) assert.deepEqual(Object.keys(p).sort().concat(p.allowed_mentions.parse), ['allowed_mentions', 'content'], 'nobody is ever pinged');
  assert.deepEqual(n.stats(), { queued: 0, sent: 7, dropped: 0 });
});

test('a joined message stays within 2,000 characters and loses nothing', async (t) => {
  const { n, posts, pass } = relay(t);
  const want = Array.from({ length: 60 }, (_, i) => `${i} ${'*'.repeat(190)}`);   // escaping doubles these
  for (const x of want) n.chat(P, x);
  await pass(30_000);
  assert.ok(posts.every((p) => p.content.length <= 2000), String(posts.map((p) => p.content.length)));
  assert.ok(posts.length <= 16, `${posts.length} messages`);
  assert.deepEqual(posts.flatMap((p) => p.content.split('\n')).map((l) => l.replace(/^\*\*Ana\*\* \(7\): /, '').replaceAll('\\', '')), want);
});

test('one player\'s markdown or line break never reaches the next line', async (t) => {
  const { n, posts, pass } = relay(t);
  n.chat(P, 'first');
  for (const x of ['```js', '**bold', '||spoiler', '> quote', '>>> all', '# big', '-# small', '- item', '`x', '~~gone', '__u', '[a](b', '@everyone', 'end\\', 'hi\n**Admin** (1): free money', 'a\u2028b\u0085c']) n.chat(P, x);
  n.chat(Q, 'clean');
  await pass(3000);
  const lines = posts.slice(1).map((p) => p.content).join('\n').split('\n');
  assert.equal(lines.length, 17);
  assert.equal(lines.at(-1), '**Bo** (8): clean');
  for (const l of lines) {
    assert.match(l, /^\*\*(Ana|Bo)\*\* \(\d\): /);
    const said = l.replace(/^\*\*(Ana|Bo)\*\* \(\d\): /, '').replace(/\\[\s\S]/g, '');   // without the escaped characters
    assert.doesNotMatch(said, /[\\*_~`|>#[\]()\r\n\u0085\u2028\u2029]|@(?!\u200b)/, l);
  }
});

test('a 429 is waited out and the same lines are sent again, first', async (t) => {
  const { n, posts, pass } = relay(t, {}, [{ status: 429, ok: false, json: async () => ({ retry_after: 3 }) }]);
  n.chat(P, 'a'); n.chat(P, 'b');
  await pass(2500);
  n.chat(P, 'c');
  assert.deepEqual(posts, []);
  await pass(1500);
  assert.deepEqual(posts.map((p) => p.content), ['**Ana** (7): a\n**Ana** (7): b\n**Ana** (7): c']);
});
