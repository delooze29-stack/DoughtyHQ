// =====================================================================
//  Doughty HQ: Alexa skill backend (Cloudflare Worker)
// ---------------------------------------------------------------------
//  Settings → Variables and Secrets on the Worker:
//    FIREBASE_API_KEY  (Text)    the apiKey from the app's Firebase config
//    ALEXA_PASSWORD    (Secret)  password you gave alexa@doughty-hq.app in Firebase
//    SKILL_ID          (Text)    your skill's ID, starts amzn1.ask.skill.
// =====================================================================

const PROJECT = 'doughty-hq';
const EMAIL = 'alexa@doughty-hq.app';
const TZ = 'Europe/London';
const NAMES = { mathew: 'Mathew', natalie: 'Natalie', jessica: 'Jessica', daniel: 'Daniel', alexa: 'Alexa' };
const FAMILY = ['mathew', 'natalie', 'jessica', 'daniel'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// ---------- Firebase sign-in (cached) ----------
let token = null, tokenExp = 0;
async function getToken(env) {
  if (token && Date.now() < tokenExp) return token;
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${env.FIREBASE_API_KEY}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: env.ALEXA_PASSWORD, returnSecureToken: true }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error('Firebase sign-in failed: ' + (j.error?.message || r.status));
  token = j.idToken;
  tokenExp = Date.now() + (Number(j.expiresIn || 3600) - 300) * 1000;
  return token;
}

// ---------- Firestore (REST) ----------
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
function fromValue(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('timestampValue' in v) return Date.parse(v.timestampValue);
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromValue);
  if ('mapValue' in v) return fromFields(v.mapValue.fields || {});
  return null;
}
function fromFields(f) { const o = {}; for (const k in f) o[k] = fromValue(f[k]); return o; }
function toValue(x) {
  if (typeof x === 'string') return { stringValue: x };
  if (typeof x === 'boolean') return { booleanValue: x };
  if (Number.isInteger(x)) return { integerValue: String(x) };
  if (typeof x === 'number') return { doubleValue: x };
  return { nullValue: null };
}
async function list(env, col) {
  const t = await getToken(env);
  const out = []; let page = '';
  do {
    const r = await fetch(`${BASE}/${col}?pageSize=300${page ? '&pageToken=' + encodeURIComponent(page) : ''}`, { headers: { authorization: 'Bearer ' + t } });
    const j = await r.json();
    if (!r.ok) throw new Error(col + ': ' + (j.error?.message || r.status));
    for (const d of j.documents || []) out.push({ id: d.name.split('/').pop(), ...fromFields(d.fields || {}) });
    page = j.nextPageToken || '';
  } while (page && out.length < 2000);
  return out;
}
async function add(env, col, data) {
  const t = await getToken(env);
  const fields = {}; for (const k in data) fields[k] = toValue(data[k]);
  const r = await fetch(`${BASE}/${col}`, {
    method: 'POST', headers: { authorization: 'Bearer ' + t, 'content-type': 'application/json' },
    body: JSON.stringify({ fields }),
  });
  if (!r.ok) throw new Error('add ' + col + ' failed: ' + r.status + ' ' + await r.text());
}

// ---------- dates (UK time) ----------
const ukDate = (plusDays = 0) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + plusDays * 864e5));
const parse = s => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const ymd = d => d.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = parse(s); d.setUTCDate(d.getUTCDate() + n); return ymd(d); };
const time12 = t => { if (!t) return ''; let [h, m] = t.split(':').map(Number); const ap = h >= 12 ? 'pm' : 'am'; h = h % 12 || 12; return m ? `${h}:${String(m).padStart(2, '0')} ${ap}` : `${h} ${ap}`; };

function occursOn(ev, ds) {
  if (!ev.date || ds < ev.date) return false;
  if (ev.until && ds > ev.until) return false;
  const r = ev.repeat || 'none';
  if (r === 'none') return ds <= (ev.endDate || ev.date);
  const a = parse(ev.date), b = parse(ds);
  if (r === 'daily') return true;
  if (r === 'weekly') return a.getUTCDay() === b.getUTCDay();
  if (r === 'fortnightly') return a.getUTCDay() === b.getUTCDay() && Math.round((b - a) / 864e5) % 14 === 0;
  if (r === 'monthly') return a.getUTCDate() === b.getUTCDate();
  if (r === 'yearly') return a.getUTCDate() === b.getUTCDate() && a.getUTCMonth() === b.getUTCMonth();
  return false;
}
const eventsOn = (events, ds) => events.filter(e => occursOn(e, ds))
  .sort((a, b) => (a.allDay ? '' : a.start || '99').localeCompare(b.allDay ? '' : b.start || '99'));

const mondayOf = ds => { const d = parse(ds); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return ymd(d); };
const weekIndex = ds => Math.round((parse(mondayOf(ds)) - Date.UTC(2024, 0, 1)) / (7 * 864e5));
const choreDue = (c, ds) => !c.days || !c.days.length || c.days.includes(parse(ds).getUTCDay());
const choreWho = (c, ds) => { const w = c.who && c.who.length ? c.who : ['anyone']; return w[((weekIndex(ds) % w.length) + w.length) % w.length]; };

// ---------- speech helpers ----------
const name = id => NAMES[id] || 'someone';
const join = a => a.length <= 1 ? (a[0] || '') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
const plural = (n, one, many) => n === 1 ? one : many.replace('#', n);
const whoFor = who => (!who || !who.length || who.length >= FAMILY.length) ? 'for everyone' : 'for ' + join(who.map(name));
const evLine = e => `${e.allDay ? '' : 'at ' + time12(e.start) + ', '}${e.title} ${whoFor(e.who)}`;
const activeNotices = (ns, today) => ns.filter(n => !n.expires || n.expires >= today);

const SHOP_CATS = [
  ['drinks', /juice|squash|\bpop\b|cola|coke|pepsi|water|beer|wine|lager|cider|fanta|tango/],
  ['house', /loo roll|toilet|kitchen roll|bin bag|washing|soap|shampoo|conditioner|toothpaste|bleach|cleaner|foil|cling|dishwasher|fairy|deodorant|shower gel|tissues|sponge|battery|batteries|bulb/],
  ['meat', /chicken|beef|mince|pork|bacon|sausage|\bham\b|fish|salmon|tuna|lamb|turkey|steak|chorizo|prawn/],
  ['dairy', /milk|cheese|butter|yog|egg|cream/],
  ['bakery', /bread|roll|\bbun|wrap|crumpet|bagel|cake|croissant|muffin|pitta|naan/],
  ['cupboard', /pasta|rice|beans|cereal|\btea\b|coffee|sugar|flour|sauce|soup|\btin|oil|spice|crisps|biscuit|choc|jam|ketchup|mayo|noodle|gravy|stock|honey|peanut|snack/],
  ['frozen', /frozen|\bice\b|ice lolly|chips|pizza|\bpeas\b|nuggets|fish fingers/],
  ['veg', /apple|banana|potato|onion|carrot|tomato|lettuce|salad|pepper|fruit|veg|grape|orange|lemon|lime|mushroom|broccoli|cucumber|garlic|berr|avocado|pear|melon|spinach|sweetcorn|leek|parsnip/],
];
const guessCat = t => { for (const [c, re] of SHOP_CATS) if (re.test(t.toLowerCase())) return c; return 'other'; };

// ---------- answers ----------
async function today(env) {
  const t = ukDate();
  const [events, meals, requests, shopping, notices, chores] = await Promise.all(
    ['events', 'meals', 'requests', 'shopping', 'notices', 'chores'].map(c => list(env, c)));
  const out = [];
  const ev = eventsOn(events, t);
  out.push(ev.length ? `Today there ${plural(ev.length, 'is one thing', 'are # things')} on: ${join(ev.map(evLine))}.` : "There's nothing in the calendar today.");
  const meal = meals.find(m => m.id === t);
  out.push(meal?.dinner ? `Tea tonight is ${meal.dinner}${meal.cook && meal.cook !== 'anyone' ? ', and ' + name(meal.cook) + ' is cooking' : ''}.` : "Tea tonight isn't planned yet.");
  const ch = chores.filter(c => choreDue(c, t) && !c.doneLog?.[t]);
  if (ch.length) out.push(`Chores still to do: ${join(ch.map(c => { const w = choreWho(c, t); return c.text + (w === 'anyone' ? '' : ' for ' + name(w)); }))}.`);
  const jobs = requests.filter(r => r.status !== 'done');
  if (jobs.length) out.push(`There ${plural(jobs.length, 'is one job', 'are # jobs')} on the jobs list.`);
  const pins = activeNotices(notices, t).filter(n => n.pinned).slice(0, 2);
  if (pins.length) out.push(`Pinned on the board: ${join(pins.map(n => n.title ? `${n.title}, ${n.text}` : n.text))}.`);
  const left = shopping.filter(s => !s.done).length;
  if (left) out.push(`And there ${plural(left, 'is one thing', 'are # things')} on the shopping list.`);
  return out.join(' ');
}
async function tomorrow(env) {
  const d = ukDate(1);
  const [events, meals] = await Promise.all([list(env, 'events'), list(env, 'meals')]);
  const ev = eventsOn(events, d), meal = meals.find(m => m.id === d);
  return (ev.length ? `Tomorrow there ${plural(ev.length, 'is one thing', 'are # things')} on: ${join(ev.map(evLine))}.` : "Nothing's in the calendar for tomorrow.")
    + (meal?.dinner ? ` Tea tomorrow is ${meal.dinner}.` : '');
}
async function week(env) {
  const events = await list(env, 'events'), t = ukDate(), out = [];
  for (let i = 1; i <= 7; i++) {
    const d = addDays(t, i), ev = eventsOn(events, d);
    if (ev.length) out.push(`${i === 1 ? 'Tomorrow' : 'On ' + DAYS[parse(d).getUTCDay()]}, ${join(ev.map(evLine))}.`);
  }
  return out.length ? 'Coming up this week. ' + out.join(' ') : "Nothing's in the calendar for the next week.";
}
async function tea(env) {
  const meal = (await list(env, 'meals')).find(m => m.id === ukDate());
  return meal?.dinner ? `Tea tonight is ${meal.dinner}${meal.cook && meal.cook !== 'anyone' ? ', and ' + name(meal.cook) + ' is cooking' : ''}.` : "Tea tonight isn't planned yet. You can add it in the app.";
}
async function shoppingList(env) {
  const items = (await list(env, 'shopping')).filter(s => !s.done).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  if (!items.length) return 'The shopping list is empty.';
  return `There ${plural(items.length, 'is one thing', 'are # things')} on the shopping list: ${join(items.slice(0, 25).map(i => i.text))}${items.length > 25 ? ', and more' : ''}.`;
}
async function jobs(env) {
  const js = (await list(env, 'requests')).filter(r => r.status !== 'done');
  if (!js.length) return 'There are no jobs waiting. Nice.';
  return `There ${plural(js.length, 'is one job', 'are # jobs')}: ` + join(js.slice(0, 8).map(r =>
    `${r.text}${r.status === 'doing' && r.claimedBy ? ', which ' + name(r.claimedBy) + ' is doing' : r.to && r.to !== 'anyone' ? ', for ' + name(r.to) : ''}`)) + '.';
}
async function noticesSpeech(env) {
  const ns = activeNotices(await list(env, 'notices'), ukDate()).sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (b.createdAt || 0) - (a.createdAt || 0));
  if (!ns.length) return 'The notice board is empty.';
  return `There ${plural(ns.length, 'is one notice', 'are # notices')}. ` + ns.slice(0, 5).map(n => (n.title ? n.title + '. ' : '') + n.text + '.').join(' ');
}
async function addShopping(env, raw) {
  const items = (raw || '').replace(/\b(to|on|onto) (the|my|our) (shopping )?list\b/gi, '').split(/\s*(?:,|\band\b|\balso\b)\s*/i).map(s => s.trim()).filter(Boolean);
  if (!items.length) return null;
  for (const text of items) await add(env, 'shopping', { text, cat: guessCat(text), done: false, by: 'alexa', createdAt: Date.now() });
  return `Added ${join(items)} to the shopping list.`;
}

// ---------- Alexa plumbing ----------
const speak = (text, end = true, reprompt) => ({
  version: '1.0',
  response: {
    outputSpeech: { type: 'PlainText', text },
    ...(reprompt ? { reprompt: { outputSpeech: { type: 'PlainText', text: reprompt } } } : {}),
    shouldEndSession: end,
  },
});
const HELP = "You can ask what's on today, what's on tomorrow, what's for tea, what's on the shopping list, what jobs need doing, or read the notices. Or say add milk to the shopping list.";

async function handle(body, env) {
  const req = body.request;
  const inChat = body.session && body.session.new === false; // they opened the skill first
  const reply = text => inChat ? speak(text + ' Anything else?', false, 'Anything else? Or say stop.') : speak(text);

  if (req.type === 'LaunchRequest') return speak("Doughty H.Q. here. What would you like? " + HELP, false, "Try saying, what's on today.");
  if (req.type === 'SessionEndedRequest') return { version: '1.0', response: {} };
  if (req.type !== 'IntentRequest') return speak('Okay.');

  switch (req.intent.name) {
    case 'TodayIntent': return reply(await today(env));
    case 'TomorrowIntent': return reply(await tomorrow(env));
    case 'WeekIntent': return reply(await week(env));
    case 'TeaIntent': return reply(await tea(env));
    case 'ShoppingListIntent': return reply(await shoppingList(env));
    case 'JobsIntent': return reply(await jobs(env));
    case 'NoticesIntent': return reply(await noticesSpeech(env));
    case 'AddShoppingIntent': {
      const said = await addShopping(env, req.intent.slots?.item?.value);
      return said ? reply(said) : speak('What should I add?', false, 'Say something like, add milk.');
    }
    case 'AMAZON.HelpIntent': return speak(HELP + ' What would you like?', false, "Try saying, what's on today.");
    case 'AMAZON.StopIntent': case 'AMAZON.CancelIntent': case 'AMAZON.NoIntent': return speak('Bye!');
    case 'AMAZON.FallbackIntent': return speak("Sorry, I didn't catch that. " + HELP, false, "Try saying, what's on today.");
    default: return speak("Sorry, I can't do that yet.");
  }
}

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') return new Response('Doughty HQ Alexa skill is running.');
    let body;
    try { body = await request.json(); } catch { return new Response('Bad request', { status: 400 }); }
    // only answer our own skill, and only fresh requests
    const appId = body?.context?.System?.application?.applicationId || body?.session?.application?.applicationId;
    if (!env.SKILL_ID || appId !== env.SKILL_ID) return new Response('Forbidden', { status: 403 });
    const ts = Date.parse(body?.request?.timestamp || '');
    if (!ts || Math.abs(Date.now() - ts) > 150000) return new Response('Stale request', { status: 400 });
    let out;
    try { out = await handle(body, env); }
    catch (e) { console.log(e && (e.stack || e.message || e)); out = speak("Sorry, I couldn't reach Doughty H.Q. just now. Try again in a minute."); }
    return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json;charset=UTF-8' } });
  },
};
