/* Budget ledger: the Home page. Entries, budgets, import and export. */
(function(){
'use strict';

/* ---------- small helpers ---------- */
const $ = (s, r) => (r || document).querySelector(s);
function h(tag, props){
  const n = document.createElement(tag);
  if (props) for (const k in props){
    const v = props[k];
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.slice(0,2) === 'on') n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  for (let i = 2; i < arguments.length; i++){
    const c = arguments[i];
    if (c == null || c === false || c === '') continue;
    n.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return n;
}
const SVGNS = 'http://www.w3.org/2000/svg';
function s(tag, attrs){
  const n = document.createElementNS(SVGNS, tag);
  if (attrs) for (const k in attrs) if (attrs[k] != null) n.setAttribute(k, attrs[k]);
  for (let i = 2; i < arguments.length; i++){ const c = arguments[i]; if (c != null) n.append(c.nodeType ? c : document.createTextNode(String(c))); }
  return n;
}
const clone = o => JSON.parse(JSON.stringify(o));
const pad = n => String(n).padStart(2, '0');
const ymd = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const todayStr = () => ymd(new Date());
const monthOf = ds => ds.slice(0, 7);
function shiftMonth(ym, delta){
  let y = +ym.slice(0,4), m = +ym.slice(5,7) + delta;
  while (m < 1){ m += 12; y--; } while (m > 12){ m -= 12; y++; }
  return y + '-' + pad(m);
}
const daysIn = ym => new Date(+ym.slice(0,4), +ym.slice(5,7), 0).getDate();
const monthName = (ym, opts) => new Date(+ym.slice(0,4), +ym.slice(5,7) - 1, 1).toLocaleDateString('en-US', opts || {month:'long'});
const longMonth = ym => monthName(ym, {month:'long', year:'numeric'});
const fmt = new Intl.NumberFormat('en-US', {style:'currency', currency:'USD'});
const money = n => fmt.format(n);
const cents = n => Math.round(n * 100);
function compact(d){
  const f = (v, u) => '$' + (Math.round(v * 10) / 10).toString() + u;
  if (d >= 1e6) return f(d / 1e6, 'M');
  if (d >= 1000) return f(d / 1000, 'K');
  return '$' + (Number.isInteger(d) ? d : d.toFixed(0));
}
function niceScale(top){
  if (!(top > 0)) return {max:100, step:50};
  const pow = Math.pow(10, Math.floor(Math.log10(top / 2)));
  const step = [1, 2, 2.5, 5, 10].map(k => k * pow).find(st => top / st <= 3) || (10 * pow);
  return {max:Math.ceil(top / step - 1e-9) * step, step:step};
}
const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
function parseAmount(str){
  let t = String(str == null ? '' : str).trim();
  if (!t) return NaN;
  const neg = /^\(.*\)$/.test(t) || /^[-\u2212]/.test(t.replace(/^[^\d(\-\u2212]+/, ''));
  t = t.replace(/[^0-9.]/g, '');
  if (!t || t.split('.').length > 2) return NaN;
  const n = parseFloat(t);
  if (!isFinite(n)) return NaN;
  return (Math.round(n * 100) / 100) * (neg ? -1 : 1);
}
let seq = 0;
const newId = () => Date.now().toString(36) + (seq++ % 1296).toString(36).padStart(2,'0') + Math.random().toString(36).slice(2, 6);
const ord = n => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th','st','nd','rd','th','th','th','th','th','th'][n % 10]);
const radio = name => { const r = document.querySelector('input[name="' + name + '"]:checked'); return r ? r.value : 'expense'; };
const setRadio = (name, v) => { const r = document.querySelector('input[name="' + name + '"][value="' + v + '"]'); if (r) r.checked = true; };

/* ---------- state ---------- */
// One budget per signed-in account.
let displayName = '', accountEmail = '';
const books = {me:{settings:null, months:{}}};
let settings = null;            // {categories:[{id,name,kind,budget,role,priority}], recurring:[{id,name,amount,kind,categoryId,day,since}]}
let months = books.me.months;   // 'YYYY-MM' -> {items:[{id,date,amount,kind,categoryId,note,recurringId?}], skipped:[recurringId]}
function alias(){ settings = books.me.settings; months = books.me.months; }
function bind(){ if (!books.me.settings) books.me.settings = defaultSettings(); alias(); }
let view = monthOf(todayStr());
let filterCat = null;           // 'expense|<id>' etc.
let searchQuery = '', filterKind = 'all', searchAllMonths = false;
let mode = 'loading';           // loading | cloud | local | loadfail
let ready = false;
let flashId = null, catTouched = false, erasing = false;

function defaultSettings(){ return normSettings(Shell.starterSettings()); }
function normSettings(d){
  d = d || {};
  const cats = Array.isArray(d.categories) ? d.categories.filter(c => c && c.id && c.name) : [];
  cats.forEach(c => {
    c.kind = c.kind === 'income' ? 'income' : 'expense';
    c.budget = +c.budget > 0 ? +c.budget : 0;
    c.name = String(c.name);
    c.role = c.kind === 'expense' ? Shell.normRole(c.role) : 'spend';
    c.priority = Boolean(c.priority);
  });
  const rec = Array.isArray(d.recurring) ? d.recurring.filter(r => r && r.id) : [];
  return {categories:cats, recurring:rec};
}
function normMonth(d){
  d = d || {};
  const items = Array.isArray(d.items) ? d.items.filter(i => i && i.id && typeof i.date === 'string' && isFinite(+i.amount)) : [];
  items.forEach(i => { i.amount = +i.amount; i.kind = i.kind === 'income' ? 'income' : 'expense'; i.note = i.note ? String(i.note) : ''; i.categoryId = i.categoryId || ''; });
  return {items:items, skipped:Array.isArray(d.skipped) ? d.skipped : []};
}
const monthData = ym => months[ym] || {items:[], skipped:[]};
const ensureMonth = ym => months[ym] || (months[ym] = {items:[], skipped:[]});
const catById = id => settings.categories.find(c => c.id === id) || null;
const catsOf = kind => settings.categories.filter(c => c.kind === kind);
function catKey(it){ const c = catById(it.categoryId); return it.kind + '|' + (c && c.kind === it.kind ? c.id : ''); }
function catLabel(it){ const c = catById(it.categoryId); return c && c.kind === it.kind ? c.name : 'Uncategorized'; }
function totals(ym){
  let inc = 0, exp = 0, spent = 0, saved = 0, debtPaid = 0; const by = {};
  for (const it of monthData(ym).items){
    const c = cents(it.amount);
    if (it.kind === 'income') inc += c;
    else {
      exp += c;
      const cat = catById(it.categoryId);
      const r = cat && cat.kind === 'expense' ? Shell.normRole(cat.role) : 'spend';
      if (r === 'save') saved += c;
      else if (r === 'debt') debtPaid += c;
      else spent += c;
    }
    const k = catKey(it); by[k] = (by[k] || 0) + c;
  }
  return {inc:inc, exp:exp, spent:spent, saved:saved, debtPaid:debtPaid, by:by};
}

/* ---------- saving ---------- */
const TABLE = 'ledger_docs';
const sb = Shell.sb, showToast = Shell.toast, hideToast = Shell.hideToast;
let uid = null;
const dirty = new Set(), failed = new Set();
let writing = null, gen = 0, lastSync = 0, syncing = false;
const busy = key => writing === key || dirty.has(key) || failed.has(key);
const settle = q => Promise.resolve(q).then(r => r || {}, e => ({error:e}));
function bodyFor(key){
  if (key === 'settings') return clone(settings);
  const m = monthData(key.slice(2));
  return clone({items:m.items, skipped:m.skipped || []});
}
function save(key){
  if (mode !== 'cloud') return;
  gen++; failed.delete(key); dirty.add(key); pump();
}
function pump(){
  if (writing || !dirty.size){ paintStatus(); return; }
  const key = dirty.values().next().value;
  dirty.delete(key); writing = key; paintStatus();
  write(key, 0);
}
function write(key, tries){
  const forUid = uid;
  let q;
  try { q = sb.from(TABLE).upsert({user_id:forUid, key:key, body:bodyFor(key), updated_at:new Date().toISOString()}, {onConflict:'user_id,key'}); }
  catch (e) { q = {error:e}; }
  settle(q).then(function(res){
    if (uid !== forUid) return;                       // signed out while this was in flight
    if (!res.error){ writing = null; pump(); return; }
    const st = res.status || 0;
    if (tries < 1 && (!st || st >= 500 || st === 408 || st === 429)){
      setTimeout(function(){ if (uid === forUid) write(key, tries + 1); }, 700 + Math.random() * 900); return;
    }
    failed.add(key); writing = null; pump();
  });
}
function retrySave(){ const keys = Array.from(failed); failed.clear(); keys.forEach(k => dirty.add(k)); pump(); }
function paintStatus(){
  const el = $('#status'); el.textContent = '';
  if (mode === 'loading') el.textContent = 'Loading';
  else if (mode === 'cloud'){
    if (failed.size){
      el.append(h('span', {class:'bad'}, 'Recent changes are not saved. Check your connection.'), ' ',
        h('button', {class:'linkbtn', type:'button', onclick:retrySave}, 'Save again'));
    } else el.textContent = (writing || dirty.size) ? 'Saving' : 'Saved';
  }
}
function applyRow(key, body){
  const data = clone(body || {});
  if (key === 'settings'){
    const n = normSettings(data);
    if (books.me.settings && JSON.stringify(n) === JSON.stringify(books.me.settings)) return false;
    books.me.settings = n; alias(); return true;
  }
  if (/^m-\d{4}-\d{2}$/.test(key)){
    const ym = key.slice(2), n = normMonth(data);
    if (months[ym] && JSON.stringify(n) === JSON.stringify(months[ym])) return false;
    months[ym] = n; return true;
  }
  return false;
}
// Pick up changes made on another device whenever this one comes back into view.
async function refresh(){
  if (mode !== 'cloud' || syncing || erasing || writing || dirty.size || failed.size) return;
  if (Date.now() - lastSync < 4000) return;
  syncing = true;
  const forUid = uid, forGen = gen;
  const res = await settle(sb.from(TABLE).select('key,body').eq('user_id', forUid));
  syncing = false;
  if (uid !== forUid || gen !== forGen || res.error || !Array.isArray(res.data)) return;   // something changed here meanwhile
  lastSync = Date.now();
  let changed = false; const seen = new Set();
  res.data.forEach(r => { seen.add(r.key); if (applyRow(r.key, r.body)) changed = true; });
  Object.keys(months).forEach(ym => { if (!seen.has('m-' + ym)){ delete months[ym]; changed = true; } });
  if (changed) renderAll();
}
document.addEventListener('visibilitychange', function(){ if (!document.hidden) refresh(); });
window.addEventListener('focus', refresh);
window.addEventListener('beforeunload', function(e){ if (uid && (writing || dirty.size)){ e.preventDefault(); e.returnValue = ''; } });

/* ---------- account ---------- */
// Sign-in, the header and the menu live in assets/shell.js. This page only reacts to them.
let wantOpen = new URLSearchParams(location.search).get('open');
function clearFilters(){
  filterCat = null; searchQuery = ''; filterKind = 'all'; searchAllMonths = false;
  if ($('#lSearch')) $('#lSearch').value = '';
  setRadio('lKind', 'all');
  if ($('#lAllMonths')) $('#lAllMonths').checked = false;
}
function resetBooks(){
  books.me = {settings:null, months:{}}; settings = null; months = books.me.months;
  dirty.clear(); failed.clear(); writing = null; clearFilters(); gen++;
}
function onEnter(user){
  uid = user.id;
  displayName = Shell.nameOf(user);
  accountEmail = user.email || '';
  resetBooks(); view = monthOf(todayStr());
  load();
}
async function load(){
  const forUid = uid;
  mode = 'loading'; ready = false; renderAll();
  const res = await settle(sb.from(TABLE).select('key,body').eq('user_id', forUid));
  if (uid !== forUid) return;
  if (res.error || !Array.isArray(res.data)){ mode = 'loadfail'; renderAll(); return; }
  res.data.forEach(r => applyRow(r.key, r.body));
  bind(); mode = 'cloud'; ready = true; lastSync = Date.now();
  const sel = $('#aCat'); sel.textContent = ''; sel.dataset.sig = '';
  syncDate(); renderAll();
  // An account still on the starter categories has nothing saved for them yet. Save
  // them once, so its entries keep their category names wherever they are read.
  if (!res.data.some(r => r.key === 'settings')) save('settings');
  if (wantOpen === 'categories' || wantOpen === 'account'){
    const target = wantOpen; wantOpen = null;
    try { history.replaceState(null, '', location.pathname); } catch (e) {}
    if (target === 'categories') openCats();
    else openAcct();
  }
}
function onLeave(){
  uid = null; displayName = ''; accountEmail = ''; resetBooks(); ready = false; mode = 'loading';
  hideTip();
  renderAll();
}

/* ---------- tooltip ---------- */
const tip = $('#tip');
function hideTip(){ if (tip) tip.hidden = true; }
function showTip(title, rows, x, y){
  if (!tip) return;
  tip.textContent = '';
  tip.append(h('div', {class:'tt'}, title));
  rows.forEach(function(r){
    const key = h('i'); if (r.color) key.style.background = r.color; else key.style.visibility = 'hidden';
    tip.append(h('div', {class:'tr'}, key, h('b', null, r.value), h('span', null, r.label)));
  });
  tip.hidden = false;
  const b = tip.getBoundingClientRect();
  let L = x + 14, T = y - b.height - 12;
  if (L + b.width > innerWidth - 8) L = x - b.width - 14;
  if (L < 8) L = 8;
  if (T < 8) T = y + 18;
  tip.style.left = L + 'px'; tip.style.top = T + 'px';
}
function bindTip(el, title, rowsFn){
  const at = e => showTip(title, rowsFn(), e.clientX, e.clientY);
  el.addEventListener('pointerenter', at);
  el.addEventListener('pointermove', at);
  el.addEventListener('pointerleave', hideTip);
  el.addEventListener('focus', function(){ const r = el.getBoundingClientRect(); showTip(title, rowsFn(), r.left + r.width / 2, r.top + 24); });
  el.addEventListener('blur', hideTip);
}

/* ---------- rendering ---------- */
function dueTotals(){
  let inc = 0, exp = 0; const by = {};
  dueList().forEach(r => {
    const c = cents(r.amount);
    if (r.kind === 'income') inc += c; else exp += c;
    const k = catKey(r); by[k] = (by[k] || 0) + c;
  });
  return {inc:inc, exp:exp, by:by};
}
function renderAll(){
  hideTip();
  $('#monthLabel').textContent = longMonth(view);
  $('#thisM').hidden = view === monthOf(todayStr());
  $('#aAdd').disabled = !ready;
  paintStatus();
  renderHero();
  if (!ready){ $('#ledger').textContent = ''; $('#budget').textContent = ''; $('#trend').textContent = ''; $('#due').hidden = true; return; }
  fillCatSelect($('#aCat'), radio('aKind'), undefined, true);
  renderNotes(); renderDue(); renderLedger(); renderBudget(); renderTrend();
}
function renderHero(){
  const box = $('#hero'); box.textContent = '';
  if (mode === 'loading'){ box.append(h('h1', {class:'say'}, 'Loading your budget')); return; }
  if (mode === 'loadfail'){
    box.append(h('h1', {class:'say'}, 'Your budget did not load.'),
      h('p', {class:'plan'}, 'Check your connection, then load it again. Nothing has been changed.'),
      h('button', {class:'btn primary', type:'button', onclick:load}, 'Load again'));
    return;
  }
  const t = totals(view), name = monthName(view), due = dueTotals();
  if (!t.inc && !t.exp){
    box.append(h('h1', {class:'say'}, displayName ? displayName + ' has nothing logged for ' + name + ' yet.' : 'Nothing logged for ' + name + ' yet.'),
      h('p', {class:'plan'}, 'Add what came in or went out below. The totals, budget bars and chart fill themselves in.'));
    return;
  }
  box.append(h('h1', {class:'say'}, (displayName ? displayName + '\u2019s ' + name + ': ' : 'In ' + name + ', ') + money(t.inc / 100) + ' came in and ' + money(t.exp / 100) + ' went out.'));
  const left = t.inc - t.exp;
  box.append(h('p', {class:'result' + (left < 0 ? ' short' : '')}, h('span', null, money(Math.abs(left) / 100)), left < 0 ? ' short' : ' left'));
  const expCats = catsOf('expense');
  const hasSaveCat = expCats.some(c => Shell.normRole(c.role) === 'save');
  const hasDebtCat = expCats.some(c => Shell.normRole(c.role) === 'debt');
  if (t.saved > 0 || t.debtPaid > 0){
    const chips = h('div', {class:'cf-chips', 'aria-label':'True cash-flow breakdown'});
    chips.append(h('span', {class:'cf-chip'}, 'Spent', h('strong', null, money(t.spent / 100))));
    if (t.saved > 0 || hasSaveCat) chips.append(h('span', {class:'cf-chip save'}, 'Saved / invested', h('strong', null, money(t.saved / 100))));
    if (t.debtPaid > 0 || hasDebtCat) chips.append(h('span', {class:'cf-chip debt'}, 'Debt paid', h('strong', null, money(t.debtPaid / 100))));
    box.append(chips);
  }
  let spendPlan = 0, spendUsed = 0, goalPlan = 0, goalDone = 0;
  expCats.forEach(c => {
    const r = Shell.normRole(c.role);
    const amt = t.by['expense|' + c.id] || 0;
    if (c.budget > 0){
      if (r === 'spend'){ spendPlan += cents(c.budget); spendUsed += amt; }
      else { goalPlan += cents(c.budget); goalDone += amt; }
    }
  });
  if (spendPlan > 0){
    const room = spendPlan - spendUsed, rest = t.spent - spendUsed;
    box.append(h('p', {class:'plan'}, 'Your spending budgets add up to ' + money(spendPlan / 100) + ', and ' +
      (room >= 0 ? money(room / 100) + ' of that is unspent.' : 'spending in those categories is ' + money(-room / 100) + ' past it.') +
      (rest > 0 ? ' Another ' + money(rest / 100) + ' went to spending categories without a budget.' : '')));
  }
  const wealthTotal = t.saved + t.debtPaid;
  const rateNote = t.inc > 0 && wealthTotal > 0 ? ' (' + (Math.round((wealthTotal / t.inc) * 1000) / 10) + '% of income toward savings and debt).' : '.';
  if (goalPlan > 0){
    const goalText = goalDone >= goalPlan
      ? 'Your monthly savings and debt goals add up to ' + money(goalPlan / 100) + ', and you\u2019ve reached them' + (goalDone > goalPlan ? ' with ' + money((goalDone - goalPlan) / 100) + ' extra' : '') + rateNote
      : 'Your monthly savings and debt goals add up to ' + money(goalPlan / 100) + ', with ' + money(goalDone / 100) + ' put toward them so far and ' + money((goalPlan - goalDone) / 100) + ' to go' + rateNote;
    box.append(h('p', {class:'plan' + (spendPlan > 0 ? ' dueplan' : '')}, goalText));
  } else if (wealthTotal > 0 && t.inc > 0){
    box.append(h('p', {class:'plan' + (spendPlan > 0 ? ' dueplan' : '')}, 'True cash flow: ' + money(wealthTotal / 100) + ' (' + (Math.round((wealthTotal / t.inc) * 1000) / 10) + '% of income) went toward savings and debt payoff.'));
  }
  if (due.exp > 0 || due.inc > 0){
    const parts = [];
    if (due.exp > 0) parts.push(money(due.exp / 100) + ' in repeating expenses');
    if (due.inc > 0) parts.push(money(due.inc / 100) + ' in repeating income');
    box.append(h('p', {class:'plan dueplan'}, 'Plus ' + parts.join(' and ') + ' still due for ' + name + '.'));
  }
}
function fillCatSelect(sel, kind, value, withNew){
  const cats = catsOf(kind);
  const sig = kind + '|' + cats.map(c => c.id + ':' + c.name).join(',') + '|' + (withNew ? 1 : 0);
  const fresh = !sel.options.length;
  const want = value !== undefined ? value : (fresh ? '__first' : sel.value);
  if (sel.dataset.sig !== sig){
    sel.textContent = '';
    cats.forEach(c => sel.append(h('option', {value:c.id}, c.name)));
    sel.append(h('option', {value:''}, 'Uncategorized'));
    if (withNew) sel.append(h('option', {value:'__new'}, 'New category'));
    sel.dataset.sig = sig;
  }
  const ok = Array.from(sel.options).some(o => o.value === want && want !== '__new');
  sel.value = ok ? want : (cats[0] ? cats[0].id : '');
}
let notesSig = '';
function allItems(){ const out = []; for (const ym in months) for (const it of months[ym].items) out.push(it); return out; }
function renderNotes(){
  const seen = new Set(), list = [];
  allItems().sort((a, b) => a.date < b.date ? 1 : -1).forEach(it => { const k = it.note.trim().toLowerCase(); if (k && !seen.has(k) && list.length < 80){ seen.add(k); list.push(it.note.trim()); } });
  const sig = list.join('\n');
  if (sig === notesSig) return;
  notesSig = sig;
  const dl = $('#notes'); dl.textContent = '';
  list.forEach(n => dl.append(h('option', {value:n})));
}
function dueList(){
  const m = monthData(view);
  const have = new Set(m.items.map(i => i.recurringId).filter(Boolean)), skip = new Set(m.skipped || []);
  return settings.recurring.filter(r => (r.since || '0000-00') <= view && !have.has(r.id) && !skip.has(r.id));
}
function renderDue(){
  const box = $('#due'), list = dueList();
  box.textContent = ''; box.hidden = !list.length;
  if (!list.length) return;
  box.append(h('div', {class:'sheethead'}, h('h2', {id:'dueTitle'}, 'Repeating entries not logged for ' + monthName(view)),
    list.length > 1 ? h('button', {class:'btn small', type:'button', onclick:function(){ list.forEach(r => logRecurring(r, true)); save('m-' + view); renderAll(); showToast('Logged ' + list.length + ' entries'); }}, 'Log all ' + list.length) : null));
  list.forEach(r => {
    const c = catById(r.categoryId);
    box.append(h('div', {class:'duerow'},
      h('div', {class:'grow'}, h('strong', null, r.name || (c ? c.name : 'Entry')), h('small', null, (r.kind === 'income' ? 'Money in' : 'Money out') + ', ' + (c ? c.name : 'Uncategorized') + ', on the ' + ord(Math.min(r.day || 1, daysIn(view))))),
      h('span', {class:'ramt' + (r.kind === 'income' ? ' in' : '')}, (r.kind === 'income' ? '+' : '') + money(r.amount)),
      h('button', {class:'btn small primary', type:'button', onclick:function(){ logRecurring(r); }}, 'Log it'),
      h('button', {class:'btn small', type:'button', onclick:function(){ const m = ensureMonth(view); m.skipped = (m.skipped || []).concat(r.id); save('m-' + view); renderAll(); }}, 'Skip this month')));
  });
}
function logRecurring(r, quiet){
  const it = {id:newId(), date:view + '-' + pad(Math.min(r.day || 1, daysIn(view))), amount:r.amount, kind:r.kind, categoryId:r.categoryId || '', note:r.name || '', recurringId:r.id};
  ensureMonth(view).items.push(it);
  if (!quiet){ flashId = it.id; save('m-' + view); renderAll(); }
}
function renderLedger(){
  const box = $('#ledger'), fn = $('#filterNote');
  box.textContent = ''; fn.textContent = '';
  const q = searchQuery.trim().toLowerCase();
  const base = searchAllMonths ? allItems() : monthData(view).items.slice();
  const any = base.length > 0;
  let items = base;
  if (filterCat !== null) items = items.filter(i => catKey(i) === filterCat);
  if (filterKind !== 'all') items = items.filter(i => i.kind === filterKind);
  if (q){
    items = items.filter(i => {
      const cat = catLabel(i).toLowerCase();
      const note = (i.note || '').toLowerCase();
      const amt = i.amount.toFixed(2);
      return note.includes(q) || cat.includes(q) || amt.includes(q);
    });
  }
  const filtered = filterCat !== null || filterKind !== 'all' || !!q || searchAllMonths;
  if (filtered){
    let inc = 0, exp = 0;
    items.forEach(i => { if (i.kind === 'income') inc += cents(i.amount); else exp += cents(i.amount); });
    const countTxt = items.length + (items.length === 1 ? ' entry' : ' entries');
    let sumTxt = '';
    if (inc && exp) sumTxt = '+' + money(inc / 100) + ' in, ' + money(exp / 100) + ' out';
    else if (inc) sumTxt = '+' + money(inc / 100);
    else if (exp) sumTxt = money(exp / 100);
    const labelParts = [];
    if (filterCat !== null){
      const c = catById(filterCat.split('|')[1]);
      labelParts.push(c ? c.name : 'Uncategorized');
    }
    if (searchAllMonths) labelParts.push('all months');
    const summary = h('span', {class:'filterpill'},
      labelParts.length ? labelParts.join(', ') + ' \u00B7 ' : '',
      h('strong', null, countTxt + (sumTxt ? ' \u00B7 ' + sumTxt : '')),
      h('button', {class:'linkbtn', type:'button', onclick:function(){ clearFilters(); renderAll(); }}, 'Reset'));
    fn.append(summary);
  }
  if (!items.length){
    let msg;
    if (filtered) msg = 'No matching entries' + (searchAllMonths ? '.' : ' in ' + monthName(view) + '. Try turning on All months or resetting filters.');
    else msg = any ? 'No entries match your filters.' : 'No entries for ' + monthName(view) + ' yet. Add one above, or bring in rows from your old sheet with Import from a sheet.';
    box.append(h('p', {class:'empty'}, msg));
    return;
  }
  items.sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : (a.id < b.id ? 1 : -1));
  const list = h('div', {class:'ledger'});
  const thisYear = new Date().getFullYear();
  let g = -1, last = null;
  items.forEach(it => {
    const first = it.date !== last; if (first){ g++; last = it.date; }
    const d = new Date(it.date + 'T00:00:00');
    const cat = catLabel(it), main = it.note || cat;
    const rep = it.recurringId && settings.recurring.some(r => r.id === it.recurringId);
    const sub = (it.note ? cat : '') + (rep ? (it.note ? ', ' : '') + 'repeats monthly' : '');
    const amt = (it.kind === 'income' ? '+' : '') + money(it.amount);
    const dateLabel = !first ? '' : searchAllMonths
      ? d.toLocaleDateString('en-US', d.getFullYear() === thisYear ? {month:'short', day:'numeric'} : {month:'short', day:'numeric', year:'2-digit'})
      : d.toLocaleDateString('en-US', {weekday:'short'}) + ' ' + d.getDate();
    list.append(h('button', {class:'row' + (searchAllMonths ? ' wide-date' : '') + (g % 2 ? ' band' : '') + (it.id === flashId ? ' new' : ''), type:'button',
        'aria-label': d.toLocaleDateString('en-US', {weekday:'long', month:'long', day:'numeric'}) + ', ' + main + ', ' + (it.kind === 'income' ? 'money in ' : 'money out ') + money(it.amount) + '. Edit entry.',
        onclick:function(){ openEdit(it.id, monthOf(it.date)); }},
      h('span', {class:'rdate'}, dateLabel),
      h('span', {class:'rmain'}, h('span', {class:'rnote'}, main), sub ? h('span', {class:'rsub'}, sub) : null),
      h('span', {class:'ramt' + (it.kind === 'income' ? ' in' : '')}, amt),
      h('span', {class:'chev', 'aria-hidden':'true'}, '\u203A')));
  });
  box.append(list);
  flashId = null;
}
function renderBudget(){
  const box = $('#budget'); box.textContent = '';
  const t = totals(view), due = dueTotals(), today = todayStr(), isCur = view === monthOf(today);
  const pace = isCur ? (+today.slice(8)) / daysIn(view) : null;
  let anyPendingBar = false;
  function row(kind, id, name, budget, role, priority){
    const key = kind + '|' + id, spent = t.by[key] || 0, pending = due.by[key] || 0, b = cents(budget || 0);
    const r = kind === 'expense' ? Shell.normRole(role) : 'spend';
    const isGoal = kind === 'expense' && (r === 'save' || r === 'debt');
    const btn = h('button', {class:'cat', type:'button', 'aria-pressed': filterCat === key ? 'true' : 'false', title:'Show only these entries',
      onclick:function(){ filterCat = filterCat === key ? null : key; renderAll(); }});
    const nameEl = h('span', {class:'catname'},
      kind === 'expense' && priority ? h('span', {class:'pri-star', title:'Pinned priority', 'aria-hidden':'true'}, '\u2605') : null,
      name,
      kind === 'expense' && r === 'save' ? h('span', {class:'role-pill role-save'}, 'Savings') : null,
      kind === 'expense' && r === 'debt' ? h('span', {class:'role-pill role-debt'}, 'Debt') : null);
    btn.append(h('span', {class:'cattop'}, nameEl,
      h('span', {class:'catnum'}, b ? money(spent / 100) + ' of ' + money(b / 100) : money(spent / 100)),
      h('span', {class:'chev', 'aria-hidden':'true'}, '\u203A')));
    if (b){
      const reached = spent >= b;
      const over = kind === 'expense' && r === 'spend' && spent > b;
      const projectedOver = kind === 'expense' && r === 'spend' && (spent + pending > b);
      const barCls = kind === 'income' ? 'bar in'
        : isGoal ? 'bar ' + r + (reached ? ' good reached' : '')
        : 'bar' + (over ? ' over' : '');
      const bar = h('span', {class:barCls});
      const spentPct = Math.min(100, spent / b * 100);
      const fill = h('i'); fill.style.width = spentPct + '%'; bar.append(fill);
      if (pending > 0 && spentPct < 100){
        anyPendingBar = true;
        const pendPct = Math.min(100 - spentPct, pending / b * 100);
        const pfill = h('i', {class:'pending' + (projectedOver ? ' over' : '')});
        pfill.style.width = pendPct + '%';
        bar.append(pfill);
      }
      if (pace !== null && kind === 'expense' && r === 'spend'){ const tick = h('b'); tick.style.left = 'calc(' + (pace * 100) + '% - 1px)'; bar.append(tick); }
      btn.append(bar);
      let txt, subCls = 'catsub';
      if (kind === 'income'){
        txt = reached ? 'Expected amount reached' : money((b - spent) / 100) + ' still expected';
        if (pending > 0 && !reached) txt += ' \u00B7 ' + money(pending / 100) + ' repeating due';
      } else if (r === 'save'){
        if (reached){
          txt = 'Goal reached' + (spent > b ? ' \u00B7 ' + money((spent - b) / 100) + ' extra saved' : '');
          subCls = 'catsub good';
        } else {
          txt = money((b - spent) / 100) + ' to reach goal' + (pending > 0 ? ' \u00B7 ' + money(pending / 100) + ' repeating due' : '');
        }
      } else if (r === 'debt'){
        if (reached){
          txt = 'Target reached' + (spent > b ? ' \u00B7 ' + money((spent - b) / 100) + ' extra toward debt' : '');
          subCls = 'catsub good';
        } else {
          txt = money((b - spent) / 100) + ' left to pay' + (pending > 0 ? ' \u00B7 ' + money(pending / 100) + ' repeating due' : '');
        }
      } else if (over){
        txt = money((spent - b) / 100) + ' over budget' + (pending > 0 ? ' \u00B7 ' + money(pending / 100) + ' more due' : '');
        subCls = 'catsub over';
      } else if (pending > 0 && projectedOver){
        txt = money((b - spent) / 100) + ' left \u00B7 ' + money(pending / 100) + ' due (' + money((spent + pending - b) / 100) + ' over)';
        subCls = 'catsub over';
      } else if (pending > 0){
        txt = money((b - spent) / 100) + ' left \u00B7 ' + money(pending / 100) + ' repeating due';
      } else {
        txt = money((b - spent) / 100) + ' left';
      }
      btn.append(h('span', {class:subCls, style:'display:block'}, txt));
    } else if (pending > 0){
      btn.append(h('span', {class:'catsub', style:'display:block'}, money(pending / 100) + ' repeating due'));
    }
    return btn;
  }
  const expRaw = catsOf('expense');
  const exp = expRaw.filter(c => c.priority).concat(expRaw.filter(c => !c.priority));
  exp.forEach(c => box.append(row('expense', c.id, c.name, c.budget, c.role, c.priority)));
  if (t.by['expense|'] || due.by['expense|']) box.append(row('expense', '', 'Uncategorized', 0, 'spend', false));
  if (!exp.length) box.append(h('p', {class:'empty'}, 'No money out categories yet.'));
  if (anyPendingBar){
    box.append(h('div', {class:'legend'}, h('span', null, h('i', {class:'pending-sw'}), 'Repeating due this month')));
  }
  if (!exp.some(c => c.budget > 0)) box.append(h('p', {class:'hint'}, 'No budgets or goals set yet. Give each category a monthly amount to track progress.'));
  else if (pace !== null && exp.some(c => c.budget > 0 && Shell.normRole(c.role) === 'spend')) box.append(h('p', {class:'hint'}, 'The small tick on each spending bar marks today. A bar past the tick is spending faster than the month is passing.'));
  box.append(h('h3', {class:'subhead'}, 'Money in'));
  catsOf('income').forEach(c => box.append(row('income', c.id, c.name, c.budget, 'spend', false)));
  if (t.by['income|'] || due.by['income|']) box.append(row('income', '', 'Uncategorized', 0, 'spend', false));
  box.append(h('button', {class:'btn small panelbtn', type:'button', onclick:openCats}, exp.some(c => c.budget > 0) ? 'Edit categories and budgets' : 'Set budgets'));
}
function renderTrend(){
  const box = $('#trend'); box.textContent = '';
  const data = [];
  for (let i = 5; i >= 0; i--){ const ym = shiftMonth(view, -i), t = totals(ym); data.push({ym:ym, inc:t.inc / 100, exp:t.exp / 100}); }
  const maxVal = Math.max.apply(null, data.map(d => Math.max(d.inc, d.exp)));
  if (!maxVal){ box.append(h('p', {class:'empty'}, 'This chart fills in as you log entries, one pair of bars per month.')); return; }
  const sc = niceScale(maxVal), max = sc.max;
  const W = 360, mL = 40, mR = 4, mT = 12, base = 114, H = base - mT, pw = W - mL - mR, gw = pw / 6;
  const y = v => base - (v / max) * H;
  const cIn = css('--c-in'), cOut = css('--c-out');
  const svg = s('svg', {viewBox:'0 0 ' + W + ' 138', role:'group', 'aria-label':'Money in and money out for the last six months'});
  for (let t = sc.step; t <= sc.max + 1e-9; t += sc.step){
    const yy = Math.round(y(t)) + .5;
    svg.append(s('line', {x1:mL, y1:yy, x2:W - mR, y2:yy, class:'grid'}),
      s('text', {x:mL - 6, y:yy + 4, 'text-anchor':'end'}, compact(t)));
  }
  svg.append(s('text', {x:mL - 6, y:base + 4, 'text-anchor':'end'}, '$0'));
  svg.append(s('line', {x1:mL, y1:base + .5, x2:W - mR, y2:base + .5, stroke:'var(--line)', 'stroke-width':1}));
  data.forEach((d, i) => {
    const g = s('g', {class:'col'});
    const bw = Math.min(16, Math.floor((gw - 10) / 2));
    const x = mL + i * gw + (gw - (bw * 2 + 4)) / 2;
    const hi = d.inc ? Math.max(2, d.inc / max * H) : 0, he = d.exp ? Math.max(2, d.exp / max * H) : 0;
    if (hi) g.append(s('rect', {x:x, y:base - hi, width:bw, height:hi, fill:cIn, rx:2}));
    if (he) g.append(s('rect', {x:x + bw + 4, y:base - he, width:bw, height:he, fill:cOut, rx:2}));
    const label = monthName(d.ym, {month:'short'});
    svg.append(s('text', {x:mL + i * gw + gw / 2, y:131, 'text-anchor':'middle', class:d.ym === view ? 'cur' : null}, label));
    const desc = longMonth(d.ym) + ': ' + money(d.inc) + ' in, ' + money(d.exp) + ' out';
    const hit = s('rect', {x:mL + i * gw, y:0, width:gw, height:138, class:'hit', role:'button', tabindex:0, 'aria-label':desc + '. Show this month.'});
    hit.addEventListener('click', function(){ setView(d.ym); });
    hit.addEventListener('keydown', function(e){ if (e.key === 'Enter' || e.key === ' '){ e.preventDefault(); setView(d.ym); } });
    bindTip(hit, longMonth(d.ym), function(){
      const l = d.inc - d.exp;
      return [{color:cIn, value:money(d.inc), label:'in'}, {color:cOut, value:money(d.exp), label:'out'}, {value:money(Math.abs(l)), label:l < 0 ? 'short' : 'left'}];
    });
    g.append(hit);
    svg.append(g);
  });
  box.append(svg, h('div', {class:'legend'},
    h('span', null, h('i', {style:'background:var(--c-in)'}), 'Money in'),
    h('span', null, h('i', {style:'background:var(--c-out)'}), 'Money out')));
}

/* ---------- month navigation & ledger filters ---------- */
function syncDate(){ const t = todayStr(); $('#aDate').value = monthOf(t) === view ? t : view + '-01'; }
function setView(ym){ if (ym === view) return; view = ym; syncDate(); renderAll(); }
$('#prevM').addEventListener('click', function(){ setView(shiftMonth(view, -1)); });
$('#nextM').addEventListener('click', function(){ setView(shiftMonth(view, 1)); });
$('#thisM').addEventListener('click', function(){ setView(monthOf(todayStr())); });
$('#lSearch').addEventListener('input', function(){ searchQuery = this.value; if (ready) renderLedger(); });
document.querySelectorAll('input[name="lKind"]').forEach(r => r.addEventListener('change', function(){ if (r.checked){ filterKind = r.value; if (ready) renderLedger(); } }));
$('#lAllMonths').addEventListener('change', function(){ searchAllMonths = this.checked; if (ready) renderLedger(); });

/* ---------- add an entry ---------- */
function addErr(msg, focusSel){ const e = $('#aErr'); e.textContent = msg || ''; e.hidden = !msg; if (msg && focusSel) $(focusSel).focus(); }
function addEntry(){
  if (!ready) return;
  const kind = radio('aKind'), amt = parseAmount($('#aAmt').value), date = $('#aDate').value;
  if (!(amt > 0)) return addErr('Enter an amount greater than zero, like 45.20.', '#aAmt');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return addErr('Pick a date for this entry.', '#aDate');
  addErr('');
  const note = $('#aNote').value.trim();
  let cat = $('#aCat').value; if (cat === '__new') cat = '';
  const it = {id:newId(), date:date, amount:amt, kind:kind, categoryId:cat, note:note};
  if ($('#aRepeat').checked){
    const c = catById(cat);
    const r = {id:newId(), name:note || (c ? c.name : 'Repeating entry'), amount:amt, kind:kind, categoryId:cat, day:+date.slice(8), since:monthOf(date)};
    settings.recurring.push(r); it.recurringId = r.id; save('settings');
  }
  const ym = monthOf(date);
  ensureMonth(ym).items.push(it); save('m-' + ym);
  $('#aAmt').value = ''; $('#aNote').value = ''; $('#aRepeat').checked = false; catTouched = false;
  flashId = it.id;
  renderAll();
  if (ym !== view) showToast('Added to ' + longMonth(ym) + '.', 'Show that month', function(){ setView(ym); });
  $('#aAmt').focus();
}
$('#aAdd').addEventListener('click', addEntry);
$('#addGrid').addEventListener('keydown', function(e){ if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'radio'){ e.preventDefault(); addEntry(); } });
document.querySelectorAll('input[name="aKind"]').forEach(r => r.addEventListener('change', function(){ catTouched = false; if (ready) fillCatSelect($('#aCat'), radio('aKind'), undefined, true); guessCat(); }));
$('#aCat').addEventListener('change', function(){
  if (this.value === '__new'){ fillCatSelect(this, radio('aKind'), undefined, true); openCats(); return; }
  catTouched = true;
});
function guessCat(){
  if (!ready || catTouched) return;
  const k = $('#aNote').value.trim().toLowerCase(); if (!k) return;
  const kind = radio('aKind');
  let best = null;
  for (const it of allItems()) if (it.kind === kind && it.note.trim().toLowerCase() === k && (!best || it.date > best.date)) best = it;
  if (best && catById(best.categoryId)) $('#aCat').value = best.categoryId;
}
$('#aNote').addEventListener('input', guessCat);

/* ---------- edit an entry ---------- */
let editing = null; // {id, ym}
function findItem(id, ym){ return monthData(ym).items.find(i => i.id === id) || null; }
function renderEditRec(it){
  const box = $('#eRecBox'); box.textContent = '';
  const rec = it.recurringId ? settings.recurring.find(r => r.id === it.recurringId) : null;
  if (rec){
    box.append(
      h('label', {class:'check'}, h('input', {type:'checkbox', id:'eUpdateRec'}), ' Also update repeating rule (monthly on the ' + ord(rec.day || 1) + ')'),
      h('p', {class:'repnote'}, h('button', {class:'linkbtn', type:'button', onclick:function(){
        settings.recurring = settings.recurring.filter(r => r.id !== rec.id);
        delete it.recurringId;
        save('settings'); save('m-' + editing.ym);
        renderEditRec(it); renderAll();
        showToast('Stopped repeating ' + (rec.name || 'entry') + '.');
      }}, 'Stop repeating this entry')));
  } else {
    box.append(h('label', {class:'check'}, h('input', {type:'checkbox', id:'eRepeat'}), ' Repeats every month'));
  }
}
function openEdit(id, ym){
  const it = findItem(id, ym); if (!it) return;
  editing = {id:id, ym:ym};
  setRadio('eKind', it.kind);
  $('#eAmt').value = it.amount.toFixed(2); $('#eDate').value = it.date; $('#eNote').value = it.note;
  const sel = $('#eCat'); sel.dataset.sig = '';
  fillCatSelect(sel, it.kind, catById(it.categoryId) ? it.categoryId : '', true);
  renderEditRec(it);
  const e = $('#eErr'); e.hidden = true;
  $('#editDlg').showModal();
}
document.querySelectorAll('input[name="eKind"]').forEach(r => r.addEventListener('change', function(){ fillCatSelect($('#eCat'), radio('eKind'), undefined, true); }));
$('#eCat').addEventListener('change', function(){
  if (this.value === '__new'){ fillCatSelect(this, radio('eKind'), undefined, true); openCats(); }
});
function saveEdit(){
  if (!editing) return;
  const it = findItem(editing.id, editing.ym); if (!it){ $('#editDlg').close(); return; }
  const amt = parseAmount($('#eAmt').value), date = $('#eDate').value, e = $('#eErr');
  if (!(amt > 0)){ e.textContent = 'Enter an amount greater than zero, like 45.20.'; e.hidden = false; $('#eAmt').focus(); return; }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)){ e.textContent = 'Pick a date for this entry.'; e.hidden = false; $('#eDate').focus(); return; }
  let cat = $('#eCat').value; if (cat === '__new') cat = '';
  it.amount = amt; it.kind = radio('eKind'); it.note = $('#eNote').value.trim(); it.categoryId = cat;
  const updRec = $('#eUpdateRec'), mkRec = $('#eRepeat');
  if (updRec && updRec.checked && it.recurringId){
    const rec = settings.recurring.find(r => r.id === it.recurringId);
    if (rec){
      const c = catById(cat);
      rec.name = it.note || (c ? c.name : rec.name);
      rec.amount = amt; rec.kind = it.kind; rec.categoryId = cat; rec.day = +date.slice(8);
      save('settings');
    }
  } else if (mkRec && mkRec.checked){
    const c = catById(cat);
    const r = {id:newId(), name:it.note || (c ? c.name : 'Repeating entry'), amount:amt, kind:it.kind, categoryId:cat, day:+date.slice(8), since:monthOf(date)};
    settings.recurring.push(r); it.recurringId = r.id; save('settings');
  }
  const nym = monthOf(date);
  if (nym !== editing.ym){
    const m = ensureMonth(editing.ym); m.items = m.items.filter(i => i.id !== it.id);
    it.date = date; ensureMonth(nym).items.push(it);
    save('m-' + editing.ym); save('m-' + nym);
    showToast('Moved to ' + longMonth(nym) + '.', 'Show that month', function(){ setView(nym); });
  } else { it.date = date; save('m-' + nym); }
  flashId = it.id;
  $('#editDlg').close(); renderAll();
}
function deleteEdit(){
  if (!editing) return;
  const ym = editing.ym, m = ensureMonth(ym), idx = m.items.findIndex(i => i.id === editing.id);
  if (idx < 0){ $('#editDlg').close(); return; }
  const gone = m.items.splice(idx, 1)[0];
  save('m-' + ym); $('#editDlg').close(); renderAll();
  showToast('Deleted ' + (gone.note || catLabel(gone)) + ', ' + money(gone.amount) + '.', 'Undo', function(){
    ensureMonth(ym).items.push(gone); save('m-' + ym); flashId = gone.id; renderAll();
  });
}
$('#eSave').addEventListener('click', saveEdit);
$('#eDelete').addEventListener('click', deleteEdit);
$('#eCancel').addEventListener('click', function(){ $('#editDlg').close(); });
$('#eClose').addEventListener('click', function(){ $('#editDlg').close(); });
$('#editGrid').addEventListener('keydown', function(e){ if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'radio'){ e.preventDefault(); saveEdit(); } });
document.querySelectorAll('dialog').forEach(d => d.addEventListener('click', function(e){ if (e.target === d) d.close(); }));

/* ---------- categories, budgets and repeating entries ---------- */
function catNote(msg, actionLabel, action){
  const n = $('#catNote'); n.textContent = ''; n.hidden = !msg; if (!msg) return;
  n.append(msg + ' ');
  if (actionLabel) n.append(h('button', {class:'linkbtn', type:'button', onclick:function(){ catNote(''); action(); }}, actionLabel));
}
function openCats(){ if (!ready) return; catNote(''); renderCats(); $('#catDlg').showModal(); }
function renderCats(){
  const box = $('#catBody'); box.textContent = '';
  ['expense', 'income'].forEach(kind => {
    const isExp = kind === 'expense';
    const amtLabel = isExp ? 'Budget / goal' : 'Expected per month';
    box.append(h('h3', null, isExp ? 'Money out' : 'Money in'));
    if (isExp){
      box.append(h('div', {class:'cathead-ext', 'aria-hidden':'true'},
        h('span', null, 'Category'), h('span', null, 'Role'), h('span', null, 'Pin'), h('span', null, amtLabel), h('span')));
    } else {
      box.append(h('div', {class:'cathead', 'aria-hidden':'true'}, h('span', null, 'Category'), h('span', null, amtLabel), h('span')));
    }
    catsOf(kind).forEach(c => {
      const id = c.id;
      const curRole = isExp ? Shell.normRole(c.role) : 'spend';
      const amtAria = (isExp ? (curRole === 'spend' ? 'Monthly budget' : 'Monthly goal') : amtLabel) + ' for ' + c.name;
      const name = h('input', {type:'text', maxlength:40, 'aria-label':'Category name'}); name.value = c.name;
      const amt = h('input', {type:'text', class:'num', inputmode:'decimal', placeholder:'0.00', 'aria-label':amtAria}); amt.value = c.budget ? c.budget.toFixed(2) : '';
      const rem = h('button', {class:'btn small', type:'button', 'aria-label':'Remove ' + c.name, onclick:function(){ removeCat(id); }}, 'Remove');
      let roleSel = null, star = null;
      if (isExp){
        roleSel = h('select', {'aria-label':'Role for ' + c.name},
          h('option', {value:'spend'}, 'Spending'),
          h('option', {value:'save'}, 'Savings / Investing'),
          h('option', {value:'debt'}, 'Debt payoff'));
        roleSel.value = curRole;
        roleSel.addEventListener('change', function(){
          const cur = catById(id); if (!cur) return;
          cur.role = Shell.normRole(roleSel.value);
          amt.setAttribute('aria-label', (cur.role === 'spend' ? 'Monthly budget' : 'Monthly goal') + ' for ' + cur.name);
          save('settings'); renderAll();
        });
        const isPri = Boolean(c.priority);
        star = h('button', {
          class:'star-btn' + (isPri ? ' on' : ''),
          type:'button',
          'aria-pressed': isPri ? 'true' : 'false',
          'aria-label': (isPri ? 'Unpin ' : 'Pin ') + c.name + ' to top of budget',
          title: isPri ? 'Pinned to top of Budget' : 'Pin to top of Budget'
        }, isPri ? '\u2605' : '\u2606');
        star.addEventListener('click', function(){
          const cur = catById(id); if (!cur) return;
          cur.priority = !cur.priority;
          star.classList.toggle('on', cur.priority);
          star.setAttribute('aria-pressed', cur.priority ? 'true' : 'false');
          star.setAttribute('aria-label', (cur.priority ? 'Unpin ' : 'Pin ') + cur.name + ' to top of budget');
          star.title = cur.priority ? 'Pinned to top of Budget' : 'Pin to top of Budget';
          star.textContent = cur.priority ? '\u2605' : '\u2606';
          save('settings'); renderAll();
        });
      }
      name.addEventListener('change', function(){
        const cur = catById(id), v = name.value.trim(); if (!cur) return;
        if (!v){ name.value = cur.name; return; }
        cur.name = v;
        amt.setAttribute('aria-label', (isExp ? (Shell.normRole(cur.role) === 'spend' ? 'Monthly budget' : 'Monthly goal') : amtLabel) + ' for ' + cur.name);
        rem.setAttribute('aria-label', 'Remove ' + cur.name);
        if (roleSel) roleSel.setAttribute('aria-label', 'Role for ' + cur.name);
        if (star) star.setAttribute('aria-label', (cur.priority ? 'Unpin ' : 'Pin ') + cur.name + ' to top of budget');
        save('settings'); renderAll();
      });
      amt.addEventListener('change', function(){
        const cur = catById(id); if (!cur) return;
        const raw = amt.value.trim(), v = raw === '' ? 0 : parseAmount(raw);
        if (!(v >= 0)){ amt.value = cur.budget ? cur.budget.toFixed(2) : ''; catNote('That amount was not a number, so it was left as it was. Use digits, like 400.'); return; }
        cur.budget = v; amt.value = v ? v.toFixed(2) : ''; catNote(''); save('settings'); renderAll();
      });
      if (isExp) box.append(h('div', {class:'catrow-ext'}, name, roleSel, star, amt, rem));
      else box.append(h('div', {class:'catrow'}, name, amt, rem));
    });
    const nn = h('input', {type:'text', maxlength:40, placeholder:'New category name', 'aria-label':'New ' + (isExp ? 'money out' : 'money in') + ' category name'});
    const add = function(){
      const v = nn.value.trim(); if (!v){ nn.focus(); return; }
      if (catsOf(kind).some(c => c.name.toLowerCase() === v.toLowerCase())){ catNote('There is already a category called ' + v + '.'); return; }
      settings.categories.push({id:'c-' + newId(), name:v, kind:kind, budget:0, role:'spend', priority:false});
      catNote(''); save('settings'); renderCats(); renderAll();
    };
    nn.addEventListener('keydown', function(e){ if (e.key === 'Enter'){ e.preventDefault(); add(); } });
    box.append(h('div', {class:'addcat'}, nn, h('button', {class:'btn small', type:'button', onclick:add}, 'Add category')));
  });

  box.append(h('h3', null, 'Repeating entries'));
  if (!settings.recurring.length){
    box.append(h('p', {class:'steps'}, 'None yet. Tick Repeats every month when you add or edit something like rent, a subscription or a retainer, and it will be waiting for you each month.'));
  } else {
    box.append(h('div', {class:'rephead', 'aria-hidden':'true'},
      h('span', null, 'Description'), h('span', null, 'Category'), h('span', null, 'Day'), h('span', null, 'Amount'), h('span')));
    settings.recurring.forEach(r => {
      const id = r.id;
      const rName = h('input', {type:'text', class:'rep-name', maxlength:120, 'aria-label':'Repeating entry description'}); rName.value = r.name || '';
      rName.addEventListener('change', function(){
        const cur = settings.recurring.find(x => x.id === id); if (!cur) return;
        cur.name = rName.value.trim() || 'Repeating entry'; rName.value = cur.name;
        save('settings'); renderAll();
      });
      const rCat = h('select', {'aria-label':'Category for ' + (r.name || 'repeating entry')});
      fillCatSelect(rCat, r.kind === 'income' ? 'income' : 'expense', catById(r.categoryId) ? r.categoryId : '', false);
      rCat.addEventListener('change', function(){
        const cur = settings.recurring.find(x => x.id === id); if (!cur) return;
        cur.categoryId = rCat.value; save('settings'); renderAll();
      });
      const rDay = h('input', {type:'number', min:1, max:31, class:'num', 'aria-label':'Day of month for ' + (r.name || 'repeating entry')}); rDay.value = r.day || 1;
      rDay.addEventListener('change', function(){
        const cur = settings.recurring.find(x => x.id === id); if (!cur) return;
        const d = Math.max(1, Math.min(31, Math.round(+rDay.value) || 1));
        cur.day = d; rDay.value = d; save('settings'); renderAll();
      });
      const rAmt = h('input', {type:'text', class:'num', inputmode:'decimal', 'aria-label':'Amount for ' + (r.name || 'repeating entry')}); rAmt.value = (+r.amount || 0).toFixed(2);
      rAmt.addEventListener('change', function(){
        const cur = settings.recurring.find(x => x.id === id); if (!cur) return;
        const v = parseAmount(rAmt.value);
        if (!(v > 0)){ rAmt.value = (+cur.amount || 0).toFixed(2); catNote('Enter an amount greater than zero for ' + (cur.name || 'repeating entry') + '.'); return; }
        cur.amount = v; rAmt.value = v.toFixed(2); catNote(''); save('settings'); renderAll();
      });
      const stopBtn = h('button', {class:'btn small rep-stop', type:'button', 'aria-label':'Stop repeating ' + (r.name || 'entry'), onclick:function(){ removeRecurring(id); }}, 'Stop');
      box.append(h('div', {class:'repedit'}, rName, rCat, rDay, rAmt, stopBtn));
    });
  }
}
function removeRecurring(id){
  const idx = settings.recurring.findIndex(r => r.id === id); if (idx < 0) return;
  const gone = settings.recurring.splice(idx, 1)[0];
  save('settings'); renderCats(); renderAll();
  catNote('Stopped repeating ' + (gone.name || 'entry') + '.', 'Undo', function(){
    settings.recurring.splice(Math.min(idx, settings.recurring.length), 0, gone);
    save('settings'); renderCats(); renderAll();
  });
}
function removeCat(id){
  const idx = settings.categories.findIndex(c => c.id === id); if (idx < 0) return;
  const gone = settings.categories.splice(idx, 1)[0];
  if (filterCat === gone.kind + '|' + gone.id) filterCat = null;
  save('settings'); renderCats(); renderAll();
  catNote('Removed ' + gone.name + '. Its entries now show as uncategorized.', 'Undo', function(){
    settings.categories.splice(Math.min(idx, settings.categories.length), 0, gone); save('settings'); renderCats(); renderAll();
  });
}
$('#catDlg').addEventListener('close', function(){
  if ($('#editDlg').open && editing){
    const sel = $('#eCat'); sel.dataset.sig = '';
    fillCatSelect(sel, radio('eKind'), sel.value === '__new' ? '' : sel.value, true);
  }
});
$('#catDone').addEventListener('click', function(){ $('#catDlg').close(); });
$('#catClose').addEventListener('click', function(){ $('#catDlg').close(); });

/* ---------- account and data ---------- */
function openAcct(){ if (!ready) return; renderAcct(); $('#acctDlg').showModal(); }
function renderAcct(){
  const box = $('#acctBody'); box.textContent = '';
  const totalCount = allItems().length, monthCount = Object.keys(months).filter(m => months[m].items.length).length;
  box.append(
    h('p', {class:'steps'}, (displayName ? displayName + (accountEmail ? ' (' + accountEmail + ')' : '') : accountEmail) + ' \u00B7 ' + totalCount + (totalCount === 1 ? ' entry' : ' entries') + ' across ' + monthCount + (monthCount === 1 ? ' month.' : ' months.')),
    h('h3', null, 'Backup'),
    h('p', {class:'steps'}, 'Download a CSV copy of every entry in your account.'),
    h('div', {class:'actions', style:'margin-top:0'}, h('button', {class:'btn small', type:'button', onclick:exportCsv}, 'Export CSV')),
    h('h3', null, 'Start over'));
  const zone = h('div', {class:'actions', style:'margin-top:0'});
  const ask = function(){
    zone.textContent = '';
    zone.append(h('span', null, 'This removes every entry, category and budget in your account, and cannot be undone.'),
      h('button', {class:'btn danger', type:'button', onclick:eraseAll}, 'Delete everything'),
      h('button', {class:'btn', type:'button', onclick:renderAcct}, 'Keep my data'));
  };
  zone.append(h('button', {class:'btn danger small', type:'button', onclick:ask}, 'Delete all my data'));
  box.append(zone);
}
async function eraseAll(){
  erasing = true; gen++;
  dirty.clear(); failed.clear();
  while (writing) await new Promise(r => setTimeout(r, 120));
  const res = await settle(sb.from(TABLE).delete().eq('user_id', uid));
  erasing = false;
  $('#acctDlg').close();
  if (res.error){
    ['settings'].concat(Object.keys(months).map(m => 'm-' + m)).forEach(save);
    showToast('Your data could not be deleted. Check your connection, then try again.');
    return;
  }
  books.me = {settings:defaultSettings(), months:{}}; alias(); clearFilters(); gen++;
  const sel = $('#aCat'); sel.textContent = ''; sel.dataset.sig = '';
  renderAll();
  showToast('Deleted everything. You are starting fresh.');
}
$('#acctDone').addEventListener('click', function(){ $('#acctDlg').close(); });
$('#acctClose').addEventListener('click', function(){ $('#acctDlg').close(); });

/* ---------- import ---------- */
function csvSplit(line){
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++){
    const ch = line[i];
    if (q){ if (ch === '"'){ if (line[i + 1] === '"'){ cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === ','){ out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur); return out;
}
function parseDate(str){
  const t = String(str || '').trim(); let m;
  const mk = (y, mo, d) => (mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && y > 1900 && y < 2200 && d <= new Date(y, mo, 0).getDate()) ? y + '-' + pad(mo) + '-' + pad(d) : null;
  if ((m = /^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})$/.exec(t))) return mk(+m[1], +m[2], +m[3]);
  if ((m = /^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2}|\d{4})$/.exec(t))) return mk(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[1], +m[2]);
  if ((m = /^(\d{1,2})[-\/](\d{1,2})$/.exec(t))) return mk(+view.slice(0, 4), +m[1], +m[2]);
  if (/[a-z]/i.test(t)){ const d = new Date(t); if (!isNaN(d)) return ymd(d); }
  return null;
}
let parsed = null;
function checkImport(){
  const text = $('#impText').value, pv = $('#impPreview'), go = $('#impGo');
  parsed = null; go.disabled = true; go.textContent = 'Import entries'; pv.textContent = '';
  const lines = text.split(/\r?\n/).filter(l => l.trim());
  if (!lines.length) return;
  let rows = lines.map(l => (l.indexOf('\t') >= 0 ? l.split('\t') : csvSplit(l)).map(c => c.trim()));
  let col = {date:0, note:1, cat:2, amt:3, type:4}, firstRow = 1;
  if (!parseDate(rows[0][0]) && rows[0].some(c => /date|amount|categ|descr/i.test(c))){
    const hd = rows[0].map(c => c.toLowerCase()), find = re => hd.findIndex(c => re.test(c));
    const d = find(/date|when/), a = find(/amount|cost|price|total|value|spent/);
    if (d >= 0 && a >= 0) col = {date:d, amt:a, note:find(/desc|note|item|name|memo|what|payee|vendor/), cat:find(/categ/), type:find(/type|kind/)};
    rows = rows.slice(1); firstRow = 2;
  }
  const good = [], bad = [];
  rows.forEach((r, i) => {
    const date = parseDate(r[col.date]), amt = parseAmount(r[col.amt]);
    if (!date || !isFinite(amt) || amt === 0){ bad.push(i + firstRow); return; }
    good.push({date:date, amt:amt, note:col.note >= 0 ? (r[col.note] || '') : '', cat:col.cat >= 0 ? (r[col.cat] || '') : '', type:col.type >= 0 ? (r[col.type] || '') : ''});
  });
  if (!good.length){ pv.textContent = 'None of those rows could be read. Check that the first column is a date and the fourth is an amount.'; return; }
  const mixed = good.some(g => g.amt < 0) && good.some(g => g.amt > 0);
  const newCats = [];
  good.forEach(g => {
    const existing = g.cat ? settings.categories.find(c => c.name.toLowerCase() === g.cat.toLowerCase()) : null;
    if (/inc|earn|deposit|credit|\bin\b/i.test(g.type)) g.kind = 'income';
    else if (/exp|spen|debit|\bout\b/i.test(g.type)) g.kind = 'expense';
    else if (existing) g.kind = existing.kind;
    else if (mixed) g.kind = g.amt > 0 ? 'income' : 'expense';
    else g.kind = 'expense';
    g.amt = Math.abs(g.amt);
    if (g.cat && !(existing && existing.kind === g.kind)){
      const k = g.kind + '|' + g.cat.toLowerCase();
      if (!newCats.some(n => n.k === k)) newCats.push({k:k, name:g.cat, kind:g.kind});
    }
  });
  parsed = {rows:good, newCats:newCats};
  const out = good.filter(g => g.kind === 'expense').length, inn = good.length - out;
  let msg = 'Found ' + good.length + (good.length === 1 ? ' row: ' : ' rows: ') + out + ' money out, ' + inn + ' money in.';
  if (newCats.length) msg += ' New categories: ' + newCats.map(n => n.name).join(', ') + '.';
  if (bad.length) msg += ' Could not read row' + (bad.length > 1 ? 's ' : ' ') + bad.slice(0, 12).join(', ') + (bad.length > 12 ? ' and more' : '') + ', so ' + (bad.length > 1 ? 'they' : 'it') + ' will be skipped. Check the date and amount.';
  pv.textContent = msg;
  go.disabled = false; go.textContent = 'Import ' + good.length + (good.length === 1 ? ' entry' : ' entries');
}
function doImport(){
  if (!parsed || !ready) return;
  const touched = new Set();
  parsed.newCats.forEach(n => { n.id = 'c-' + newId(); settings.categories.push({id:n.id, name:n.name, kind:n.kind, budget:0, role:'spend', priority:false}); });
  parsed.rows.forEach(g => {
    const c = g.cat ? settings.categories.find(x => x.kind === g.kind && x.name.toLowerCase() === g.cat.toLowerCase()) : null;
    const ym = monthOf(g.date);
    ensureMonth(ym).items.push({id:newId(), date:g.date, amount:g.amt, kind:g.kind, categoryId:c ? c.id : '', note:g.note});
    touched.add(ym);
  });
  if (parsed.newCats.length) save('settings');
  touched.forEach(ym => save('m-' + ym));
  const n = parsed.rows.length, latest = Array.from(touched).sort().pop();
  parsed = null; $('#impText').value = ''; checkImport();
  $('#impDlg').close(); renderAll();
  if (!touched.has(view)) showToast('Imported ' + n + (n === 1 ? ' entry.' : ' entries.'), 'Show ' + longMonth(latest), function(){ setView(latest); });
  else showToast('Imported ' + n + (n === 1 ? ' entry.' : ' entries.'));
}
let impTimer = null;
$('#impText').addEventListener('input', function(){ clearTimeout(impTimer); impTimer = setTimeout(checkImport, 250); });
$('#openImp').addEventListener('click', function(){ if (!ready) return; checkImport(); $('#impDlg').showModal(); });
$('#impCancel').addEventListener('click', function(){ $('#impDlg').close(); });
$('#impClose').addEventListener('click', function(){ $('#impDlg').close(); });
$('#impGo').addEventListener('click', doImport);

/* ---------- export ---------- */
function exportCsv(){
  if (!ready) return;
  const esc = v => { const t = String(v); return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t; };
  const rows = [['Date', 'Description', 'Category', 'Type', 'Amount']];
  allItems().sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0).forEach(it => rows.push([it.date, it.note, catLabel(it), it.kind === 'income' ? 'Income' : 'Expense', it.amount.toFixed(2)]));
  if (rows.length === 1){ showToast('There are no entries to export yet.'); return; }
  const url = URL.createObjectURL(new Blob([rows.map(r => r.map(esc).join(',')).join('\n')], {type:'text/csv'}));
  const a = h('a', {href:url, download:'budget-entries.csv'});
  document.body.append(a); a.click(); a.remove();
  setTimeout(function(){ URL.revokeObjectURL(url); }, 4000);
  showToast('Exported budget-entries.csv');
}
$('#doExport').addEventListener('click', exportCsv);

window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function(){ if (ready) renderTrend(); });
window.addEventListener('ledger:theme', function(){ if (ready) renderTrend(); });

Shell.start({
  page:'home', onEnter:onEnter, onLeave:onLeave,
  onName:function(name){ displayName = name; if (ready) renderHero(); },
  onCategories:openCats,
  onAccount:openAcct,
  hasUnsaved:function(){ return !!(writing || dirty.size || failed.size); }
});
})();
