// =====================================================================
//  Doughty HQ: Alexa skill backend (Cloudflare Worker)
// ---------------------------------------------------------------------
//  Settings → Variables and Secrets on the Worker:
//    FIREBASE_API_KEY  (Text)    the apiKey from the app's Firebase config
//    ALEXA_PASSWORD    (Secret)  password you gave alexa@doughty-hq.app in Firebase
//    SKILL_ID          (Text)    your skill's ID, starts amzn1.ask.skill.
//    VAPID_PRIVATE     (Secret)  key for sending phone alerts
//  Settings → Triggers → Cron: 0 8 * * *   (morning cook reminder)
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
  if (Array.isArray(x)) return { arrayValue: { values: x.map(toValue) } };
  if (x && typeof x === 'object') { const f = {}; for (const k in x) f[k] = toValue(x[k]); return { mapValue: { fields: f } }; }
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

// update some fields of a document (creates it if it isn't there)
async function patch(env, col, id, data) {
  const t = await getToken(env);
  const fields = {}; for (const k in data) fields[k] = toValue(data[k]);
  const mask = Object.keys(data).map(k => 'updateMask.fieldPaths=' + encodeURIComponent(k)).join('&');
  const r = await fetch(`${BASE}/${col}/${encodeURIComponent(id)}?${mask}`, {
    method: 'PATCH', headers: { authorization: 'Bearer ' + t, 'content-type': 'application/json' }, body: JSON.stringify({ fields }),
  });
  if (!r.ok) throw new Error('patch ' + col + ' failed: ' + r.status + ' ' + await r.text());
}

async function getDoc(env, col, id) {
  const t = await getToken(env);
  const r = await fetch(`${BASE}/${col}/${encodeURIComponent(id)}`, { headers: { authorization: 'Bearer ' + t } });
  if (r.status === 404) return null;
  const j = await r.json(); if (!r.ok) throw new Error('get ' + col + ': ' + (j.error?.message || r.status));
  return { id, ...fromFields(j.fields || {}) };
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
const evLine = e => `${e.allDay || !e.start || !time12(e.start) ? '' : 'at ' + time12(e.start) + ', '}${e.title} ${whoFor(e.who)}`;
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
// Anything someone added to Alexa's OWN shopping list ("Alexa, add duck to the shopping list") gets moved into
// Doughty HQ the next time anyone uses Base Camp, then taken off Alexa's list so it never builds up.
// Needs Lists Read + Lists Write switched on for the skill (developer console) and allowed in the Alexa app.
async function pullAlexaList(body, env) {
  const sys = body.context?.System || {}, tok = sys.apiAccessToken, ep = sys.apiEndpoint || 'https://api.eu.amazonalexa.com';
  if (!tok) return [];
  const H = { authorization: 'Bearer ' + tok };
  const lr = await fetch(`${ep}/v2/householdlists/`, { headers: H });
  if (!lr.ok) return [];                                   // permission not given yet: carry on quietly
  const lists = (await lr.json()).lists || [];
  const shop = lists.find(l => /shopping/i.test(l.name || '') || /SHOPPING_ITEM/.test(atobSafe(l.listId)));
  if (!shop) return [];
  const ir = await fetch(`${ep}/v2/householdlists/${encodeURIComponent(shop.listId)}/active`, { headers: H });
  if (!ir.ok) return [];
  const items = ((await ir.json()).items || []).filter(i => (i.value || '').trim()).slice(0, 25);
  if (!items.length) return [];
  const have = new Set((await list(env, 'shopping')).filter(x => !x.done).map(x => String(x.text || '').trim().toLowerCase()));
  const moved = [];
  for (const it of items) {
    const text = it.value.trim().replace(/^./, c => c.toUpperCase()), key = text.toLowerCase();
    if (!have.has(key)) { await add(env, 'shopping', { text, cat: guessCat(text), done: false, by: 'alexa', via: 'alexa-list', createdAt: Date.now() }); have.add(key); moved.push(text); }
    await fetch(`${ep}/v2/householdlists/${encodeURIComponent(shop.listId)}/items/${encodeURIComponent(it.id)}`, { method: 'DELETE', headers: H }).catch(() => 0);
  }
  return moved;
}
function atobSafe(s) { try { return atob(String(s || '')); } catch { return ''; } }

async function addShopping(env, raw) {
  const items = (raw || '').replace(/\b(to|on|onto) (the|my|our) (shopping )?list\b/gi, '').split(/\s*(?:,|\band\b|\balso\b)\s*/i).map(s => s.trim()).filter(Boolean);
  if (!items.length) return null;
  for (const text of items) await add(env, 'shopping', { text, cat: guessCat(text), done: false, by: env.BY || 'alexa', via: 'alexa', createdAt: Date.now() });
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
  await add(env, 'homework', { text, subject: '', due, who: KID, done: false, by: env.BY || 'alexa', via: 'alexa', createdAt: Date.now() });
  return `Added ${text} to Jessica's school list${due ? ', due ' + dayWord(due).replace(/^On /, '').replace(/^To/, 'to') : ''}.`;
}
const isSchoolThing = raw => /\b(jessica|jess|timetable|homework|school)\b/i.test(String(raw || ''));


// =====================================================================
//  More voice commands: summary, calendar, notes, announcements, tea,
//  work hours, chores, cars, bins and the countdown
// =====================================================================
const PEOPLE_WORDS = [[/\b(dad|daddy|mathew|matthew|matt)\b/i, 'mathew'], [/\b(mum|mummy|mom|natalie|nat)\b/i, 'natalie'], [/\b(jessica|jess|jessie)\b/i, 'jessica'], [/\b(daniel|dan|danny)\b/i, 'daniel']];
const personIn = t => (PEOPLE_WORDS.find(([re]) => re.test(t)) || [])[1] || '';
const peopleIn = t => PEOPLE_WORDS.filter(([re]) => re.test(t)).map(x => x[1]);
const slotPerson = slot => {
  const r = slot?.resolutions?.resolutionsPerAuthority?.find(a => a.status?.code === 'ER_SUCCESS_MATCH');
  return r?.values?.[0]?.value?.id || personIn(slot?.value || '');
};
const ord = n => n + (['th', 'st', 'nd', 'rd'][(n % 10 > 3 || [11, 12, 13].includes(n % 100)) ? 0 : n % 10]);
const dayName = ds => ds === ukDate() ? 'today' : ds === ukDate(1) ? 'tomorrow' : `${DAYS[parse(ds).getUTCDay()]} the ${ord(parse(ds).getUTCDate())}`;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const NUMWORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
// pull a day and a time out of what was said ("dentist for jessica on friday at 3 30 pm")
function parseWhen(raw) {
  let t = ' ' + String(raw || '').toLowerCase().replace(/[.,]/g, ' ').replace(/\s+/g, ' ') + ' ', date = '', start = '';
  const cut = m => { t = t.replace(m, ' '); };
  let m;
  if ((m = t.match(/\b(?:on |this )?(today|tonight|this evening|this morning|this afternoon)\b/))) { date = ukDate(); cut(m[0]); }
  else if ((m = t.match(/\b(?:on )?(tomorrow)( morning| night| evening| afternoon)?\b/))) { date = ukDate(1); cut(m[0]); }
  else if ((m = t.match(/\b(?:on |next |this )?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/))) {
    const want = DAYS.map(d => d.toLowerCase()).indexOf(m[1]); const next = /next/.test(m[0]);
    for (let i = 1; i <= 7; i++) if (parse(ukDate(i)).getUTCDay() === want) { date = ukDate(i + (next && i < 7 && false ? 7 : 0)); break; }
    cut(m[0]);
  }
  if ((m = t.match(/\b(?:on )?(?:the )?(\d{1,2})(?:st|nd|rd|th)?(?: of)? (january|february|march|april|may|june|july|august|september|october|november|december)\b/)) ||
      (m = t.match(/\b(?:on )?(january|february|march|april|may|june|july|august|september|october|november|december) (?:the )?(\d{1,2})(?:st|nd|rd|th)?\b/))) {
    const d = Number(/\d/.test(m[1]) ? m[1] : m[2]), mon = MONTHS.indexOf(/\d/.test(m[1]) ? m[2] : m[1]);
    const now = parse(ukDate()); let y = now.getUTCFullYear(); if (Date.UTC(y, mon, d) < Date.UTC(y, now.getUTCMonth(), now.getUTCDate())) y++;
    date = ymd(new Date(Date.UTC(y, mon, d))); cut(m[0]);
  } else if (!date && (m = t.match(/\b(?:on )?the (\d{1,2})(?:st|nd|rd|th)\b/))) {
    const d = Number(m[1]), now = parse(ukDate()); let y = now.getUTCFullYear(), mon = now.getUTCMonth();
    if (d < now.getUTCDate()) { mon++; if (mon > 11) { mon = 0; y++; } }
    date = ymd(new Date(Date.UTC(y, mon, d))); cut(m[0]);
  }
  // times: "at 3 pm", "at 3:30 p m", "at 3 30 pm", "at half past three", "at quarter to four", "at noon"
  const num = w => /\d/.test(w) ? Number(w) : NUMWORDS[w];
  if ((m = t.match(/\bat (noon|midday)\b/))) { start = '12:00'; cut(m[0]); }
  else if ((m = t.match(/\bat (half|quarter) (past|to) (\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)( ?[ap] ?m| in the morning| in the afternoon| in the evening| at night)?\b/))) {
    let h = num(m[3]), mm = m[1] === 'half' ? 30 : 15; if (m[2] === 'to') { h = h - 1 || 12; mm = 60 - mm; }
    const pm = /p|afternoon|evening|night/.test(m[4] || '') || (!m[4] && h < 8); if (pm && h < 12) h += 12;
    start = `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`; cut(m[0]);
  } else if ((m = t.match(/\bat (\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:[: ](\d{2}))?( ?[ap] ?m| o'?clock| in the morning| in the afternoon| in the evening| at night)?\b/))) {
    let h = num(m[1]); const mm = m[2] ? Number(m[2]) : 0, suf = m[3] || '';
    const pm = /p|afternoon|evening|night/.test(suf) || (!/a ?m|morning/.test(suf) && h >= 1 && h < 8);
    if (pm && h < 12) h += 12; if (/a ?m/.test(suf) && h === 12) h = 0;
    start = `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`; cut(m[0]);
  }
  return { date, start, rest: t.replace(/\s+/g, ' ').trim() };
}
const tidy = t => { t = t.replace(/^(a|an|the)\s+/i, '').trim(); return t ? t[0].toUpperCase() + t.slice(1) : ''; };

// ---- calendar ----
async function addEvent(env, raw, presetDate) {
  let txt = String(raw || '').replace(/\b(to|in|on|into) (the|our|my) (calendar|diary|planner)\b/gi, ' ');
  const w = parseWhen(txt), date = presetDate || w.date;
  let rest = w.rest;
  const who = peopleIn(rest);
  rest = rest.replace(/\bfor (?:(?:dad|daddy|mathew|matthew|matt|mum|mummy|mom|natalie|nat|jessica|jess|jessie|daniel|dan|danny|everyone|all of us)(?: and )?)+/gi, ' ')
    .replace(/\b(dad|daddy|mathew|matthew|matt|mum|mummy|mom|natalie|nat|jessica|jess|jessie|daniel|dan|danny)'?s\b/gi, ' ').replace(/\s+/g, ' ').trim();
  const title = tidy(rest);
  if (!title) return { ask: 'What should I add to the calendar?' };
  if (!date) return { ask: `What day is ${title}?`, pending: { title, who, start: w.start } };
  await add(env, 'events', { title, type: 'general', date, allDay: !w.start, start: w.start || '', end: '', who, repeat: 'none', notes: '', by: env.BY || 'alexa', via: 'alexa', createdAt: Date.now() });
  return { said: `Added ${title}${who.length ? ' for ' + join(who.map(name)) : ''} to the calendar, ${dayName(date)}${w.start ? ' at ' + time12(w.start) : ''}.` };
}
async function finishPending(env, p, date) {
  await add(env, 'events', { title: p.title, type: 'general', date, allDay: !p.start, start: p.start || '', end: '', who: p.who || [], repeat: 'none', notes: '', by: env.BY || 'alexa', via: 'alexa', createdAt: Date.now() });
  return `Added ${p.title}${p.who?.length ? ' for ' + join(p.who.map(name)) : ''} to the calendar, ${dayName(date)}${p.start ? ' at ' + time12(p.start) : ''}.`;
}

// ---- notes and announcements ----
async function addNote(env, raw) {
  const text = tidy(String(raw || '').replace(/^(saying|that|to say)\s+/i, ''));
  if (!text) return null;
  await add(env, 'notices', { title: '', text, colour: '#fff3b0', pinned: false, expires: '', by: env.BY || 'alexa', via: 'alexa', createdAt: Date.now() });
  return `I've put a note on the board: ${text}.`;
}
async function announce(env, raw) {
  const text = tidy(String(raw || '').replace(/^(that|saying|to)\s+/i, ''));
  if (!text) return null;
  await add(env, 'notices', { title: '📢 Announcement' + (env.BY ? ' from ' + name(env.BY) : ''), text, colour: '#ffd6e0', pinned: true, expires: ukDate(2), by: env.BY || 'alexa', via: 'alexa', createdAt: Date.now() });
  const tok = await getToken(env);
  await deliver(env, tok, FAMILY.map(to => ({ to, kind: 'notices', title: '📢 Announcement', body: text, go: 'board|' }))).catch(() => 0);
  return `Announced to everyone: ${text}.`;
}

// ---- tea ----
async function teaSpeech(env, value) {
  const meals = await list(env, 'meals');
  const say = (ds, word) => { const m = meals.find(x => x.id === ds); return m?.dinner ? `${word} it's ${m.dinner}${cooksSay(m)}.` : `${word} isn't planned yet.`; };
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return say(value, value === ukDate() ? 'Tonight' : value === ukDate(1) ? 'Tomorrow' : 'On ' + dayName(value));
  return say(ukDate(), 'Tonight') + ' ' + say(ukDate(1), 'Tomorrow');
}
async function setTea(env, raw) {
  const w = parseWhen(raw), date = w.date || ukDate();
  let rest = w.rest, cooks = [];
  const P = '(?:dad|daddy|mathew|matthew|matt|mum|mummy|mom|natalie|nat|jessica|jess|jessie|daniel|dan|danny|me)';
  const cm = rest.match(new RegExp(`\\b(?:and |with )?((?:${P}(?: and | & )?)+) (?:is|are) (?:cooking|making it|doing it)\\s*$`)) || rest.match(new RegExp(`\\b(?:and )?cooked by ((?:${P}(?: and )?)+)\\s*$`));
  if (cm) { cooks = peopleIn(cm[1]); rest = rest.replace(cm[0], ' '); }
  rest = rest.replace(/\b(for (tea|dinner|supper)|to the meal plan|on the meal plan|we're having|we are having|tea is|dinner is)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  const dinner = tidy(rest);
  if (!dinner) return null;
  const data = { dinner, by: env.BY || 'alexa', via: 'alexa', updated: Date.now(), announce: false };
  if (cooks.length) { data.cooks = cooks; data.cook = cooks[0]; }
  await patch(env, 'meals', date, data);
  return `Tea ${date === ukDate() ? 'tonight' : dayName(date)} is ${dinner}${cooks.length ? ', with ' + join(cooks.map(name)) + ' cooking' : ''}.`;
}

// ---- work hours ----
const shiftsOn = (shifts, ds) => shifts.filter(x => occursOn(x, ds)).sort((a, b) => (a.start || '99').localeCompare(b.start || '99'));
const shiftSay = x => x.off ? 'off' : `${x.start ? 'from ' + time12(x.start) : ''}${x.end ? ' till ' + time12(x.end) : ''}`.trim();
async function workSpeech(env, person, value) {
  const shifts = await list(env, 'shifts'), v = String(value || '');
  const wk = v.match(/^(\d{4})-W(\d{2})/);
  if (wk || (!v && person && false)) {
    const mon = isoWeekMonday(+wk[1], +wk[2]), out = [];
    for (let i = 0; i < 7; i++) { const d = addDays(mon, i); const sh = shiftsOn(shifts, d).filter(x => !person || x.who === person); for (const x of sh) out.push(`${DAYS[parse(d).getUTCDay()]}${person ? '' : ', ' + name(x.who)} ${shiftSay(x)}`); }
    return out.length ? `${person ? name(person) + ' is working' : 'Work that week'}: ${join(out)}.` : `${person ? name(person) + " isn't" : "Nobody's"} down as working that week.`;
  }
  const ds = /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : ukDate();
  const sh = shiftsOn(shifts, ds).filter(x => !x.off);
  if (person) {
    const mine = sh.filter(x => x.who === person);
    return mine.length ? `Yes, ${name(person)} is working ${dayName(ds)}, ${join(mine.map(shiftSay))}.` : `No, ${name(person)} isn't working ${dayName(ds)}.`;
  }
  return sh.length ? `Working ${dayName(ds)}: ${join(sh.map(x => name(x.who) + ' ' + shiftSay(x)))}.` : `Nobody's down as working ${dayName(ds)}.`;
}
async function workWeek(env, person) {
  const shifts = await list(env, 'shifts'), t = ukDate(), mon = mondayOf(t), out = [];
  for (let i = 0; i < 7; i++) { const d = addDays(mon, i); if (d < t) continue; for (const x of shiftsOn(shifts, d).filter(x => !x.off && (!person || x.who === person))) out.push(`${d === t ? 'today' : DAYS[parse(d).getUTCDay()]}${person ? '' : ' ' + name(x.who)} ${shiftSay(x)}`); }
  return out.length ? `${person ? name(person) + ' is working' : 'Work this week'}: ${join(out)}.` : `${person ? name(person) + " isn't" : "Nobody's"} down as working for the rest of this week.`;
}

// ---- chores ----
async function choresSpeech(env, person) {
  const t = ukDate(), ch = (await list(env, 'chores')).filter(c => choreDue(c, t));
  const todo = ch.filter(c => !c.doneLog?.[t] && (!person || choreWho(c, t) === person || choreWho(c, t) === 'anyone'));
  if (!ch.length) return 'There are no chores today.';
  if (!todo.length) return person ? `${name(person)} has done all their chores today. Nice.` : 'All the chores are done today. Nice.';
  return `${person ? name(person) + "'s chores today" : 'Chores still to do today'}: ${join(todo.map(c => { const w = choreWho(c, t); return c.text + (person || w === 'anyone' ? '' : ' for ' + name(w)); }))}.`;
}

// ---- cars ----
const CAR_DATES = [['mot', 'M.O.T.'], ['insurance', 'insurance'], ['tax', 'road tax'], ['service', 'service']];
async function carsSpeech(env, within = 0) {
  const cars = await list(env, 'cars'), t = ukDate(), out = [];
  for (const c of cars) for (const [k, label] of CAR_DATES) if (c[k]) {
    const days = Math.round((parse(c[k]) - parse(t)) / 864e5);
    if (within && (days > within || days < -30)) continue;
    out.push({ days, s: `the ${c.name || 'car'} ${label} ${days < 0 ? 'was due ' + dayName(c[k]) + ', that\'s overdue' : days === 0 ? 'is due today' : days === 1 ? 'is due tomorrow' : days <= 60 ? 'is due in ' + days + ' days' : 'is due on ' + dayName(c[k])}` });
  }
  if (!out.length) return within ? '' : "There aren't any car dates in the app yet.";
  out.sort((a, b) => a.days - b.days);
  const t2 = join(out.slice(0, 6).map(x => x.s)) + '.';
  return within ? 'Car reminder: ' + t2 : t2[0].toUpperCase() + t2.slice(1);
}

// ---- bins ----
function remTurnB(r, ds) { ds = r.extra?.[ds] || ds; const c = r.cycle || []; if (c.length < 2 || !r.cycleFrom) return ''; const days = Math.round((parse(ds) - parse(r.cycleFrom)) / 864e5), steps = r.repeat === 'daily' ? days : Math.floor(days / 7); return c[(((Number(r.cycleIdx) || 0) + steps) % c.length + c.length) % c.length]; }
const remOnB = (r, ds) => !r.paused && (r.extra?.[ds] ? true : r.skip?.[ds] ? false : r.repeat === 'daily' ? true : r.repeat === 'weekly' ? (r.days || []).map(Number).includes(parse(ds).getUTCDay()) && (!r.date || ds >= r.date) : r.date === ds);
async function binsSpeech(env) {
  const rs = (await list(env, 'reminders')).filter(r => /bin/i.test(r.text || '') || (r.cycle || []).some(c => /bin/i.test(c)));
  if (!rs.length) return "I don't know the bin days yet. Add a bins reminder in the app.";
  const t = ukDate(), r = rs[0];
  for (let i = 0; i <= 14; i++) { const d = addDays(t, i); if (remOnB(r, d)) { const turn = remTurnB(r, d); return `${turn ? 'It\'s the ' + turn.toLowerCase() : 'The bins go out'} ${d === t ? 'tonight' : dayName(d)}${r.time ? ' at ' + time12(r.time) : ''}${turn && remTurnB(r, addDays(d, 7)) ? ', then the ' + remTurnB(r, addDays(d, 7)).toLowerCase() + ' the week after' : ''}.${r.doneLog?.[d] ? ' And it\'s already been done.' : ''}`; } }
  return "I couldn't find the next bin day.";
}

// ---- countdown ----
async function countdownSpeech(env) {
  const t = ukDate(), now = parse(t), out = [];
  let x = Date.UTC(now.getUTCFullYear(), 11, 25); if (x < now) x = Date.UTC(now.getUTCFullYear() + 1, 11, 25);
  const sleeps = Math.round((x - now) / 864e5);
  out.push(sleeps === 0 ? "It's Christmas Day! Merry Christmas!" : `${plural(sleeps, 'One more sleep', '# sleeps')} till Christmas.`);
  const ev = (await list(env, 'events')).filter(e => (e.countdown === true || (e.countdown !== false && ['holiday', 'party'].includes(e.type))) && e.date > t && Math.round((parse(e.date) - now) / 864e5) <= 120)
    .sort((a, b) => a.date.localeCompare(b.date)).slice(0, 3);
  for (const e of ev) { const d = Math.round((parse(e.date) - now) / 864e5); out.push(`${e.title} is in ${plural(d, 'one day', '# days')}.`); }
  return out.join(' ');
}

// ---- the daily summary ----
async function summary(env, value) {
  const ds = /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) ? value : ukDate();
  const [events, meals, shifts, chores, reminders, polls, cars] = await Promise.all(['events', 'meals', 'shifts', 'chores', 'reminders', 'polls', 'cars'].map(c => list(env, c).catch(() => [])));
  const isToday = ds === ukDate(), word = isToday ? 'today' : dayName(ds), out = [];
  out.push(`Here's ${isToday ? 'your summary for today' : 'the summary for ' + word}, ${DAYS[parse(ds).getUTCDay()]} the ${ord(parse(ds).getUTCDate())}.`);
  const ev = eventsOn(events, ds);
  out.push(ev.length ? `In the calendar: ${join(ev.map(evLine))}.` : 'Nothing in the calendar.');
  const sh = shiftsOn(shifts, ds).filter(x => !x.off);
  if (sh.length) out.push(`Working: ${join(sh.map(x => name(x.who) + ' ' + shiftSay(x)))}.`);
  const m = meals.find(x => x.id === ds);
  out.push(m?.dinner ? `Tea is ${m.dinner}${cooksSay(m)}.` : "Tea isn't planned yet.");
  const rem = reminders.filter(r => !r.private && remOnB(r, ds)).sort((a, b) => (a.time || '').localeCompare(b.time || ''));
  if (rem.length) out.push(`Reminders: ${join(rem.map(r => r.text + (remTurnB(r, ds) ? ', the ' + remTurnB(r, ds).toLowerCase() : '') + (r.time ? ' at ' + time12(r.time) : '') + (r.doneLog?.[ds] ? ', already done' : '')))}.`);
  const ch = chores.filter(c => choreDue(c, ds) && !c.doneLog?.[ds]);
  if (ch.length) out.push(`Chores: ${join(ch.slice(0, 5).map(c => { const w = choreWho(c, ds); return c.text + (w === 'anyone' ? '' : ' for ' + name(w)); }))}.`);
  const bdays = events.filter(e => e.bdayOf || e.type === 'birthday').map(e => { for (let i = 0; i <= 7; i++) { const d = addDays(ds, i); if (occursOn(e, d)) return { e, i }; } return null; }).filter(Boolean);
  for (const { e, i } of bdays.slice(0, 2)) out.push(`${i === 0 ? 'It\'s ' : ''}${e.title}${i === 0 ? ' today! 🎂' : i === 1 ? ' is tomorrow.' : ' is in ' + i + ' days.'}`.replace(' 🎂', ''));
  const openV = polls.filter(p => !p.closed);
  if (openV.length) out.push(`${plural(openV.length, 'One vote is', '# votes are')} still open: ${join(openV.slice(0, 2).map(p => p.question))}.`);
  if (isToday) { const c = await carsSpeech(env, 14); if (c) out.push(c); }
  const now = parse(ds); let x = Date.UTC(now.getUTCFullYear(), 11, 25); const sl = Math.round((x - now) / 864e5);
  if (sl > 0 && sl <= 30) out.push(`And ${plural(sl, 'one more sleep', '# sleeps')} till Christmas!`); else if (sl === 0) out.push('And Merry Christmas!');
  return out.join(' ');
}

// =====================================================================
//  Who's talking (Alexa voice ID) · dishwasher · voting
// =====================================================================
const PARENTS = ['mathew', 'natalie'];
// Alexa sends a personId for a recognised Voice ID (when "Personalize skills" is on). Mum or Dad confirm in the app who each one is.
async function speaker(env, body) {
  const pid = body.context?.System?.person?.personId;
  if (!pid) return { pid: null, who: null };
  const v = await getDoc(env, 'voices', pid).catch(() => null);
  if (v?.s === 'ok' && v.who) { patch(env, 'voices', pid, { lastAt: Date.now() }).catch(() => {}); return { pid, who: v.who }; }
  return { pid, who: null, said: v?.said || null };
}
async function rememberVoice(env, pid, said) {
  const v = await getDoc(env, 'voices', pid).catch(() => null);
  if (v?.s === 'ok') return;
  await patch(env, 'voices', pid, { said, s: 'pending', lastAt: Date.now(), ...(v ? {} : { firstAt: Date.now() }) });
  if (!v || v.said !== said) { const tok = await getToken(env);
    await deliver(env, tok, PARENTS.map(to => ({ to, kind: 'dishchk', title: `🗣️ Alexa heard a new voice saying it's ${name(said)}`, body: 'Tap to confirm who it is', go: 'voices|' }))).catch(() => 0); }
}
const confirmHint = who => PARENTS.includes(who) ? 'To finish, open the Doughty HQ app, tap your picture at the top, then Alexa voices, and tap your name.' : 'Mum or Dad just need to confirm it in the Doughty HQ app, under Alexa voices.';

const DISH_WORD = { load: 'loaded', unload: 'emptied' };
const dishAct = slot => {
  const r = slot?.resolutions?.resolutionsPerAuthority?.find(a => a.status?.code === 'ER_SUCCESS_MATCH');
  const id = r?.values?.[0]?.value?.id; if (id) return id;
  const t = String(slot?.value || ''); return /un|empt|clear|away|out/i.test(t) ? 'unload' : /load|fill|stack|put|start|on/i.test(t) ? 'load' : '';
};
// who: who did it · reporter: whose voice told us (null if not recognised)
async function logDish(env, act, who, reporter) {
  const list0 = (await list(env, 'dishes')).sort((a, b) => (b.at || 0) - (a.at || 0));
  const last = list0.find(d => d.by === who && d.s !== 'no');
  if (last && last.act === act && Date.now() - last.at < 15 * 60e3) return `You already told me ${name(who) === name(reporter) ? 'that' : name(who) + ' ' + DISH_WORD[act] + ' it'} a few minutes ago, so I've left it.`;
  const okByParent = reporter && PARENTS.includes(reporter) && (PARENTS.includes(who) ? reporter === who : true);
  const s = okByParent ? 'ok' : 'pending';
  await add(env, 'dishes', { act, by: who, at: Date.now(), via: 'alexa', s, voice: reporter ? 'known' : 'said', ...(okByParent && reporter !== who ? { checkedBy: reporter, checkedAt: Date.now() } : {}) });
  const nm = name(who);
  if (s === 'pending') {
    const checkers = PARENTS.filter(x => x !== who), tok = await getToken(env);
    await deliver(env, tok, checkers.map(to => ({ to, kind: 'dishchk', title: `🍽️ ${nm} says they ${DISH_WORD[act]} the dishwasher`, body: 'Told Alexa · tap to check it', go: 'chores|' }))).catch(() => 0);
    return `Thanks ${nm}, I've logged that you ${DISH_WORD[act]} the dishwasher. ${PARENTS.includes(who) ? name(checkers[0]) : 'Mum or Dad'} will check it in the app.`;
  }
  return reporter === who ? `Thanks ${nm}. Logged: dishwasher ${DISH_WORD[act]}.` : `Got it. Logged that ${nm} ${DISH_WORD[act]} the dishwasher.`;
}
async function dishStatus(env) {
  const d = (await list(env, 'dishes')).filter(x => x.s !== 'no').sort((a, b) => (b.at || 0) - (a.at || 0))[0];
  if (!d) return "Nobody's logged the dishwasher yet.";
  const when = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: 'numeric', minute: '2-digit', hour12: true }).format(new Date(d.at)).replace(':00', '').replace(' ', '');
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date(d.at)), dw = day === ukDate() ? 'today' : day === ukDate(-1) ? 'yesterday' : 'on ' + DAYS[parse(day).getUTCDay()];
  return d.act === 'load' ? `The dishwasher's been loaded. ${name(d.by)} loaded it ${dw} at ${when}.` : `The dishwasher's empty. ${name(d.by)} emptied it ${dw} at ${when}.`;
}

// voting: one question at a time, for a recognised voice only
const isYesNo = p => (p.options || []).length === 2 && p.options.every(o => /^(yes|no)$/i.test(String(o).trim()));
const NUM_SAY = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
async function nextVote(env, who, prefix = '') {
  const open = (await list(env, 'polls')).filter(p => !p.closed && !((p.votes || {})[who] !== undefined)).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  if (!open.length) return speak(prefix + (prefix ? "That's all your votes done." : "There's nothing for you to vote on right now."));
  const p = open[0], opts = p.options || [];
  const q = `${open.length > 1 ? `You've got ${open.length} votes. First: ` : ''}${name(p.by)} asks, ${p.question}. ` + (isYesNo(p) ? 'Yes or no?' : opts.map((o, i) => `${NUM_SAY[i] || i + 1}, ${o}.`).join(' ') + ' Which one? Say the number, or say skip.');
  return speak(prefix + q, false, isYesNo(p) ? 'Yes or no?' : 'Say the number of your choice, or say skip.', { vote: { id: p.id, who, skip: [] } });
}
async function castVote(env, st, idx) {
  const p = await getDoc(env, 'polls', st.id);
  if (!p || p.closed) return nextVote(env, st.who, 'That vote has closed. ');
  const opts = p.options || []; if (idx < 0 || idx >= opts.length) return speak(`Say a number from one to ${opts.length}, or say skip.`, false, 'Which one?', { vote: st });
  const votes = { ...(p.votes || {}), [st.who]: idx }, all = ['mathew', 'natalie', 'jessica', 'daniel'].every(k => k in votes);
  await patch(env, 'polls', p.id, { votes, allVotedAt: all ? (p.allVotedAt || Date.now()) : 0 });
  return nextVote(env, st.who, `Got it, ${opts[idx]}. ${all ? "Everyone's voted on that one. " : ''}`);
}
const pickOption = (opts, said) => {
  const t = String(said || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim(); if (!t) return -1;
  const n = NUM_SAY.indexOf(t.replace(/^(number|option) /, '')); if (n >= 0) return n;
  let i = opts.findIndex(o => String(o).toLowerCase().replace(/[^a-z0-9 ]/g, '').trim() === t); if (i >= 0) return i;
  i = opts.findIndex(o => { const a = String(o).toLowerCase(); return a.includes(t) || t.includes(a.replace(/[^a-z0-9 ]/g, '').trim()); });
  return i;
};

// ---------- Alexa plumbing ----------
const speak = (text, end = true, reprompt, attrs) => ({
  version: '1.0', ...(attrs ? { sessionAttributes: attrs } : {}),
  response: {
    outputSpeech: { type: 'PlainText', text: String(text).replace(/([?!])\./g, '$1') },
    ...(reprompt ? { reprompt: { outputSpeech: { type: 'PlainText', text: reprompt } } } : {}),
    shouldEndSession: end,
  },
});
const HELP = "You can say I've emptied the dishwasher, is the dishwasher clean, let me vote, or who am I. You can ask for today's summary, what's on tomorrow, what's for tea, who's working, whose chores are left, which bin it is, or how many sleeps till Christmas. You can also say add dentist for Jessica on Friday at 3pm to the calendar, put a note up, make an announcement, we're having lasagne for tea, or add milk to the shopping list.";

async function handle(body, env0) {
  const req = body.request, attrs = body.session?.attributes || {};
  const me = await speaker(env0, body).catch(() => ({ pid: null, who: null }));
  const env = { ...env0, BY: me.who || '' };   // things added by voice are stamped with who said them
  const inChat = body.session && body.session.new === false; // they opened the skill first
  const reply = text => inChat ? speak(text + ' Anything else?', false, 'Anything else? Or say stop.') : speak(text);

  if (req.type === 'LaunchRequest') {
    if (me.who) return speak(`Hi ${name(me.who)}! What would you like?`, false, "You can say what's on today, or say help to hear everything I can do.");
    if (me.pid) return speak("Hi! I don't know your voice yet. Who's this?", false, "Say, it's, and your name.", { askName: true });
    return speak("Base Camp. What would you like?", false, "You can say what's on today, or say help to hear everything I can do.");
  }
  if (req.type === 'SessionEndedRequest') return { version: '1.0', response: {} };
  if (req.type !== 'IntentRequest') return speak('Okay.');

  const slots = req.intent.slots || {};
  switch (req.intent.name) {
    case 'WhoAmIIntent':
      if (me.who) return reply(`You're ${name(me.who)}. Hello!`);
      if (me.pid && me.said) return reply(`You told me you're ${name(me.said)}, but your voice hasn't been confirmed yet. ${confirmHint(me.said)}`);
      if (me.pid) return speak("I don't know your voice yet. Who's this?", false, "Say, it's, and your name.", { askName: true });
      return reply("I can't tell voices apart yet. In the Alexa app, set up Voice ID for each person and turn on Personalize skills, then ask me again.");
    case 'NameIntent': {
      const who = slotPerson(slots.person);
      if (!who) return speak("Sorry, who's this? Mathew, Natalie, Jessica or Daniel?", false, "Say, it's, and your name.", attrs);
      if (attrs.pendingDish) { const said = await logDish(env, attrs.pendingDish, who, null); if (me.pid) await rememberVoice(env, me.pid, who); return speak(said + (me.pid ? ' Next time I should know your voice, once it\'s confirmed.' : '')); }
      if (me.pid && !me.who) { await rememberVoice(env, me.pid, who); return speak(`Nice to meet you, ${name(who)}. ${confirmHint(who)} Then I'll know it's you. What would you like?`, false, 'What would you like?'); }
      return reply(`Hello ${name(who)}!`);
    }
    case 'DishwasherIntent': {
      const act = dishAct(slots.action) || attrs.dishAct, named = slotPerson(slots.person);
      if (!act) return speak('Did you load it, or empty it?', false, 'Say, I loaded it, or, I emptied it.', { dishWho: named });
      const who = named || attrs.dishWho || me.who;
      if (!who) return speak(`Who's this?`, false, "Say, it's, and your name.", { pendingDish: act });
      return reply(await logDish(env, act, who, me.who));
    }
    case 'DishwasherStatusIntent': return reply(await dishStatus(env));
    case 'VoteIntent':
      if (!me.who) return reply(me.pid ? `I need to know your voice before you can vote. ${me.said ? confirmHint(me.said) : "Say, Alexa, ask Base Camp who am I, to set it up."}` : 'To vote by voice, each person needs Voice ID in the Alexa app with Personalize skills turned on. For now, vote in the app.');
      return nextVote(env, me.who);
    case 'VoteNumberIntent': case 'VoteChoiceIntent': {
      const st = attrs.vote; if (!st) return reply("Say, let me vote, first.");
      if (!me.who || me.who !== st.who) return speak("Sorry, that's someone else's vote.");
      const p = await getDoc(env, 'polls', st.id), n = Number(slots.num?.value);
      const idx = req.intent.name === 'VoteNumberIntent' && n ? n - 1 : pickOption(p?.options || [], slots.choice?.value || slots.num?.value);
      return castVote(env, st, idx);
    }
    case 'AMAZON.YesIntent': case 'AMAZON.NoIntent': {
      const st = attrs.vote;
      if (st) { const p = await getDoc(env, 'polls', st.id); if (p && isYesNo(p)) return castVote(env, st, p.options.findIndex(o => o.trim().toLowerCase() === (req.intent.name === 'AMAZON.YesIntent' ? 'yes' : 'no'))); }
      return speak(req.intent.name === 'AMAZON.YesIntent' ? 'What would you like?' : 'Bye!', req.intent.name !== 'AMAZON.YesIntent', 'What would you like?');
    }
    case 'VoteSkipIntent': case 'AMAZON.NextIntent': {
      const st = attrs.vote; if (!st) return speak('Okay.');
      const open = (await list(env, 'polls')).filter(p => !p.closed && !((p.votes || {})[st.who] !== undefined) && p.id !== st.id && !(st.skip || []).includes(p.id));
      if (!open.length) return speak("Okay, skipped. That's all for now.");
      const nx = open[0]; return speak(`Okay, skipped. Next: ${name(nx.by)} asks, ${nx.question}. ` + (isYesNo(nx) ? 'Yes or no?' : nx.options.map((o, i) => `${NUM_SAY[i] || i + 1}, ${o}.`).join(' ') + ' Which one?'), false, 'Which one?', { vote: { id: nx.id, who: st.who, skip: [...(st.skip || []), st.id] } });
    }
    case 'TodayIntent': return reply(await summary(env));
    case 'TomorrowIntent': return reply(await tomorrow(env));
    case 'WeekIntent': return reply(await week(env));
    case 'TeaIntent': return reply(await teaSpeech(env, req.intent.slots?.day?.value));
    case 'SummaryIntent': return reply(await summary(env, req.intent.slots?.day?.value));
    case 'AddEventIntent': {
      const r = await addEvent(env, req.intent.slots?.event?.value);
      if (r.said) return reply(r.said);
      return speak(r.ask, false, r.ask, r.pending ? { pendingEvent: r.pending } : undefined);
    }
    case 'AnswerDayIntent': case 'DayIntent': {
      const p = body.session?.attributes?.pendingEvent, v = req.intent.slots?.day?.value;
      if (p && /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''))) return reply(await finishPending(env, p, v));
      return reply(await daySpeech(env, v));
    }
    case 'AddNoteIntent': { const r = await addNote(env, req.intent.slots?.note?.value); return r ? reply(r) : speak('What should the note say?', false, 'Say something like, put a note up saying back at six.'); }
    case 'AnnounceIntent': { const r = await announce(env, req.intent.slots?.message?.value); return r ? reply(r) : speak('What should I tell everyone?', false, 'Say something like, announce tea is ready.'); }
    case 'SetTeaIntent': { const r = await setTea(env, req.intent.slots?.meal?.value); return r ? reply(r) : speak("What's for tea?", false, "Say something like, we're having lasagne for tea."); }
    case 'WorkIntent': {
      const person = slotPerson(req.intent.slots?.person), v = req.intent.slots?.day?.value;
      if (!v && person) return reply(await workWeek(env, person));
      return reply(await workSpeech(env, person, v));
    }
    case 'ChoresIntent': return reply(await choresSpeech(env, slotPerson(req.intent.slots?.person)));
    case 'CarsIntent': return reply(await carsSpeech(env, 0));
    case 'BinsIntent': return reply(await binsSpeech(env));
    case 'CountdownIntent': return reply(await countdownSpeech(env));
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
    case 'AMAZON.StopIntent': case 'AMAZON.CancelIntent': return speak('Bye!');
    case 'AMAZON.FallbackIntent': return speak("Sorry, I didn't catch that. Say help to hear what I can do.", false, "Try saying, what's on today.");
    default: return speak("Sorry, I can't do that yet.");
  }
}


// =====================================================================
//  Push alerts (work even when Doughty HQ is closed)
//  Needs one more Secret on the Worker:  VAPID_PRIVATE
// =====================================================================
const VAPID_PUBLIC = 'BH_LkQv5BuWhMdJIczN7QqgsCpdJUifo6lOM9xsQF6QZHBSVb2HrlIqsvsywzdpVROE0pSxyb8nF5cfEwCgxUmM';
const VAPID_SUB = 'mailto:doughtyhq@example.com';
const APP_ORIGIN = 'https://delooze29-stack.github.io';
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
const enc = s => new TextEncoder().encode(s);

let vapidKey = null;
async function vapidJwt(env, aud) {
  if (!vapidKey) {
    const p = unb64u(VAPID_PUBLIC);
    vapidKey = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: b64u(p.slice(1, 33)), y: b64u(p.slice(33, 65)), d: env.VAPID_PRIVATE.trim(), ext: true },
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  }
  const h = b64u(enc(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const c = b64u(enc(JSON.stringify({ aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: VAPID_SUB })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, vapidKey, enc(h + '.' + c));
  return h + '.' + c + '.' + b64u(sig);
}
async function hkdf(salt, ikm, info, bytes) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, bytes * 8));
}
// RFC 8291 (aes128gcm) encryption of one message
async function encryptPush(sub, text) {
  const ua = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', ua, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(auth, shared, cat(enc('WebPush: info\0'), ua, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc(text), new Uint8Array([2]))));
  return cat(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([asPub.length]), asPub, ct);
}
async function sendPush(env, sub, payload) {
  const url = new URL(sub.endpoint);
  const body = await encryptPush(sub, JSON.stringify(payload));
  const r = await fetch(sub.endpoint, { method: 'POST', body, headers: {
    authorization: `vapid t=${await vapidJwt(env, url.origin)}, k=${VAPID_PUBLIC}`,
    'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: '86400', urgency: 'high' } });
  return r.status;
}
async function listWith(tok, col) {
  const r = await fetch(`${BASE}/${col}?pageSize=300`, { headers: { authorization: 'Bearer ' + tok } });
  const j = await r.json(); if (!r.ok) throw new Error(col + ': ' + (j.error?.message || r.status));
  return (j.documents || []).map(d => ({ id: d.name.split('/').pop(), ...fromFields(d.fields || {}) }));
}
// send a list of {to, kind, title, body, go} to everyone's phones
async function deliver(env, tok, items) {
  const subs = await listWith(tok, 'pushsubs');
  let sent = 0; const dead = new Set();
  await Promise.all(items.slice(0, 60).flatMap(it => subs.filter(s => s.who === it.to && s.sub?.endpoint && (s.prefs || {})[it.kind] !== false).map(async s => {
    try { const st = await sendPush(env, s.sub, { title: it.title, body: it.body || '', go: it.go || '', tag: it.kind });
      if (st === 404 || st === 410) dead.add(s.id); else if (st < 300) sent++; else console.log('push', st, s.sub.endpoint.slice(0, 40)); }
    catch (e) { console.log('push error', e.message); }
  })));
  for (const id of dead) await fetch(`${BASE}/pushsubs/${id}`, { method: 'DELETE', headers: { authorization: 'Bearer ' + tok } }).catch(() => {});
  return sent;
}
const CORS = { 'access-control-allow-origin': APP_ORIGIN, 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization' };
async function handleNotify(request, env) {
  if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });
  const tok = (request.headers.get('authorization') || '').replace(/^Bearer /, '');
  const lr = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${env.FIREBASE_API_KEY}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idToken: tok }) });
  const lj = await lr.json().catch(() => ({}));
  const me = String(lj.users?.[0]?.email || '').split('@')[0];
  if (!lr.ok || !FAMILY.includes(me)) return new Response('Forbidden', { status: 403, headers: CORS });
  const { items } = await request.json().catch(() => ({}));
  const ok = (Array.isArray(items) ? items : []).filter(i => FAMILY.includes(i.to) && (i.to !== me || i.kind === 'test') && i.title).map(i => ({ to: i.to, kind: String(i.kind || ''), title: String(i.title).slice(0, 120), body: String(i.body || '').slice(0, 300), go: String(i.go || '').slice(0, 80) }));
  const sent = ok.length ? await deliver(env, tok, ok) : 0;
  return new Response(JSON.stringify({ sent }), { headers: { ...CORS, 'content-type': 'application/json' } });
}
// every morning: remind whoever is cooking tonight
// UK time now, as minutes since midnight
function ukClock() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return { mins: Number(p.hour) % 24 * 60 + Number(p.minute) };
}
// reminders: runs every 15 minutes, sends the ones whose time has just come round
function reminderOn(r, ds) {
  if (r.paused) return false;
  if (r.extra?.[ds]) return true;
  if (r.skip?.[ds]) return false;
  if (r.repeat === 'daily') return !r.date || ds >= r.date;
  if (r.repeat === 'weekly') return (r.days || []).map(Number).includes(parse(ds).getUTCDay()) && (!r.date || ds >= r.date);
  return r.date === ds;
}
function remTurn(r, ds) {
  ds = r.extra?.[ds] || ds;
  const c = r.cycle || []; if (c.length < 2 || !r.cycleFrom) return '';
  const days = Math.round((parse(ds) - parse(r.cycleFrom)) / 864e5), steps = r.repeat === 'daily' ? days : Math.floor(days / 7);
  return c[(((Number(r.cycleIdx) || 0) + steps) % c.length + c.length) % c.length];
}
async function reminderTick(env) {
  const tok = await getToken(env), t = ukDate(), { mins } = ukClock();
  const rs = (await listWith(tok, 'reminders')).filter(r => {
    if (!r.time || !reminderOn(r, t) || (r.doneLog || {})[t]) return false;
    const [h, m] = r.time.split(':').map(Number), at = h * 60 + m;
    return at <= mins && at > mins - 15;
  });
  const all = await listWith(tok, 'reminders'), wk = (() => { const d = parse(t); d.setDate(d.getDate() - 7); return d.toISOString().slice(0, 10); })();
  const late = all.filter(r => r.repeat === 'once' && !r.paused && !r.dismissed && r.date && r.date < t && r.date >= wk && !(r.doneLog || {})[r.date] && r.time && (() => { const [h, m] = r.time.split(':').map(Number), at = h * 60 + m; return at <= mins && at > mins - 15; })());
  if (!rs.length && !late.length) return 0;
  const items = [];
  for (const r of rs) for (const to of (r.who && r.who.length ? r.who : FAMILY))
    items.push({ to, kind: 'reminders', title: '⏰ ' + r.text + (remTurn(r, t) ? ' · ' + remTurn(r, t) : ''), body: 'Tap Done in Doughty HQ when it\'s sorted', go: 'reminders|' });
  for (const r of late) for (const to of (r.who && r.who.length ? r.who : FAMILY))
    items.push({ to, kind: 'reminders', title: '⚠️ Still not done: ' + r.text, body: 'This was due ' + r.date.split('-').reverse().slice(0, 2).join('/') + '. Tap Done, move it, or make it a job', go: 'reminders|' });
  return deliver(env, tok, items);
}
// planned TV nights: reminders (day before, 12 hours, 1 hour) and, once it's over, "did you watch it? rate it"
const TV_SITE = 'https://delooze29-stack.github.io/DoughtyHQ';
async function watchTick(env) {
  const tok = await getToken(env), t = ukDate(), { mins } = ukClock();
  const evs = (await listWith(tok, 'events')).filter(e => (e.watch || /^📺 /.test(e.title || '')) && e.date && e.start);
  const toMins = x => { const [h, m] = String(x).split(':').map(Number); return h * 60 + (m || 0); };
  const OFF = { '1d': 1440, '12h': 720, '1h': 60 }, items = [];
  for (const e of evs) {
    const day = Math.round((parse(e.date) - parse(t)) / 864e5); if (day < -1 || day > 2) continue;
    const title = e.watch || String(e.title).replace(/^📺\s*/, ''), who = (e.who && e.who.length ? e.who : FAMILY).filter(p => (e.rsvp || {})[p] !== 'no');
    const until = day * 1440 + toMins(e.start) - mins, since = mins - (day * 1440 + toMins(e.end || e.start) );
    const nice = s => { const [h, m] = s.split(':').map(Number); return (h % 12 || 12) + (m ? ':' + String(m).padStart(2, '0') : '') + (h < 12 ? 'am' : 'pm'); };
    for (const r of (e.remind || [])) { const o = OFF[r]; if (o && until <= o && until > o - 15)
      for (const to of who) items.push({ to, kind: 'watch', title: '📺 ' + title, body: r === '1d' ? 'Tomorrow at ' + nice(e.start) : r === '12h' ? 'Later today at ' + nice(e.start) : 'Starts at ' + nice(e.start) + ' · in an hour', go: 'ev|' + e.id }); }
    if (since >= 0 && since < 15) for (const to of who.filter(p => !((e.seen || {}).hasOwnProperty(p))))
      items.push({ to, kind: 'watch', title: '⭐ Did you watch ' + title + '?', body: 'Tap to give it a rating', go: 'rate|' + e.id });
  }
  // series we're following: look in the TV guide for today's and tomorrow's episodes
  const series = (await listWith(tok, 'watchlist')).filter(w => w.follow && w.follow.t && !w.watched);
  if (series.length) {
    const norm = x => String(x || '').replace(/^new:\s*/i, '').replace(/\s*[-:]\s*(christmas|new year)? ?special$/i, '').trim().toLowerCase();
    const days = [0, 1, 2].map(k => { const d = parse(t); d.setDate(d.getDate() + k); return [k, d.toISOString().slice(0, 10)]; });
    const guide = {}; for (const [, ds] of days) guide[ds] = await fetch(`${TV_SITE}/tv/${ds}.json`, { cf: { cacheTtl: 1800 } }).then(r => r.ok ? r.json() : null).catch(() => null);
    const nice = s => { const [h, m] = s.split(':').map(Number); return (h % 12 || 12) + (m ? ':' + String(m).padStart(2, '0') : '') + (h < 12 ? 'am' : 'pm'); };
    for (const w of series) {
      const fans = Object.keys(w.status === 'watching' ? (w.carry || {}) : (w.votes || {})).filter(p => (w.status === 'watching' ? w.carry : w.votes)[p]);
      const to = fans.length ? fans : [w.by];
      for (const [day, ds] of days) { const g = guide[ds]; if (!g) continue;
        for (const r of g.p.filter(r => norm(r.t) === w.follow.t && (!w.follow.ch || (g.channels[r.c] || {}).n === w.follow.ch))) {
          const until = day * 1440 + toMins(r.s) - mins, ch = (g.channels[r.c] || {}).n || '';
          for (const k of (w.remind || [])) { const o = OFF[k]; if (o && until <= o && until > o - 15)
            for (const p of to) items.push({ to: p, kind: 'watch', title: '📺 ' + w.title, body: (k === '1d' ? 'Tomorrow at ' : k === '12h' ? 'Later today at ' : 'Starts at ') + nice(r.s) + ' on ' + ch + (k === '1h' ? ' · in an hour' : ''), go: 'tv|' }); }
        } }
    }
  }
  return items.length ? deliver(env, tok, items) : 0;
}
async function morning(env) {
  const tok = await getToken(env), t = ukDate();
  const meals = await listWith(tok, 'meals'), m = meals.find(x => x.id === t);
  const cooks = m ? (m.cooks && m.cooks.length ? m.cooks : (m.cook && m.cook !== 'anyone' ? [m.cook] : [])) : [];
  if (!cooks.length) return 0;
  return deliver(env, tok, cooks.map(c => ({ to: c, kind: 'meals', title: "🍳 You're cooking tonight", body: m.dinner ? m.dinner + (cooks.length > 1 ? ' (with ' + cooks.filter(x => x !== c).map(name).join(' and ') + ')' : '') : "Tell everyone what's for tea", go: 'meal|' + t })));
}

// TMDB pass-through for the app's "what's on Netflix / Prime" pages. The token stays here as a secret (TMDB_TOKEN)
async function handleTmdb(request, env) {
  const url = new URL(request.url), path = url.pathname.slice(5);
  const H = { 'access-control-allow-origin': APP_ORIGIN, 'access-control-allow-methods': 'GET, OPTIONS' };
  if (request.method === 'OPTIONS') return new Response(null, { headers: H });
  const origin = request.headers.get('origin');
  if (origin && origin !== APP_ORIGIN) return new Response('Forbidden', { status: 403 });
  if (request.method !== 'GET' || !env.TMDB_TOKEN) return new Response('TMDB not set up', { status: 503, headers: H });
  if (!/^\/3\/(search\/(multi|movie|tv)|discover\/(movie|tv)|trending\/(all|movie|tv)\/(day|week)|(movie|tv)\/\d+(\/(watch\/providers|videos|release_dates|content_ratings))?|watch\/providers\/(movie|tv))$/.test(path)) return new Response('Not allowed', { status: 403, headers: H });
  const target = 'https://api.themoviedb.org' + path + url.search, key = new Request(target), cache = caches.default;
  let r = await cache.match(key);
  if (!r) {
    r = await fetch(target, { headers: { Authorization: 'Bearer ' + env.TMDB_TOKEN, accept: 'application/json' } });
    r = new Response(r.body, r); r.headers.set('cache-control', 'public, max-age=21600');
    if (r.ok) await cache.put(key, r.clone());
  }
  const out = new Response(r.body, r); for (const [k, v] of Object.entries(H)) out.headers.set(k, v);
  return out;
}

// critics' scores (Rotten Tomatoes, IMDb, Metacritic) from OMDb. Needs the free OMDB_KEY secret; the key never leaves Cloudflare
async function handleOmdb(request, env) {
  const url = new URL(request.url), H = { 'access-control-allow-origin': APP_ORIGIN, 'access-control-allow-methods': 'GET, OPTIONS', 'content-type': 'application/json' };
  if (request.method === 'OPTIONS') return new Response(null, { headers: H });
  const origin = request.headers.get('origin');
  if (origin && origin !== APP_ORIGIN) return new Response('Forbidden', { status: 403 });
  const kind = url.searchParams.get('kind') === 'tv' ? 'tv' : 'movie', id = url.searchParams.get('id') || '';
  if (!/^\d+$/.test(id)) return new Response('{}', { status: 400, headers: H });
  if (!env.OMDB_KEY || !env.TMDB_TOKEN) return new Response('{"off":true}', { headers: H });
  const key = new Request('https://omdb.cache/' + kind + '/' + id), cache = caches.default;
  let r = await cache.match(key);
  if (!r) {
    const ex = await fetch(`https://api.themoviedb.org/3/${kind}/${id}/external_ids`, { headers: { Authorization: 'Bearer ' + env.TMDB_TOKEN } }).then(x => x.json()).catch(() => ({}));
    let out = {};
    if (ex.imdb_id) {
      const o = await fetch(`https://www.omdbapi.com/?i=${ex.imdb_id}&apikey=${env.OMDB_KEY}`).then(x => x.json()).catch(() => ({}));
      const get = src => (o.Ratings || []).find(x => x.Source === src)?.Value || '';
      out = { imdb: o.imdbRating && o.imdbRating !== 'N/A' ? o.imdbRating : '', rt: get('Rotten Tomatoes'), mc: o.Metascore && o.Metascore !== 'N/A' ? o.Metascore : '', imdbId: ex.imdb_id };
    }
    r = new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=604800' } });
    await cache.put(key, r.clone());
  }
  const res = new Response(r.body, r); for (const [k, v] of Object.entries(H)) res.headers.set(k, v);
  return res;
}

export default {
  async scheduled(event, env, ctx) {
    const { mins } = ukClock();
    if (mins >= 8 * 60 && mins < 8 * 60 + 15) ctx.waitUntil(morning(env).catch(e => console.log('morning', e.message)));
    ctx.waitUntil(reminderTick(env).catch(e => console.log('reminders', e.message)));
    ctx.waitUntil(watchTick(env).catch(e => console.log('watch', e.message)));
  },
  async fetch(request, env) {
    if (new URL(request.url).pathname === '/omdb') return handleOmdb(request, env).catch(e => new Response('{}', { status: 500 }));
    if (new URL(request.url).pathname.startsWith('/tmdb/')) return handleTmdb(request, env).catch(e => new Response('Error: ' + e.message, { status: 500 }));
    if (new URL(request.url).pathname === '/notify') return handleNotify(request, env).catch(e => new Response('Error: ' + e.message, { status: 500, headers: CORS }));
    if (request.method !== 'POST') return new Response('Doughty HQ Alexa skill is running.');
    let body;
    try { body = await request.json(); } catch { return new Response('Bad request', { status: 400 }); }
    // only answer our own skill, and only fresh requests
    const appId = body?.context?.System?.application?.applicationId || body?.session?.application?.applicationId;
    if (!env.SKILL_ID || appId !== env.SKILL_ID) return new Response('Forbidden', { status: 403 });
    const ts = Date.parse(body?.request?.timestamp || '');
    if (!ts || Math.abs(Date.now() - ts) > 150000) return new Response('Stale request', { status: 400 });
    let out;
    try {
      const moved = await pullAlexaList(body, env).catch(() => []);
      out = await handle(body, env);
      if (moved.length && out?.response?.outputSpeech?.text) out.response.outputSpeech.text = `I've moved ${join(moved)} from Alexa's own list onto the Doughty HQ shopping list. ` + out.response.outputSpeech.text;
    }
    catch (e) { console.log(e && (e.stack || e.message || e)); out = speak("Sorry, I couldn't reach Doughty H.Q. just now. Try again in a minute."); }
    return new Response(JSON.stringify(out), { headers: { 'content-type': 'application/json;charset=UTF-8' } });
  },
};
