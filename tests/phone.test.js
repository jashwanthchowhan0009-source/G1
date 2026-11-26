import test from 'node:test';
import assert from 'node:assert/strict';
import { phone, phoneTools } from '../server/phone.js';
import { telegram, webhookSecret } from '../server/telegram.js';

// A fake Upstash Redis (REST) plus fake Telegram and AI, all behind one fetch
function world(aiScript) {
  const kv = new Map();
  const sent = [];
  let ai = 0;
  const fetchImpl = async (url, init = {}) => {
    url = String(url);
    if (url.startsWith('https://redis.test')) {
      const [op, k, v, ...rest] = JSON.parse(init.body);
      let result = null;
      if (op === 'GET') result = kv.has(k) ? kv.get(k) : null;
      if (op === 'SET') {
        if (rest.includes('NX') && kv.has(k)) result = null;
        else (kv.set(k, v), (result = 'OK'));
      }
      if (op === 'DEL') result = kv.delete(k) ? 1 : 0;
      return new Response(JSON.stringify({ result }));
    }
    if (url.includes('api.telegram.org')) {
      const body = JSON.parse(init.body || '{}');
      if (url.endsWith('/sendMessage')) sent.push(body.text);
      return new Response(JSON.stringify({ ok: true, result: {} }));
    }
    if (url.includes('generativelanguage') || url.includes('/chat/completions')) {
      const step = aiScript[Math.min(ai++, aiScript.length - 1)];
      const message = step.call
        ? { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: step.call, arguments: JSON.stringify(step.args) } }] }
        : { role: 'assistant', content: step.text };
      return new Response(JSON.stringify({ choices: [{ message }] }));
    }
    return new Response('{}', { status: 404 });
  };
  return { kv, sent, fetchImpl };
}

const ENV = { TELEGRAM_BOT_TOKEN: '123:abc', UPSTASH_REDIS_REST_URL: 'https://redis.test', UPSTASH_REDIS_REST_TOKEN: 't', LLM_API_KEY: 'k' };
const tgUpdate = (id, text) =>
  new Request('http://x/api/telegram', {
    method: 'POST',
    headers: { 'x-telegram-bot-api-secret-token': webhookSecret(ENV.TELEGRAM_BOT_TOKEN) },
    body: JSON.stringify({ update_id: id, message: { chat: { id: 77, type: 'private' }, from: { id: 77 }, text } }),
  });
const call = (fetchImpl, method, body, device) =>
  phone(new Request('http://x/api/phone', { method, headers: device ? { 'x-g1-device': device } : {}, body: body ? JSON.stringify(body) : undefined }), ENV, fetchImpl).then((r) => r.json());

test('phone link: Telegram asks, the phone does it, Telegram hears back', async () => {
  assert.deepEqual(phoneTools().map((t) => t.name).sort().slice(0, 3), ['phone_call_contact', 'phone_flashlight', 'phone_navigate']);
  const w = world([{ call: 'phone_call_contact', args: { name: 'Papa' } }, { text: 'Phone pe bhej diya, wahan tap karo.' }]);

  // 1. the app asks for a code
  const { device, code } = await call(w.fetchImpl, 'POST', { pair: true });
  assert.match(code, /^\d{6}$/);
  assert.equal(device.length, 48);
  assert.ok(![...w.kv.values()].includes(device), 'the server never stores the device token itself');

  // 2. the owner sends /link CODE on Telegram (wrong code first)
  await telegram(tgUpdate(1, '/link 000000'), ENV, w.fetchImpl);
  assert.match(w.sent.at(-1), /galat/);
  await telegram(tgUpdate(2, `/link ${code}`), ENV, w.fetchImpl);
  assert.match(w.sent.at(-1), /link ho gaya/);

  // 3. "Papa ko call karo" on Telegram queues a job for the phone
  await telegram(tgUpdate(3, 'Papa ko call karo'), ENV, w.fetchImpl);
  assert.match(w.sent.at(-1), /Phone pe bhej diya/);

  // 4. the phone collects it once, and only with its own token
  assert.deepEqual((await call(w.fetchImpl, 'GET', null, 'someone-else')).jobs, []);
  const got = await call(w.fetchImpl, 'GET', null, device);
  assert.equal(got.linked, true);
  assert.equal(got.jobs.length, 1);
  assert.equal(got.jobs[0].skill, 'call_contact');
  assert.deepEqual(got.jobs[0].args, { name: 'Papa' });
  assert.equal((await call(w.fetchImpl, 'GET', null, device)).jobs.length, 0, 'a job is delivered once');

  // 5. the phone reports back, Telegram gets it
  await call(w.fetchImpl, 'POST', { done: got.jobs[0].id, ok: true, say: 'Papa ko call lag rahi hai.' }, device);
  assert.match(w.sent.at(-1), /Phone: Papa ko call lag rahi hai/);

  // 6. unlink: nothing more reaches this phone
  await call(w.fetchImpl, 'POST', { unlink: true }, device);
  assert.equal((await call(w.fetchImpl, 'GET', null, device)).linked, false);
});
