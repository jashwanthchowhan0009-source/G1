// G1 on Telegram, hand in hand with this phone. Tasks the owner sends G1 on Telegram ("Papa ko call karo")
// arrive here; the phone does them through the same skills, permissions and yes/no gate as when you speak,
// then tells Telegram how it went.

import { has as hasNative, nativeCall } from './native.js';

export function createPhoneLink({ store, skills, ctx, settings, on = {} }) {
  const emit = (n, ...a) => on[n]?.(...a);
  const link = () => store.get('phoneLink', null);
  const device = () => link()?.device || '';
  let timer = null;
  let busy = false;

  async function api(method, body) {
    const pass = settings.get().passcode;
    const res = await fetch('/api/phone', {
      method,
      headers: { 'Content-Type': 'application/json', ...(device() ? { 'x-g1-device': device() } : {}), ...(pass ? { 'x-g1-pass': pass } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || `phone link ${res.status}`);
    return j;
  }

  /** Starts linking: returns the 6-digit code to send as "/link CODE" on Telegram. */
  async function pair() {
    const { device: fresh, code } = await api('POST', { pair: true });
    store.set('phoneLink', { device: fresh, since: Date.now(), linked: false });
    if (hasNative('setLink')) nativeCall('setLink', fresh);
    start();
    return code;
  }

  async function unlink() {
    try {
      if (device()) await api('POST', { unlink: true });
    } finally {
      store.remove('phoneLink');
      if (hasNative('setLink')) nativeCall('setLink', '');
      stop();
    }
  }

  async function report(job, res) {
    try {
      await api('POST', { done: job.id, ok: res?.ok !== false, say: res?.say || '' });
    } catch {
      /* offline: Telegram just won't hear back */
    }
  }

  /** Does one task from Telegram. Anything that needs a yes is handed to the screen first. */
  async function run(job) {
    const skill = skills.get(job.skill);
    if (!skill) return report(job, { ok: false, say: `I can't do "${job.skill}" on the phone.` });
    let res;
    try {
      res = (await skill.run(job.args || {}, ctx)) || { ok: true };
    } catch (e) {
      return report(job, { ok: false, say: String(e?.message || e) });
    }
    if (res.confirm) {
      emit('confirm', res.confirm, async (choice) => {
        if (choice !== 'yes') return report(job, { ok: false, say: 'Cancelled on the phone.' });
        const done = (await res.confirm.proceed()) || {};
        report(job, done);
        return done;
      });
      return;
    }
    emit('done', res);
    report(job, res);
  }

  async function handle(jobs) {
    for (const job of jobs || []) {
      emit('task', job);
      await run(job);
    }
  }

  /** Checks the server (while G1 is open) and anything the Android app collected while closed. */
  async function poll() {
    if (busy || !device()) return;
    busy = true;
    try {
      if (hasNative('takeJobs')) await handle(JSON.parse(nativeCall('takeJobs') || '[]'));
      const r = await api('GET');
      if (r.linked && !link()?.linked) {
        store.set('phoneLink', { ...link(), linked: true });
        emit('linked');
      }
      await handle(r.jobs);
    } catch {
      /* offline or server busy: next round */
    } finally {
      busy = false;
    }
  }

  function start() {
    if (timer || !device()) return;
    poll();
    timer = setInterval(() => !document.hidden && poll(), 5000);
  }
  function stop() {
    clearInterval(timer);
    timer = null;
  }

  return { pair, unlink, poll, start, stop, linked: () => Boolean(link()?.linked), pending: () => Boolean(device() && !link()?.linked) };
}
