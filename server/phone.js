// Phone link: G1 on Telegram works hand in hand with the owner's phone.
// "Papa ko call karo" on Telegram -> the agent queues a job for the linked phone -> the phone shows it
// (the owner taps, the phone does it, and payments/messages still need a yes there) -> the phone reports
// back and G1 replies on Telegram.
//
// The phone proves who it is with a random device token; the server keeps only its hash.

import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { createStore, getJson, setJson } from './store.js';
import { json, locked } from './handlers.js';
import { createSkills } from '../public/js/skills/index.js';

// What the phone can do when asked from Telegram (each runs through the phone's own permissions and yes/no gate)
export const PHONE_SKILLS = ['call_contact', 'send_message', 'pay_upi', 'set_timer', 'open_website', 'play_media', 'navigate', 'flashlight'];

const hashOf = (device) => createHash('sha256').update('g1-device:' + device).digest('hex').slice(0, 40);
const K = {
  pair: (code) => 'g1:phone:pair:' + code,
  chat: (chatId) => 'g1:phone:chat:' + chatId,
  dev: (h) => 'g1:phone:dev:' + h,
  queue: (h) => 'g1:phone:q:' + h,
};

/** The phone skills as tools for the Telegram agent: phone_call_contact, phone_pay_upi, ... */
export function phoneTools() {
  const all = createSkills().toolSchemas().map((t) => t.function || t);
  return all
    .filter((t) => PHONE_SKILLS.includes(t.name))
    .map((t) => ({ name: 'phone_' + t.name, description: `On the owner's phone: ${t.description} The phone shows it to the owner, who taps to do it.`, parameters: t.parameters }));
}

export async function linkedDevice(store, chatId) {
  return store.cmd('GET', K.chat(chatId));
}

/** Telegram "/link 123456": binds this chat to the phone that showed the code. */
export async function linkChat(store, code, chatId) {
  const h = await store.cmd('GET', K.pair(String(code).replace(/\D/g, '')));
  if (!h) return false;
  await store.cmd('SET', K.chat(chatId), h);
  await store.cmd('SET', K.dev(h), String(chatId));
  await store.cmd('DEL', K.pair(code));
  return true;
}

/** Agent tool phone_<skill>: queue it for the linked phone. */
export async function queuePhoneJob(store, chatId, toolName, args, now = Date.now()) {
  const skill = String(toolName).replace(/^phone_/, '');
  if (!PHONE_SKILLS.includes(skill)) return { ok: false, error: 'not a phone action' };
  const h = await linkedDevice(store, chatId);
  if (!h) return { ok: false, error: 'phone_not_linked', note: 'Tell the user: open the G1 app, Settings, Link Telegram, and send the /link code here.' };
  const q = await getJson(store, K.queue(h), []);
  const job = { id: randomUUID().slice(0, 8), skill, args: args || {}, at: now };
  await setJson(store, K.queue(h), [...q, job].slice(-20));
  return { ok: true, sent_to_phone: true, id: job.id, note: 'Sent to the phone. It does it when the owner taps the notification there (payments and messages also ask yes/no). The phone reports back here.' };
}

async function tgSend(env, fetchImpl, chatId, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) return;
  await fetchImpl(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: String(text).slice(0, 4000) }),
  }).catch(() => {});
}

/**
 * /api/phone
 *   POST { pair: true }                  -> { device, code }   (phone starts linking)
 *   GET  (x-g1-device)                   -> { jobs, linked }   (phone collects its jobs)
 *   POST { done, ok, say } (x-g1-device) -> reports a job's result to Telegram
 *   POST { unlink: true } (x-g1-device)  -> forgets the link
 */
export async function phone(request, env, fetchImpl = fetch) {
  if (locked(request, env)) return json({ error: 'Wrong or missing G1 passcode' }, 401);
  const store = createStore(env, fetchImpl);
  if (store.kind === 'memory' && env.VERCEL) return json({ error: 'Phone link needs storage: connect Upstash Redis in Vercel (Storage tab) and redeploy.' }, 503);
  const device = request.headers.get('x-g1-device') || '';
  const h = device ? hashOf(device) : '';

  if (request.method === 'GET') {
    if (!h) return json({ error: 'x-g1-device missing' }, 400);
    const chat = await store.cmd('GET', K.dev(h));
    const jobs = await getJson(store, K.queue(h), []);
    if (jobs.length) await store.cmd('DEL', K.queue(h));
    return json({ linked: Boolean(chat), jobs });
  }
  if (request.method !== 'POST') return json({ error: 'Use GET or POST' }, 405);
  const body = await request.json().catch(() => ({}));

  if (body.pair) {
    if (!env.TELEGRAM_BOT_TOKEN) return json({ error: 'The Telegram bot is not set up yet (TELEGRAM_BOT_TOKEN).' }, 503);
    const fresh = randomBytes(24).toString('hex');
    const code = String(randomInt(100000, 1000000));
    await store.cmd('SET', K.pair(code), hashOf(fresh), 'EX', '600');
    return json({ device: fresh, code, expiresInMin: 10 });
  }
  if (!h) return json({ error: 'x-g1-device missing' }, 400);
  const chat = await store.cmd('GET', K.dev(h));
  if (body.unlink) {
    if (chat) await store.cmd('DEL', K.chat(chat));
    await store.cmd('DEL', K.dev(h));
    await store.cmd('DEL', K.queue(h));
    return json({ ok: true });
  }
  if (body.done) {
    if (!chat) return json({ error: 'not linked' }, 404);
    const say = String(body.say || (body.ok === false ? 'Phone pe nahi hua.' : 'Ho gaya.')).slice(0, 500);
    await tgSend(env, fetchImpl, chat, `${body.ok === false ? '⚠️' : '✅'} Phone: ${say}`);
    return json({ ok: true });
  }
  return json({ error: 'nothing to do' }, 400);
}
