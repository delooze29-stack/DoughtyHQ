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
const cooksSay = m => { const c = (m.cooks && m.cooks.length ? m.cooks : (m.cook && m.cook !== 'anyone' ? [m.cook] : [])).map(name);
  return !c.length ? '' : ', and ' + (c.length > 1 ? c.slice(0, -1).join(', ') + ' and ' + c.slice(-1) + ' are' : c[0] + ' is') + ' cooking'; };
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
  out.push(meal?.dinner ? `Tea tonight is ${meal.dinner}${cooksSay(meal)}.` : "Tea tonight isn't planned yet.");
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
// any day, or any week, Alexa understood ("Tuesday", "the 9th", "next week", "this weekend")
const isoWeekMonday = (y, w) => { const jan4 = new Date(Date.UTC(y, 0, 4)); const mon = new Date(jan4); mon.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7) + (w - 1) * 7); return ymd(mon); };
async function daySpeech(env, value) {
  const v = String(value || '');
  const wk = v.match(/^(\d{4})-W(\d{2})(-WE)?$/);
  const events = await list(env, 'events');
  if (wk) {
    const mon = isoWeekMonday(+wk[1], +wk[2]), days = wk[3] ? [5, 6] : [0, 1, 2, 3, 4, 5, 6], out = [];
    for (const i of days) { const d = addDays(mon, i), ev = eventsOn(events, d); if (ev.length) out.push(`${DAYS[parse(d).getUTCDay()]} the ${parse(d).getUTCDate()}${['th','st','nd','rd'][(parse(d).getUTCDate() % 10 > 3 || [11,12,13].includes(parse(d).getUTCDate())) ? 0 : parse(d).getUTCDate() % 10]}, ${join(ev.map(evLine))}.`); }
    return out.length ? (wk[3] ? 'That weekend: ' : 'That week: ') + out.join(' ') : `Nothing's in the calendar ${wk[3] ? 'that weekend' : 'that week'}.`;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return week(env);
  const ev = eventsOn(events, v), label = v === ukDate() ? 'Today' : v === ukDate(1) ? 'Tomorrow' : `On ${DAYS[parse(v).getUTCDay()]} the ${parse(v).getUTCDate()}${['th','st','nd','rd'][(parse(v).getUTCDate() % 10 > 3 || [11,12,13].includes(parse(v).getUTCDate())) ? 0 : parse(v).getUTCDate() % 10]}`;
  const meal = (await list(env, 'meals')).find(m => m.id === v);
  return (ev.length ? `${label} there ${plural(ev.length, 'is one thing', 'are # things')} on: ${join(ev.map(evLine))}.` : `${label} there's nothing in the calendar.`) + (meal?.dinner ? ` Tea is ${meal.dinner}.` : '');
}

async function tea(env) {
  const meal = (await list(env, 'meals')).find(m => m.id === ukDate());
  return meal?.dinner ? `Tea tonight is ${meal.dinner}${cooksSay(meal)}.` : "Tea tonight isn't planned yet. You can add it in the app.";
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

// ---------- Jessica's school ----------
const KID = 'jessica';
const weekLetter = (tt, ds) => {
  if (!tt || (tt.weeks || 1) < 2 || !tt.weekAStart) return 'A';
  const n = Math.round((parse(mondayOf(ds)) - parse(tt.weekAStart)) / (7 * 864e5));
  return ((n % 2) + 2) % 2 ? 'B' : 'A';
};
const nextSchoolDay = () => { let d = ukDate(); const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: 'numeric', hour12: false }).format(new Date()));
  if (h >= 16) d = addDays(d, 1); while ([0, 6].includes(parse(d).getUTCDay())) d = addDays(d, 1); return d; };
const dayWord = ds => ds === ukDate() ? 'Today' : ds === ukDate(1) ? 'Tomorrow' : 'On ' + DAYS[parse(ds).getUTCDay()];
async function lessons(env, day) {
  const tt = (await list(env, 'timetable')).find(t => t.id === KID);
  if (!tt) return "Jessica's timetable isn't set up yet. You can add it in the School tab of the app.";
  const d = /^\d{4}-\d{2}-\d{2}$/.test(day || '') ? day : nextSchoolDay(), wd = parse(d).getUTCDay();
  if (wd === 0 || wd === 6) return `${dayWord(d)} is the weekend, so no school.`;
  const key = weekLetter(tt, d) + wd, ls = (tt.days || {})[key] || [], note = (tt.notes || {})[key];
  if (!ls.length) return `${dayWord(d)} Jessica has no lessons on her timetable.`;
  return `${dayWord(d)} Jessica has ${join(ls.map(l => l.subject))}.` + (note ? ` Don't forget: ${note}.` : '');
}
async function homeworkList(env) {
  const hw = (await list(env, 'homework')).filter(h => h.who === KID && !h.done).sort((a, b) => (a.due || '9').localeCompare(b.due || '9'));
  if (!hw.length) return "Jessica hasn't got any homework on her list.";
  return `Jessica has ${plural(hw.length, 'one thing', '# things')} to do: ` + join(hw.slice(0, 6).map(h => h.text + (h.due ? (h.due < ukDate() ? ', which is overdue' : h.due === ukDate() ? ', due today' : h.due === ukDate(1) ? ', due tomorrow' : ', due ' + DAYS[parse(h.due).getUTCDay()]) : ''))) + '.';
}
async function addHomework(env, raw) {
  let text = String(raw || '')
    .replace(/\b(to|on|onto|in)\s+(jessica'?s?|jess'?s?|the|her)\s+(school\s+)?(timetable|homework( list)?|school( list)?|to.?do list|list)\b/gi, '')
    .replace(/\b(for|to)\s+(jessica|jess)\b/gi, '').replace(/^\s*(jessica|jess)\s+(has|has got|needs)\s+/i, '').trim();
  let due = '';
  const t = text.toLowerCase();
  const m = t.match(/\b(?:for|by|due|on)\s+(today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/);
  if (m) {
    if (m[1] === 'today') due = ukDate(); else if (m[1] === 'tomorrow') due = ukDate(1);
    else { const want = DAYS.map(d => d.toLowerCase()).indexOf(m[1]); for (let i = 1; i <= 7; i++) if (parse(ukDate(i)).getUTCDay() === want) { due = ukDate(i); break; } }
    text = text.replace(m[0], '').replace(/\s+/g, ' ').trim();
  }
  if (!text) return null;
  text = text[0].toUpperCase() + text.slice(1);
  await add(env, 'homework', { text, subject: '', due, who: KID, done: false, by: 'alexa', createdAt: Date.now() });
  return `Added ${text} to Jessica's school list${due ? ', due ' + dayWord(due).replace(/^On /, '').replace(/^To/, 'to') : ''}.`;
}
const isSchoolThing = raw => /\b(jessica|jess|timetable|homework|school)\b/i.test(String(raw || ''));

// ---------- Alexa plumbing ----------
const speak = (text, end = true, reprompt) => ({
  version: '1.0',
  response: {
    outputSpeech: { type: 'PlainText', text },
    ...(reprompt ? { reprompt: { outputSpeech: { type: 'PlainText', text: reprompt } } } : {}),
    shouldEndSession: end,
  },
});
const HELP = "You can ask what's on today, what lessons Jessica has, what homework she's got, what's on tomorrow, what's for tea, what's on the shopping list, what jobs need doing, or read the notices. Or say add milk to the shopping list.";

async function handle(body, env) {
  const req = body.request;
  const inChat = body.session && body.session.new === false; // they opened the skill first
  const reply = text => inChat ? speak(text + ' Anything else?', false, 'Anything else? Or say stop.') : speak(text);

  if (req.type === 'LaunchRequest') return speak("Family H.Q. What would you like?", false, "You can say what's on today, or say help to hear everything I can do.");
  if (req.type === 'SessionEndedRequest') return { version: '1.0', response: {} };
  if (req.type !== 'IntentRequest') return speak('Okay.');

  switch (req.intent.name) {
    case 'TodayIntent': return reply(await today(env));
    case 'TomorrowIntent': return reply(await tomorrow(env));
    case 'WeekIntent': return reply(await week(env));
    case 'DayIntent': return reply(await daySpeech(env, req.intent.slots?.day?.value));
    case 'TeaIntent': return reply(await tea(env));
    case 'ShoppingListIntent': return reply(await shoppingList(env));
    case 'JobsIntent': return reply(await jobs(env));
    case 'NoticesIntent': return reply(await noticesSpeech(env));
    case 'LessonsIntent': return reply(await lessons(env, req.intent.slots?.day?.value));
    case 'HomeworkIntent': return reply(await homeworkList(env));
    case 'AddHomeworkIntent': {
      const said = await addHomework(env, req.intent.slots?.item?.value);
      return said ? reply(said) : speak('What should I add to Jessica\'s list?', false, 'Say something like, add maths worksheet to Jessica\'s homework.');
    }
    case 'AddShoppingIntent': {
      const raw = req.intent.slots?.item?.value;
      if (isSchoolThing(raw)) { const s2 = await addHomework(env, raw); if (s2) return reply(s2); }
      const said = await addShopping(env, raw);
      return said ? reply(said) : speak('What should I add?', false, 'Say something like, add milk.');
    }
    case 'AMAZON.HelpIntent': return speak(HELP + ' What would you like?', false, "Try saying, what's on today.");
    case 'AMAZON.StopIntent': case 'AMAZON.CancelIntent': case 'AMAZON.NoIntent': return speak('Bye!');
    case 'AMAZON.FallbackIntent': return speak("Sorry, I didn't catch that. Say help to hear what I can do.", false, "Try saying, what's on today.");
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
