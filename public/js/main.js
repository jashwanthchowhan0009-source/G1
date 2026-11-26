// G1 app: wires ears, brain, voice and screen together.

import { createStore } from './core/store.js';
import { createSettings, VOICE_PRESETS, LLM_PRESETS } from './core/settings.js';
import { createScheduler } from './core/scheduler.js';
import { createBrain } from './core/brain.js';
import { createLLM } from './core/llm.js';
import { createCoreLink } from './core/corelink.js';
import { hasWake, normalizeWake, parseIntent } from './core/nlu.js';
import { sayClock } from './core/datetime.js';
import { createSkills } from './skills/index.js';
import { createPlatform } from './platform.js';
import { createVoice } from './voice/tts.js';
import { createLive } from './voice/live.js';
import { createGuard, PERMISSIONS } from './core/privacy.js';
import { createPhoneLink } from './phonelink.js';
import { createEars } from './voice/stt.js';
import { createBloom, createCardView } from './ui.js';
import { onNative, nativeCall, has as hasNative } from './native.js';

const $ = (id) => document.getElementById(id);
const screen = $('screen');
// The Android app encrypts everything G1 saves with a key locked in the phone's hardware (Android Keystore)
const store = createStore(
  undefined,
  'g1:',
  hasNative('seal') ? { seal: (s) => nativeCall('seal', s), open: (s) => nativeCall('unseal', s) } : null,
);
const settings = createSettings(store);
const platform = createPlatform();
const skills = createSkills();
let server = {};
let state = 'idle';
let busy = false;
let followUpUntil = 0;
let queued = '';
let lastHeard = '';
let lastViaVoice = false; // the last request was spoken: keep the conversation going after the reply
let chipPrefix = ''; // a shortcut chip was tapped: the next thing heard completes it

const hi = () => settings.get().language === 'hi-IN';
const T = (en, hin) => (hi() ? hin : en);

// ---------- screen ----------
const bloom = createBloom($('bloom'));
const cardView = createCardView($('card'), {
  onYes: () => (jobAnswer ? answerJob('yes') : live.active ? live.answer('yes') : hear('yes')),
  onNo: () => (jobAnswer ? answerJob('no') : live.active ? live.answer('no') : hear('no')),
  labels: () => ({ yes: T('Yes, do it', 'Haan, karo'), no: T('No', 'Nahi') }),
});

function setState(next) {
  state = next;
  screen.dataset.state = next;
  bloom.set(next);
  $('mic').setAttribute('aria-label', next === 'listening' ? 'Stop listening' : next === 'speaking' ? 'Stop talking and listen' : 'Talk to G1');
  $('hint').textContent =
    next === 'listening' ? T('Listening', 'Sun raha hu') : next === 'thinking' ? T('One second', 'Ek second') : next === 'speaking' ? T('Tap to interrupt', 'Rokne ke liye tap karo') : idleHint();
}

function idleHint() {
  if (!ears.supported) return T('This browser has no voice input. Type instead, or open G1 in Chrome.', 'Is browser mein voice nahi hai. Type karo, ya G1 ko Chrome mein kholo.');
  return settings.get().handsfree ? T('Say "Hey G1", or tap', '"Hey G1" bolo, ya tap karo') : T('Tap and talk', 'Tap karke bolo');
}

function notice(text) {
  $('notice').textContent = text || '';
  $('notice').hidden = !text;
}

function refreshStatus() {
  $('clock').textContent = sayClock(new Date()).replace(/ (AM|PM)$/, '');
  $('mode').textContent = getLLM() ? 'AI' : T('Basic', 'Basic');
  platform
    .battery()
    .then((b) => ($('battery').textContent = Math.round(b.level * 100) + '%'))
    .catch(() => {});
}

// ---------- brain ----------
let llmCache = { key: '', llm: null };
function getLLM() {
  const cfg = settings.llmConfig(server);
  if (!cfg) return null;
  const key = JSON.stringify(cfg);
  if (llmCache.key !== key) llmCache = { key, llm: createLLM(cfg) };
  return llmCache.llm;
}

const scheduler = createScheduler({ store, onFire: announce });
const ctx = {
  store,
  settings,
  scheduler,
  platform,
  now: () => new Date(),
  fetch: (...a) => fetch(...a),
  core: createCoreLink({ getServer: () => server, settings }),
  server: () => server,
  aiAvailable: () => Boolean(getLLM()),
  guard: null, // set below: permission checks and the activity log for every skill
  get vision() {
    const llm = getLLM();
    return llm ? (photo, q) => llm.see(photo, q, 'You are G1, speaking aloud. Answer in one or two short spoken sentences, in the language of the question. No markdown.') : null;
  },
};
ctx.guard = createGuard({ settings: () => settings.get(), store });
const brain = createBrain({ skills, ctx, getLLM, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });

// ---------- privacy ----------
function fillPrivacy(s) {
  const f = $('settingsForm');
  f.paused.checked = Boolean(s.paused);
  f.localFirst.checked = s.localFirst !== false;
  $('vaultStatus').textContent = store.sealed
    ? T('Everything G1 saves is encrypted on this phone, with a key locked in its hardware.', 'G1 jo bhi save karta hai wo is phone pe encrypted hai, chaabi phone ke hardware mein band hai.')
    : T('In a browser, G1 saves to this browser without encryption. The Android app keeps it encrypted.', 'Browser mein G1 bina encryption ke save karta hai. Android app mein sab encrypted rehta hai.');
  const list = $('permList');
  list.replaceChildren();
  for (const [key, en, hi] of PERMISSIONS) {
    const label = document.createElement('label');
    label.className = 'check';
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.name = `perm_${key}`;
    box.checked = s.permissions?.[key] !== false;
    label.append(box, ' ', T(en, hi));
    list.append(label);
  }
}
function readPrivacy(f) {
  return {
    paused: f.paused.checked,
    localFirst: f.localFirst.checked,
    permissions: Object.fromEntries(PERMISSIONS.map(([key]) => [key, f[`perm_${key}`]?.checked !== false])),
  };
}
function fillActivity() {
  const list = $('activityList');
  list.replaceChildren();
  const items = ctx.guard.activity();
  if (!items.length) {
    const p = document.createElement('p');
    p.textContent = T('Nothing yet.', 'Abhi tak kuch nahi.');
    list.append(p);
    return;
  }
  for (const a of items.slice(0, 100)) {
    const p = document.createElement('p');
    const when = new Date(a.t).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
    const tag = a.blocked ? T(' (blocked)', ' (roka)') : a.waiting ? T(' (asked you)', ' (poocha)') : a.confirmed ? T(' (you said yes)', ' (tumne haan bola)') : a.ok ? '' : T(' (failed)', ' (fail)');
    p.textContent = `${when} · ${a.what || a.tool}${tag}`;
    list.append(p);
  }
}
$('activityBtn').addEventListener('click', () => {
  fillActivity();
  $('activitySheet').showModal();
});
$('activityClear').addEventListener('click', () => {
  ctx.guard.clearActivity();
  fillActivity();
});

// ---------- voice ----------
const voice = createVoice({ settings, getServer: () => server });
const ears = createEars({
  settings,
  onInterim(text) {
    $('heard').textContent = normalizeWake(text);
    bloom.pulse();
  },
  onFinal(raw, { handsfree }) {
    const text = normalizeWake(raw);
    // hands-free: act only when called by name, or right after G1 asked something
    if (handsfree && !hasWake(text) && Date.now() > followUpUntil && !brain.hasPending()) {
      $('heard').textContent = '';
      return;
    }
    hear(text, { voice: true });
  },
  onState(listening) {
    if (listening && !busy) setState('listening');
    else if (!listening && state === 'listening') setState('idle');
  },
  onError(kind) {
    const messages = {
      'mic-blocked': T('The microphone is blocked. Allow it for this site, then tap the button.', 'Microphone band hai. Is site ke liye allow karo, phir button dabao.'),
      'no-mic': T('No microphone found.', 'Microphone nahi mila.'),
      'no-network': T('Voice input needs the internet in this browser.', 'Is browser mein voice ke liye internet chahiye.'),
      unsupported: T('This browser has no voice input. Type instead, or open G1 in Chrome.', 'Is browser mein voice nahi hai. Type karo, ya Chrome mein kholo.'),
      'handsfree-stopped': T('Hands-free stopped. Tap to talk.', 'Hands-free ruk gaya. Tap karke bolo.'),
    };
    notice(messages[kind] || '');
    if (kind === 'unsupported') showTypebar(true);
    setState('idle');
  },
});

/** Everything the user says or types comes through here. */
async function hear(text, { voice: spoken = false } = {}) {
  text = String(text || '').trim();
  if (!text) return;
  lastViaVoice = spoken;
  lastHeard = text;
  if (chipPrefix) {
    // "Call" chip + "Papa" becomes "call Papa", unless the user said a full request anyway
    if (!/^(call|send|tell|whatsapp|message|remind|pay|what|set|play|open|stop|cancel|no|nahi)\b/i.test(text)) text = chipPrefix + text;
    chipPrefix = '';
  }
  if (busy) {
    // G1 is mid-answer: cut it short and take the new request next
    queued = text;
    voice.stop();
    return;
  }
  busy = true;
  ears.pause();
  voice.stop();
  notice('');
  $('heard').textContent = text;
  setState('thinking');
  let reply;
  try {
    reply = await brain.handle(text);
  } catch (e) {
    reply = { say: T('Something went wrong. Try once more?', 'Kuch gadbad ho gayi. Ek baar aur?') };
    console.error(e);
  }
  await present(reply);
  busy = false;
  if (queued) {
    const next = queued;
    queued = '';
    return hear(next);
  }
  afterReply(reply);
}

async function present(reply) {
  if (reply.notice) notice(T('AI brain: ', 'AI: ') + reply.notice);
  if (reply.stop) {
    $('said').textContent = '';
    cardView.clear();
    setState('idle');
    return;
  }
  $('said').textContent = reply.say || '';
  cardView.show(reply.card || null);
  refreshStatus();
  if (reply.say) {
    setState('speaking');
    await voice.speak(reply.say);
  }
  if (voice.lastError && voice.engine() === 'device' && settings.get().tts.elevenKey) notice(T('Natural voice is unavailable, using the device voice.', 'Natural awaaz abhi nahi mil rahi, device ki awaaz chal rahi hai.'));
  setState('idle');
}

function afterReply(reply) {
  if (reply?.stop) return; // "bas", "stop": the conversation is over
  const said = parseIntent(lastHeard);
  if (said?.tool === '_chat' && (said.args.kind === 'thanks' || said.args.kind === 'bye')) return; // "thank you", "bye"

  // A spoken conversation keeps going like a phone call: after G1 answers it listens again, no tap and no
  // "Hey G1" needed. Silence ends it.
  const talking = reply?.expectReply || (lastViaVoice && reply);
  if (talking) followUpUntil = Date.now() + 12000;
  if (settings.get().handsfree) ears.startHandsfree();
  else if (talking && ears.supported) ears.listenOnce();
}

/** "Hey G1" was heard while G1 was closed (Android app), or G1 was opened as the phone's assistant. */
function wakeUp() {
  if (!hasNative('takeWake') || !nativeCall('takeWake')) return;
  if (!$('start').hidden) {
    $('start').hidden = true;
    store.set('started', true);
  }
  if (busy) return;
  voice.stop();
  $('heard').textContent = '';
  $('said').textContent = T('Yes? Go ahead.', 'Haan, bolo.');
  lastViaVoice = true;
  startTalking();
}
onNative('wake', wakeUp);

// ---------------------------------------------------------------- apps (G1 as the home screen)
function fillApps() {
  const list = $('appsList');
  const q = $('appsFind').value.trim().toLowerCase();
  const apps = platform.apps().filter((a) => !q || a.name.toLowerCase().includes(q));
  list.replaceChildren();
  if (!apps.length) {
    const p = document.createElement('p');
    p.textContent = q ? T('No app by that name.', 'Is naam ka koi app nahi.') : T('No apps found.', 'Koi app nahi mila.');
    list.append(p);
    return;
  }
  for (const a of apps) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = a.name;
    b.onclick = () => {
      $('appsSheet').close();
      platform.openApp(a.id);
    };
    list.append(b);
  }
}
if (platform.apps().length) $('appsBtn').hidden = false;
$('appsBtn').addEventListener('click', () => {
  voice.stop();
  ears.pause();
  $('appsFind').value = '';
  fillApps();
  $('appsSheet').showModal();
});
$('appsFind').addEventListener('input', fillApps);
$('appsFind').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  $('appsList').querySelector('button')?.click(); // Enter opens the first match
});
// Home pressed while G1 is the home screen: close everything, back to the main screen
onNative('home', () => {
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
  voice.stop();
});

/** A timer, alarm or reminder is due. */
async function announce(item) {
  if (item.repeat === 'daily') scheduler.add({ ...item, at: item.at + Math.ceil((Date.now() - item.at + 1) / 86400000) * 86400000 });
  if (item.kind === 'check') {
    if (busy) return setTimeout(() => announce({ ...item, repeat: 'none' }), 5000);
    busy = true;
    const r = await brain.runScheduled(item.text);
    busy = false;
    if (!r.say) return;
    platform.vibrate([200, 100, 200]);
    platform.notify('G1', r.say);
    busy = true;
    ears.pause();
    await present(r);
    busy = false;
    return afterReply(null);
  }
  const late = item.lateBy > 90000;
  let say;
  if (item.kind === 'timer') say = T(`Time's up${item.text ? ` for ${item.text}` : ''}.`, `${item.text ? item.text + ' ka ' : ''}timer poora ho gaya.`);
  else if (item.kind === 'alarm') say = T(`It's ${sayClock(new Date(item.at))}. This is your alarm.`, `${sayClock(new Date(item.at))} ho gaye. Alarm.`);
  else say = late ? T(`You had a reminder earlier: ${item.text}.`, `Pehle ek reminder tha: ${item.text}.`) : T(`Reminder: ${item.text}.`, `Reminder: ${item.text}.`);
  platform.vibrate([300, 150, 300]);
  platform.notify('G1', say);
  if (busy) return setTimeout(() => announce(item), 3000);
  busy = true;
  ears.pause();
  await present({ say, card: { type: 'list', title: item.kind === 'timer' ? 'Timer' : item.kind === 'alarm' ? 'Alarm' : 'Reminder', items: [item.text || sayClock(new Date(item.at))] } });
  busy = false;
  afterReply(null);
}

// ---------- G1 on Telegram: tasks sent there are done on this phone ----------
let jobAnswer = null; // waiting for a yes/no on a task from Telegram
async function answerJob(choice) {
  const fn = jobAnswer;
  jobAnswer = null;
  cardView.show(null);
  const done = await fn?.(choice);
  if (done?.say) present({ say: done.say, card: done.card });
}
const phoneLink = createPhoneLink({
  store,
  skills,
  ctx,
  settings,
  on: {
    task: () => voice.unlock?.(),
    confirm(confirm, answer) {
      jobAnswer = answer;
      present({ say: T(`From Telegram: ${confirm.say}`, `Telegram se: ${confirm.say}`), card: confirm.card || { type: 'confirm', title: confirm.say } });
    },
    done: (res) => res?.say && present({ say: T(`From Telegram: ${res.say}`, `Telegram se: ${res.say}`), card: res.card }),
    linked: () => fillTelegram(),
  },
});
function fillTelegram(code) {
  const linked = phoneLink.linked();
  $('tgLink').textContent = linked ? T('Unlink Telegram', 'Telegram unlink karo') : T('Link Telegram', 'Telegram link karo');
  $('tgStatus').textContent = code
    ? T(`Send this to your G1 bot on Telegram: /link ${code} (valid 10 minutes)`, `Telegram pe apne G1 bot ko bhejo: /link ${code} (10 minute tak chalega)`)
    : linked
      ? T('Linked. Tasks you send G1 on Telegram run on this phone.', 'Link ho gaya. Telegram pe bheje kaam is phone pe hote hain.')
      : T('Text or send voice notes to G1 on Telegram; it uses this phone to call, pay, message and play.', 'Telegram pe G1 ko message ya voice note bhejo; wo is phone se call, payment, message aur music karta hai.');
}
$('tgLink').addEventListener('click', async () => {
  try {
    if (phoneLink.linked()) {
      await phoneLink.unlink();
      fillTelegram();
    } else {
      fillTelegram(await phoneLink.pair());
    }
  } catch (e) {
    $('tgStatus').textContent = String(e.message || e);
  }
});
onNative('jobs', () => phoneLink.poll());

// ---------- live call ----------
let liveDownUntil = 0;
async function livePost(path, body) {
  const pass = settings.get().passcode;
  const res = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(pass ? { 'x-g1-pass': pass } : {}) }, body: JSON.stringify(body || {}) });
  return res.json();
}
const live = createLive({
  skills,
  ctx,
  settings,
  serverPost: livePost,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  on: {
    state(s, why) {
      if (s === 'off') {
        $('mic').classList.remove('live');
        setState('idle');
        if (why === 'dropped') notice(T('The call dropped. Tap to talk again.', 'Call kat gayi. Dobara tap karo.'));
        return;
      }
      $('mic').classList.add('live');
      if (s === 'connecting') {
        notice('');
        setState('thinking');
        $('hint').textContent = T('Connecting…', 'Jod raha hu…');
        return;
      }
      setState(s);
      if (s === 'listening') $('hint').textContent = T('On a call with G1. Just talk. Tap to hang up.', 'G1 se call chal rahi hai. Bas bolo. Band karne ke liye tap.');
    },
    heard: (t) => ($('heard').textContent = normalizeWake(t)),
    said: (t) => ($('said').textContent = t),
    card: (c) => cardView.show(c || null),
    notice: (t) => notice(t),
    error(e) {
      liveDownUntil = Date.now() + 10 * 60000;
      notice(e === 'mic' ? T('Allow the microphone to talk to G1.', 'G1 se baat karne ke liye mic allow karo.') : T('Live call is not available right now, using normal mode.', 'Live call abhi nahi chal rahi, normal mode chal raha hai.'));
    },
  },
});
const liveReady = () => settings.get().live !== false && Date.now() > liveDownUntil && live.supported(server);

/** Starts a live call; falls back to one normal listen if it can't connect. */
function startTalking() {
  if (!liveReady()) return ears.listenOnce();
  voice.stop();
  ears.stopHandsfree();
  live.start().then((ok) => {
    if (!ok && ears.supported) ears.listenOnce();
  });
}
// G1 went to the background (another app opened): end the call so the mic is free
document.addEventListener('visibilitychange', () => document.hidden && live.active && live.stop('hidden'));

// ---------- controls ----------
function micPressed() {
  voice.unlock();
  if (live.active) return live.stop('user');
  if (state === 'listening') return ears.finish();
  if (state === 'thinking') return;
  if (state === 'speaking') voice.stop();
  if (!ears.supported) {
    showTypebar(true);
    return notice(T('This browser has no voice input. Type instead, or open G1 in Chrome.', 'Is browser mein voice nahi hai. Type karo, ya Chrome mein kholo.'));
  }
  $('heard').textContent = '';
  startTalking();
}

function showTypebar(on) {
  $('typebar').hidden = !on;
  $('keys').setAttribute('aria-pressed', String(on));
  if (on) $('typed').focus();
}

$('mic').addEventListener('click', micPressed);

// Shortcut chips: one tap starts the request, G1 asks for the rest and listens.
const CHIPS = {
  call: { prefix: 'call ', en: 'Who should I call?', hi: 'Kisko call karu?' },
  message: { prefix: 'send a whatsapp to ', en: 'Who is it for, and what should I say?', hi: 'Kisko bhejna hai, aur kya bolu?' },
  remind: { prefix: 'remind me to ', en: 'Remind you about what, and when?', hi: 'Kis cheez ka reminder, aur kab?' },
  pay: { prefix: 'pay ', en: 'Pay whom, and how much?', hi: 'Kisko, aur kitne rupaye?' },
};
$('chips').addEventListener('click', async (e) => {
  const key = e.target.closest('button')?.dataset.chip;
  if (!key || busy) return;
  voice.unlock();
  if (key === 'weather') return hear(T("what's the weather", 'aaj mausam kaisa hai'));
  const chip = CHIPS[key];
  busy = true;
  ears.pause();
  $('heard').textContent = '';
  await present({ say: T(chip.en, chip.hi) });
  busy = false;
  chipPrefix = chip.prefix;
  if (!ears.supported) showTypebar(true);
  afterReply({ expectReply: true });
});
$('keys').addEventListener('click', () => showTypebar($('typebar').hidden));
$('typebar').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('typed').value;
  $('typed').value = '';
  voice.unlock();
  hear(text);
});
$('examples').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || !$('start').hidden) return;
  voice.unlock();
  hear(b.textContent);
});
document.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || e.repeat || /INPUT|SELECT|TEXTAREA|BUTTON/.test(document.activeElement?.tagName || '') || !$('start').hidden || $('settings').open) return;
  e.preventDefault();
  if (state !== 'listening') micPressed();
});
document.addEventListener('keyup', (e) => {
  if (e.code === 'Space' && state === 'listening' && !/INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || '')) ears.finish();
});

$('startBtn').addEventListener('click', async () => {
  voice.unlock();
  $('start').hidden = true;
  store.set('started', true);
  const hello = brain.greet();
  busy = true;
  await present({ say: hello });
  busy = false;
  afterReply({ expectReply: true });
});

// ---------- settings ----------
const form = $('settingsForm');
function fillSettings() {
  const s = settings.get();
  const f = form.elements;
  f.userName.value = s.userName;
  f.language.value = s.language;
  f.homeCity.value = s.homeCity;
  f.handsfree.checked = s.handsfree;
  f.live.checked = s.live !== false;
  fillPrivacy(s);
  fillTelegram();
  f.provider.value = s.llm.provider;
  f.apiKey.value = s.llm.apiKey;
  f.model.value = s.llm.model;
  f.baseUrl.value = s.llm.baseUrl;
  f.elevenKey.value = s.tts.elevenKey;
  f.rate.value = s.tts.rate;
  f.passcode.value = s.passcode;
  f.preset.replaceChildren(...VOICE_PRESETS.map((p) => new Option(p.label, p.id, false, p.id === s.tts.preset)));
  f.browserVoice.replaceChildren(new Option('Best available', ''), ...voice.deviceVoices().slice(0, 12).map((v) => new Option(`${v.name} (${v.lang})`, v.name, false, v.name === s.tts.browserVoice)));
  form.querySelector('[data-only="custom"]').hidden = s.llm.provider !== 'custom';
  $('brainStatus').textContent = server.llm
    ? 'AI is on through your G1 server. A key here is optional.'
    : getLLM()
      ? `AI is on: ${LLM_PRESETS[s.llm.provider]?.label || 'custom service'}.`
      : 'Basic mode understands everyday commands. Add an AI key for open conversation, any language, and camera questions.';
  $('voiceStatus').textContent =
    voice.engine() === 'natural' ? 'Natural voice is on.' : 'Using this device\'s voice. Add an ElevenLabs key for the natural, human-sounding one.';
}
function readSettings() {
  const f = form.elements;
  return {
    userName: f.userName.value.trim(),
    language: f.language.value,
    homeCity: f.homeCity.value.trim(),
    handsfree: f.handsfree.checked,
    live: f.live.checked,
    ...readPrivacy(f),
    passcode: f.passcode.value.trim(),
    llm: { provider: f.provider.value, apiKey: f.apiKey.value.trim(), model: f.model.value.trim(), baseUrl: f.baseUrl.value.trim() },
    tts: { elevenKey: f.elevenKey.value.trim(), preset: f.preset.value, voiceId: '', browserVoice: f.browserVoice.value, rate: Number(f.rate.value) || 1 },
  };
}
// Connections: what G1 may use on this phone. Each one is Android's own permission, asked once.
const CONNECTIONS = [
  ['microphone', 'Microphone', 'So G1 can hear you'],
  ['contacts', 'Contacts', 'Call and message people by name'],
  ['calls', 'Phone calls', 'Place calls for you'],
  ['camera', 'Camera', 'Photos and "what is this?"'],
  ['location', 'Location', 'Weather, directions, places near you'],
  ['notifications', 'Notifications', 'Reminders when the screen is off'],
  ['wake', 'Hey G1, anytime', 'Wake G1 by voice even when it is closed. Offline, on this phone only'],
  ['update', 'Updates', 'G1 tells you when a new version is out'],
  ['home', 'G1 as home screen', 'No app grid, no scrolling. Ask G1 or tap Apps'],
];
function fillConnections() {
  const state = platform.permissions();
  const list = $('connList');
  list.replaceChildren();
  if (!state) {
    $('connHelp').textContent = 'In a browser G1 asks for the microphone, camera and location when it needs them. For contacts, calls, SMS and alarms that ring when G1 is closed, install the G1 Android app.';
    return;
  }
  $('connHelp').textContent = 'Nothing is sent, paid or posted without your yes. Contacts stay on this phone.';
  for (const [key, title, why] of CONNECTIONS) {
    if (!(key in state)) continue; // an older G1 app without this feature
    const row = document.createElement('div');
    row.className = 'conn';
    const text = document.createElement('div');
    const b = document.createElement('b');
    b.textContent = title;
    const sub = document.createElement('span');
    sub.textContent = why;
    text.append(b, sub);
    let action;
    if (state[key]) {
      action = document.createElement('em');
      action.textContent = 'On';
    } else {
      action = document.createElement('button');
      action.type = 'button';
      action.textContent = key === 'update' ? 'Check now' : 'Allow';
      action.onclick = () => platform.requestPermission(key);
    }
    row.append(text, action);
    list.append(row);
  }
}
onNative('permissions', () => $('settings').open && fillConnections());

$('gear').addEventListener('click', () => {
  voice.stop();
  ears.pause();
  fillSettings();
  fillConnections();
  $('settings').show();
});
form.elements.provider.addEventListener('change', (e) => (form.querySelector('[data-only="custom"]').hidden = e.target.value !== 'custom'));
$('settings').addEventListener('close', () => {
  if ($('settings').returnValue === 'save') settings.set(readSettings());
  refreshStatus();
  setState('idle');
  if (settings.get().handsfree && $('start').hidden) ears.startHandsfree();
  else ears.stopHandsfree();
});
$('hearIt').addEventListener('click', () => {
  settings.set(readSettings());
  voice.unlock();
  voice.speak(T("Hey, it's G1. This is how I sound.", 'Hey, main G1 hu. Meri awaaz aisi hai.'));
});
$('erase').addEventListener('click', () => {
  if (!confirm('Erase all G1 contacts, notes, reminders and settings on this device?')) return;
  scheduler.stop();
  store.wipe();
  Object.keys(localStorage).filter((k) => k.startsWith('g1:')).forEach((k) => localStorage.removeItem(k));
  location.reload();
});

// ---------- start ----------
async function boot() {
  store.sealAll(); // anything saved before the vault existed gets encrypted now
  setState('idle');
  refreshStatus();
  setInterval(refreshStatus, 20000);
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (res.ok) server = await res.json();
  } catch {
    server = {}; // plain static hosting: keys live in settings on the device
  }
  refreshStatus();
  scheduler.resume();
  if (!ears.supported) showTypebar(true);
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('/sw.js').catch(() => {});
  globalThis.g1 = { brain, hear, settings, store, skills, voice, ears, get server() { return server; } };
  document.documentElement.dataset.ready = 'true';
  wakeUp(); // opened by "Hey G1"
  phoneLink.start(); // tasks from Telegram
}
boot();
