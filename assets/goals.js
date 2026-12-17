/* Budget ledger: the Goals & Debt Planner page.
   Tracks savings/investment accounts with month-end check-ins and models debt payoff
   (Snowball, Avalanche, Custom, Roll freed cash vs. Keep in pocket).
   Writes ONLY to the signed-in user's own 'goals' document; partner and Combined views
   are strictly read-only with live in-memory what-if sliders. */
(function(){
'use strict';

const Shell = window.Shell;
const sb = Shell ? Shell.sb : null;
const $ = Shell ? Shell.$ : (q, r) => (r || document).querySelector(q);
const h = Shell ? Shell.h : null;
const s = Shell ? Shell.s : null;
const settle = Shell ? Shell.settle : (q => Promise.resolve(q).then(r => r || {}, e => ({error:e})));

/* ---------- dates and money ---------- */
const pad = n => String(n).padStart(2, '0');
const thisMonth = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1); };
function shiftMonth(ym, delta){
  let y = +ym.slice(0, 4), m = +ym.slice(5, 7) + delta;
  while (m < 1){ m += 12; y--; }
  while (m > 12){ m -= 12; y++; }
  return y + '-' + pad(m);
}
const monthName = (ym, o) => new Date(+ym.slice(0, 4), +ym.slice(5, 7) - 1, 1).toLocaleDateString('en-US', o || {month:'long'});
const shortMonth = ym => monthName(ym, {month:'short'});
const shortMonthYear = ym => shortMonth(ym) + ' ' + ym.slice(0, 4);
const longMonth = ym => monthName(ym, {month:'long', year:'numeric'});
const fmt = new Intl.NumberFormat('en-US', {style:'currency', currency:'USD'});
const fmtWhole = new Intl.NumberFormat('en-US', {style:'currency', currency:'USD', maximumFractionDigits:0});
const money = cents => fmt.format((cents || 0) / 100);
const moneyWhole = cents => fmtWhole.format(Math.round((cents || 0) / 100));
const toCents = d => Math.round((+d || 0) * 100);
const clone = o => JSON.parse(JSON.stringify(o));
const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function compact(d){
  const f = (v, u) => '$' + (Math.round(v * 10) / 10).toString() + u;
  if (d >= 1e6) return f(d / 1e6, 'M');
  if (d >= 1000) return f(d / 1000, 'K');
  return '$' + (Number.isInteger(d) ? d : Math.round(d));
}
function niceScale(top){
  if (!(top > 0)) return {max:100, step:25};
  const pow = Math.pow(10, Math.floor(Math.log10(top / 5)));
  const step = [1, 2, 2.5, 5, 10].map(k => k * pow).find(st => top / st <= 5) || (10 * pow);
  return {max:Math.ceil(top / step - 1e-9) * step, step:step};
}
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
function parseApr(str){
  let t = String(str == null ? '' : str).trim().replace(/%/g, '');
  if (!t) return 0;
  if (/^[-\u2212]/.test(t)) return NaN;
  t = t.replace(/[^0-9.]/g, '');
  if (!t || t.split('.').length > 2) return NaN;
  const n = parseFloat(t);
  if (!isFinite(n) || n < 0 || n > 100) return NaN;
  return Math.round(n * 1000) / 1000;
}
let idSeq = 0;
const newId = pfx => pfx + '-' + Date.now().toString(36) + (idSeq++ % 1296).toString(36).padStart(2, '0') + Math.random().toString(36).slice(2, 5);
const fmtMonths = n => {
  if (n <= 0) return '0 mo';
  const y = Math.floor(n / 12), m = n % 12;
  if (!y) return m + (m === 1 ? ' mo' : ' mos');
  if (!m) return y + (y === 1 ? ' yr' : ' yrs');
  return y + ' yr ' + m + ' mo';
};

/* ---------- deterministic debt payoff engine ---------- */
const MAX_MONTHS = 600;

function sortPriority(list, strategy){
  return list.slice().sort(function(a, b){
    if (strategy === 'snowball'){
      return (a.bal - b.bal) || (b.apr - a.apr) || (a.idx - b.idx);
    }
    // Both 'avalanche' and 'custom' cascade extra/rolled funds to highest APR first, then lowest balance.
    return (b.apr - a.apr) || (a.bal - b.bal) || (a.idx - b.idx);
  });
}

function simulatePayoff(rawDebts, opts){
  opts = opts || {};
  const strategy = opts.strategy === 'avalanche' || opts.strategy === 'custom' ? opts.strategy : 'snowball';
  const extraCents = Math.max(0, toCents(opts.extraMonthly || 0));
  const rollFreed = opts.rollFreed !== false;
  const customMap = (opts.customPayments && typeof opts.customPayments === 'object') ? opts.customPayments : {};
  const startYm = /^\d{4}-\d{2}$/.test(opts.startYm || '') ? opts.startYm : thisMonth();

  const debts = (Array.isArray(rawDebts) ? rawDebts : []).map(function(d, idx){
    const startBal = Math.max(0, toCents(d.balance));
    const apr = isFinite(+d.apr) && +d.apr > 0 ? +d.apr : 0;
    const minPay = Math.max(0, toCents(d.minPayment));
    const rawCustom = strategy === 'custom' && customMap[d.id] != null ? toCents(customMap[d.id]) : minPay;
    const basePay = strategy === 'custom' ? Math.max(minPay, rawCustom) : minPay;
    return {
      idx:idx,
      id:String(d.id || ('d-' + idx)),
      name:String(d.name || 'Debt'),
      owner:d.owner ? String(d.owner) : '',
      apr:apr,
      startBal:startBal,
      bal:startBal,
      minPay:minPay,
      basePay:basePay,
      month1Pay:0,
      month1Interest:0,
      totalInterest:0,
      totalPaid:0,
      paidMonth:startBal === 0 ? 0 : null,
      paidYm:startBal === 0 ? startYm : null,
      underInterest:false
    };
  });

  const activeInit = debts.filter(d => d.startBal > 0);
  const startTotalCents = activeInit.reduce((a, d) => a + d.startBal, 0);
  const minTotalCents = activeInit.reduce((a, d) => a + d.minPay, 0);
  const baseTotalCents = activeInit.reduce((a, d) => a + d.basePay, 0);
  const startingMonthlyCents = baseTotalCents + (activeInit.length ? extraCents : 0);

  const curve = [{month:0, ym:startYm, totalBalanceCents:startTotalCents, monthPaidCents:0, freedCashCents:0, paidOffNames:[]}];
  const milestones = [];

  if (!activeInit.length){
    return {
      strategy:strategy,
      rollFreed:rollFreed,
      extraCents:extraCents,
      startYm:startYm,
      startTotalCents:0,
      minTotalCents:0,
      startingMonthlyCents:0,
      months:0,
      debtFreeYm:startYm,
      totalInterestCents:0,
      totalPaidCents:0,
      capped:false,
      stalled:false,
      freedAt12Cents:0,
      debts:debts,
      curve:curve,
      milestones:milestones
    };
  }

  let totalInterestCents = 0;
  let totalPaidCents = 0;
  let rolledPoolCents = 0;
  let cumulativeFreedCents = 0;
  let m = 0;

  while (m < MAX_MONTHS){
    const active = debts.filter(d => d.bal > 0);
    if (!active.length) break;
    m++;
    const ym = shiftMonth(startYm, m);

    // 1. Accrue monthly interest
    active.forEach(function(d){
      const interest = d.apr > 0 ? Math.round(d.bal * (d.apr / 100) / 12) : 0;
      if (m === 1) d.month1Interest = interest;
      // Guard against runaway overflow on severe negative amortization
      if (d.bal + interest <= 1e12){
        d.bal += interest;
        d.totalInterest += interest;
        totalInterestCents += interest;
      }
    });

    // 2. Apply scheduled base payments to each active debt
    let monthPaidCents = 0;
    let leftoverCents = 0;
    const paidThisMonth = new Map();
    const clearedOrder = [];
    const recordCleared = function(d){
      if (d.bal === 0 && clearedOrder.indexOf(d) < 0) clearedOrder.push(d);
    };

    active.forEach(function(d){
      const pay = Math.min(d.bal, d.basePay);
      d.bal -= pay;
      d.totalPaid += pay;
      monthPaidCents += pay;
      totalPaidCents += pay;
      paidThisMonth.set(d.id, pay);
      recordCleared(d);
      if (rollFreed && d.basePay > pay){
        leftoverCents += (d.basePay - pay);
      }
    });

    // 3. Apply cascade pool (extra + rolled payments + same-month finishing leftover)
    let pool = extraCents + (rollFreed ? rolledPoolCents : 0) + leftoverCents;
    if (pool > 0){
      const ordered = sortPriority(active.filter(d => d.bal > 0), strategy);
      for (let i = 0; i < ordered.length && pool > 0; i++){
        const d = ordered[i];
        const add = Math.min(d.bal, pool);
        d.bal -= add;
        d.totalPaid += add;
        monthPaidCents += add;
        totalPaidCents += add;
        paidThisMonth.set(d.id, (paidThisMonth.get(d.id) || 0) + add);
        recordCleared(d);
        pool -= add;
      }
    }

    if (m === 1){
      active.forEach(function(d){
        d.month1Pay = paidThisMonth.get(d.id) || 0;
        if (d.apr > 0 && d.month1Pay <= d.month1Interest && d.bal > 0){
          d.underInterest = true;
        }
      });
    }

    // 4. Record debts cleared this month in exact payoff order
    const paidOffNames = [];
    if (clearedOrder.length){
      const remainingAfter = sortPriority(active.filter(d => d.bal > 0), strategy);
      const nextRemaining = remainingAfter.length ? remainingAfter[0].name : null;
      clearedOrder.forEach(function(d, idx){
        d.paidMonth = m;
        d.paidYm = ym;
        const freed = d.basePay;
        if (rollFreed) rolledPoolCents += freed;
        cumulativeFreedCents += freed;
        paidOffNames.push(d.name);
        const isLastCleared = idx === clearedOrder.length - 1;
        const isFinal = !nextRemaining && isLastCleared;
        const nextTarget = nextRemaining || (!isLastCleared ? clearedOrder[idx + 1].name : null);
        milestones.push({
          month:m,
          ym:ym,
          debtId:d.id,
          debtName:d.name,
          owner:d.owner,
          freedCents:freed,
          cumulativeFreedCents:cumulativeFreedCents,
          rolled:rollFreed,
          nextTarget:nextTarget,
          isFinal:isFinal,
          finalTotalFreedCents:isFinal ? startingMonthlyCents : 0,
          interestCents:d.totalInterest
        });
      });
    }

    const totalRemaining = debts.reduce((a, d) => a + d.bal, 0);
    curve.push({
      month:m,
      ym:ym,
      totalBalanceCents:totalRemaining,
      monthPaidCents:monthPaidCents,
      freedCashCents:rollFreed ? (totalRemaining === 0 ? startingMonthlyCents : 0) : cumulativeFreedCents,
      paidOffNames:paidOffNames
    });
  }

  const remainingEnd = debts.reduce((a, d) => a + d.bal, 0);
  const capped = remainingEnd > 0;
  const freedAt12Cents = milestones
    .filter(ms => ms.month <= 12)
    .reduce((a, ms) => a + ms.freedCents, 0);

  return {
    strategy:strategy,
    rollFreed:rollFreed,
    extraCents:extraCents,
    startYm:startYm,
    startTotalCents:startTotalCents,
    minTotalCents:minTotalCents,
    startingMonthlyCents:startingMonthlyCents,
    months:m,
    debtFreeYm:capped ? null : shiftMonth(startYm, m),
    totalInterestCents:totalInterestCents,
    totalPaidCents:totalPaidCents,
    capped:capped,
    stalled:capped && remainingEnd >= startTotalCents,
    freedAt12Cents:freedAt12Cents,
    debts:debts,
    curve:curve,
    milestones:milestones
  };
}

// Expose pure math engine for verification and console debugging.
window.GoalsMath = {simulatePayoff:simulatePayoff};

// If loaded in a non-DOM environment (e.g. Node unit tests), stop before binding DOM/Shell.
if (typeof document === 'undefined' || !Shell) return;

/* ---------- page state ---------- */
const ALL_ID = '__all__';
const TABLE = 'ledger_docs';
const TYPE_LABELS = {savings:'Savings', investment:'Investment', retirement:'Retirement', other:'Other'};

let me = null, myName = '', people = [], who = null;
let activeView = 'savings'; // 'savings' | 'debt'
let chartRange = 6;         // 6 | 12
let cache = {}, loading = {}, failedFor = null, lastWidth = 0;

// Persistence queue (owner-only)
let dirty = false, writing = false, saveFailed = false;

// Editing dialog state
let editAcctId = null, editDebtId = null, editingSavingsGoal = false;

// Ephemeral in-memory what-if simulator state (reset on tab switch or Reset button)
let sim = {strategy:'snowball', extraMonthly:0, rollFreed:true, customPayments:{}};
// Live DOM refs for smooth slider updates without tearing down active <input type="range">
let liveDebtRefs = null;

function resetWhatIf(){
  sim = {strategy:'snowball', extraMonthly:0, rollFreed:true, customPayments:{}};
}
function isWhatIfModified(){
  return sim.strategy !== 'snowball' || sim.extraMonthly > 0 || !sim.rollFreed;
}
const isOwn = () => Boolean(me && who === me.id);
const tabList = () => people.length >= 2 ? people.concat([{user_id:ALL_ID, name:'Combined'}]) : people;
const person = () => tabList().find(p => p.user_id === who) || {name:''};

/* ---------- data parsing & fetching ---------- */
function parse(rows){
  const normCats = list => (Array.isArray(list) ? list : []).filter(c => c && c.id && c.name).map(c => ({
    id:String(c.id),
    name:String(c.name),
    kind:c.kind === 'income' ? 'income' : 'expense',
    budget:+c.budget > 0 ? Math.round(+c.budget * 100) : 0,
    role:Shell.normRole(c.role),
    priority:!!c.priority
  }));
  const p = {
    goals:Shell.normGoals(null),
    cats:normCats(Shell.starterSettings().categories),
    months:{},
    at:Date.now()
  };
  rows.forEach(function(r){
    const b = (r && r.body) || {};
    if (r.key === 'goals'){
      p.goals = Shell.normGoals(b);
    } else if (r.key === 'settings'){
      p.cats = normCats(b.categories);
    } else if (/^m-\d{4}-\d{2}$/.test(r.key)){
      p.months[r.key.slice(2)] = (Array.isArray(b.items) ? b.items : [])
        .filter(i => i && isFinite(+i.amount))
        .map(i => ({
          amount:Math.round(+i.amount * 100),
          kind:i.kind === 'income' ? 'income' : 'expense',
          cat:String(i.categoryId || ''),
          date:typeof i.date === 'string' ? i.date : '',
          note:i.note ? String(i.note) : ''
        }));
    }
  });
  return p;
}

function buildCombined(){
  let monthlySavingsTarget = 0;
  const accounts = [], debts = [], cats = [], months = {};
  people.forEach(function(member){
    const p = cache[member.user_id];
    if (!p) return;
    monthlySavingsTarget += (p.goals.monthlySavingsTarget || 0);
    p.goals.accounts.forEach(function(a){
      accounts.push({
        id:member.user_id + ':' + a.id,
        name:a.name,
        type:a.type,
        target:a.target,
        balances:clone(a.balances),
        owner:member.name,
        ownerId:member.user_id
      });
    });
    p.goals.debts.forEach(function(d){
      debts.push({
        id:member.user_id + ':' + d.id,
        name:d.name,
        balance:d.balance,
        apr:d.apr,
        minPayment:d.minPayment,
        balances:clone(d.balances),
        owner:member.name,
        ownerId:member.user_id
      });
    });
    const localMap = {};
    p.cats.forEach(function(c){
      const cid = member.user_id + ':' + c.id;
      localMap[c.id] = cid;
      cats.push({id:cid, name:c.name, kind:c.kind, budget:c.budget, role:c.role, priority:c.priority});
    });
    Object.keys(p.months).forEach(function(ym){
      if (!months[ym]) months[ym] = [];
      p.months[ym].forEach(function(it){
        months[ym].push({
          amount:it.amount,
          kind:it.kind,
          cat:localMap[it.cat] || '',
          date:it.date,
          note:it.note,
          owner:member.name
        });
      });
    });
  });
  return {
    goals:{
      monthlySavingsTarget:Math.round(monthlySavingsTarget * 100) / 100,
      accounts:accounts,
      debts:debts
    },
    cats:cats,
    months:months,
    at:Date.now(),
    combined:true
  };
}

function ledgerContributions(p, ym){
  const roles = {};
  let hasSaveCat = false, hasDebtCat = false;
  (p.cats || []).forEach(function(c){
    if (c.kind === 'expense'){
      roles[c.id] = c.role;
      if (c.role === 'save') hasSaveCat = true;
      if (c.role === 'debt') hasDebtCat = true;
    }
  });
  let saveCents = 0, debtCents = 0;
  (p.months[ym] || []).forEach(function(it){
    if (it.kind !== 'expense') return;
    const r = roles[it.cat];
    if (r === 'save') saveCents += it.amount;
    else if (r === 'debt') debtCents += it.amount;
  });
  return {saveCents:saveCents, debtCents:debtCents, hasSaveCat:hasSaveCat, hasDebtCat:hasDebtCat};
}

async function fetchPerson(id, quiet){
  const forMe = me;
  if (!forMe) return false;
  loading[id] = true;
  if (failedFor === id) failedFor = null;
  if (!quiet && who === id) paint();
  const q = id === forMe.id
    ? sb.from(TABLE).select('key,body').eq('user_id', id)
    : sb.rpc('ledger_read', {target:id});
  const res = await settle(q);
  if (me !== forMe) return false;
  delete loading[id];
  if (res.error || !Array.isArray(res.data)){
    if (!cache[id]) failedFor = id;
    if (!quiet && who === id) paint();
    return false;
  }
  cache[id] = parse(res.data);
  if (!quiet && who === id) paint();
  return true;
}

async function fetchAll(){
  const forMe = me;
  if (!forMe) return;
  loading[ALL_ID] = true;
  if (failedFor === ALL_ID) failedFor = null;
  if (who === ALL_ID) paint();
  const res = await settle(sb.rpc('ledger_read_all'));
  if (me !== forMe) return;
  if (!res.error && Array.isArray(res.data)){
    const grouped = {};
    res.data.forEach(function(r){
      if (!r || !r.user_id) return;
      const uid = String(r.user_id);
      if (!grouped[uid]) grouped[uid] = [];
      grouped[uid].push({key:r.key, body:r.body});
    });
    people.forEach(function(p){
      // Never overwrite local unsaved edits for the signed-in user.
      if (p.user_id === forMe.id && (dirty || writing || saveFailed) && cache[forMe.id]) return;
      cache[p.user_id] = parse(grouped[p.user_id] || []);
    });
    cache[ALL_ID] = buildCombined();
    delete loading[ALL_ID];
    if (who === ALL_ID) paint();
    return;
  }
  // Fallback if ledger_read_all is unavailable: fetch each member individually.
  const results = await Promise.all(people.map(function(p){
    if (p.user_id === forMe.id && (dirty || writing || saveFailed) && cache[forMe.id]) return Promise.resolve(true);
    return fetchPerson(p.user_id, true);
  }));
  if (me !== forMe) return;
  delete loading[ALL_ID];
  if (results.some(Boolean)) cache[ALL_ID] = buildCombined();
  else if (!cache[ALL_ID]) failedFor = ALL_ID;
  if (who === ALL_ID) paint();
}

/* ---------- saving (strictly owner-only) ---------- */
function paintStatus(){
  const el = $('#gStatus');
  if (!el) return;
  el.textContent = '';
  if (!me) return;
  if (!isOwn()){
    el.textContent = 'Read-only preview';
    return;
  }
  if (saveFailed){
    el.append(
      h('span', {class:'bad'}, 'Not saved.'),
      ' ',
      h('button', {class:'linkbtn', type:'button', onclick:retrySave}, 'Save again')
    );
  } else if (writing || dirty){
    el.textContent = 'Saving\u2026';
  } else if (cache[me.id]){
    el.textContent = 'Saved';
  }
}

function saveGoals(){
  // Strict owner-only write guard: never persist when viewing a partner or Combined tab.
  if (!isOwn() || !me || !cache[me.id]) return;
  cache[me.id].goals = Shell.normGoals(cache[me.id].goals);
  delete cache[ALL_ID];
  saveFailed = false;
  dirty = true;
  pumpSave();
}

function pumpSave(){
  if (writing || !dirty || !me || !cache[me.id]){ paintStatus(); return; }
  dirty = false;
  writing = true;
  paintStatus();
  writeGoals(0);
}

function writeGoals(tries){
  const forMe = me;
  if (!forMe || !cache[forMe.id]){ writing = false; paintStatus(); return; }
  const payload = Shell.normGoals(clone(cache[forMe.id].goals));
  let q;
  try {
    q = sb.from(TABLE).upsert(
      {user_id:forMe.id, key:'goals', body:payload, updated_at:new Date().toISOString()},
      {onConflict:'user_id,key'}
    );
  } catch (e) {
    q = {error:e};
  }
  settle(q).then(function(res){
    if (me !== forMe) return;
    if (!res.error){
      writing = false;
      saveFailed = false;
      pumpSave();
      return;
    }
    const st = res.status || 0;
    if (tries < 1 && (!st || st >= 500 || st === 408 || st === 429)){
      setTimeout(function(){ if (me === forMe) writeGoals(tries + 1); }, 700 + Math.random() * 800);
      return;
    }
    writing = false;
    saveFailed = true;
    paintStatus();
  });
}

function retrySave(){
  if (!isOwn() || !me || !cache[me.id]) return;
  saveFailed = false;
  dirty = true;
  pumpSave();
}

/* ---------- tooltip ---------- */
const tip = $('#tip');
function hideTip(){ if (tip) tip.hidden = true; }
function showTip(title, rows, x, y){
  if (!tip) return;
  tip.textContent = '';
  tip.append(h('div', {class:'tt'}, title));
  rows.forEach(function(r){
    const key = h('i');
    if (r.color) key.style.background = r.color;
    else key.style.visibility = 'hidden';
    tip.append(h('div', {class:'tr'}, key, h('b', null, r.value), h('span', null, r.label)));
  });
  tip.hidden = false;
  const b = tip.getBoundingClientRect();
  let L = x + 14, T = y - b.height - 12;
  if (L + b.width > innerWidth - 8) L = x - b.width - 14;
  if (L < 8) L = 8;
  if (T < 8) T = y + 18;
  tip.style.left = L + 'px';
  tip.style.top = T + 'px';
}
function bindTip(el, title, rowsFn){
  const at = e => showTip(title, rowsFn(), e.clientX, e.clientY);
  el.addEventListener('pointerenter', at);
  el.addEventListener('pointermove', at);
  el.addEventListener('pointerleave', hideTip);
  el.addEventListener('focus', function(){
    const r = el.getBoundingClientRect();
    showTip(title, rowsFn(), r.left + r.width / 2, r.top + 24);
  });
  el.addEventListener('blur', hideTip);
}

/* ---------- UI micro-helpers ---------- */
const swatch = (color, line) => { const i = h('i', {class:line ? 'line' : null}); i.style.background = color; return i; };
function legend(){
  const l = h('div', {class:'legend'});
  for (let i = 0; i < arguments.length; i++){
    if (arguments[i]) l.append(h('span', null, swatch(arguments[i][0], arguments[i][2]), arguments[i][1]));
  }
  return l;
}
function tile(label, value){
  const t = h('div', {class:'kpi'}, h('div', {class:'lab'}, label), h('div', {class:'val'}, value));
  for (let i = 2; i < arguments.length; i++) if (arguments[i]) t.append(arguments[i]);
  return t;
}
function sheet(title){
  const sec = h('section', {class:'sheet'}, typeof title === 'string' ? h('h2', null, title) : title);
  for (let i = 1; i < arguments.length; i++) if (arguments[i]) sec.append(arguments[i]);
  return sec;
}

/* ---------- account balance snapshot helpers ---------- */
function sortedMonths(balances){
  return Object.keys(balances || {}).filter(k => /^\d{4}-\d{2}$/.test(k)).sort();
}
function latestSnapshot(balances){
  const ks = sortedMonths(balances);
  if (!ks.length) return {ym:null, val:0};
  const ym = ks[ks.length - 1];
  return {ym:ym, val:+balances[ym] || 0};
}
function prevSnapshot(balances, beforeYm){
  if (!beforeYm) return null;
  const ks = sortedMonths(balances).filter(k => k < beforeYm);
  if (!ks.length) return null;
  const ym = ks[ks.length - 1];
  return {ym:ym, val:+balances[ym] || 0};
}
function balanceAt(balances, ym){
  const ks = sortedMonths(balances);
  if (!ks.length) return {val:0, recorded:false, hasData:false};
  if (Object.prototype.hasOwnProperty.call(balances, ym)){
    return {val:+balances[ym] || 0, recorded:true, hasData:true};
  }
  let best = null;
  for (let i = 0; i < ks.length; i++){
    if (ks[i] <= ym) best = ks[i];
    else break;
  }
  if (!best) return {val:0, recorded:false, hasData:false};
  return {val:+balances[best] || 0, recorded:false, hasData:true};
}

/* ---------- SVG charts ---------- */
function drawPortfolioChart(box, accounts, months){
  box.textContent = '';
  const W = Math.max(240, Math.floor(box.clientWidth || 640));
  const H = 240;
  const mL = 52, mR = 14, mT = 18, mB = 36;
  const pw = W - mL - mR, ph = H - mT - mB, y0 = mT + ph;
  const n = months.length;

  const series = months.map(function(ym){
    let total = 0, anyRecorded = false, anyData = false;
    const breakdown = [];
    accounts.forEach(function(a){
      const b = balanceAt(a.balances, ym);
      if (b.hasData){
        anyData = true;
        if (b.recorded) anyRecorded = true;
        const c = toCents(b.val);
        total += c;
        if (c > 0) breakdown.push({name:a.name, owner:a.owner || '', cents:c});
      }
    });
    breakdown.sort((a, b) => b.cents - a.cents);
    return {ym:ym, totalCents:total, anyRecorded:anyRecorded, anyData:anyData, breakdown:breakdown};
  });

  const maxCents = Math.max.apply(null, series.map(pt => pt.totalCents).concat([0]));
  const sc = niceScale(maxCents / 100);
  const y = c => y0 - (c / 100) / sc.max * ph;
  const x = i => n > 1 ? mL + (i / (n - 1)) * pw : mL + pw / 2;
  const band = pw / Math.max(1, n);

  const cIn = css('--c-in') || '#1F8A5B';
  const cSheet = css('--sheet') || '#FAFCF7';
  const svg = s('svg', {viewBox:'0 0 ' + W + ' ' + H, role:'group', 'aria-label':'Portfolio balance over the last ' + n + ' months'});

  // Grid & Y labels
  for (let t = sc.step; t <= sc.max + 1e-9; t += sc.step){
    const yy = Math.round(y(t * 100)) + 0.5;
    svg.append(
      s('line', {x1:mL, x2:W - mR, y1:yy, y2:yy, class:'grid'}),
      s('text', {x:mL - 8, y:yy + 4, 'text-anchor':'end'}, compact(t))
    );
  }
  svg.append(
    s('text', {x:mL - 8, y:y0 + 4, 'text-anchor':'end'}, '$0'),
    s('line', {x1:mL, x2:W - mR, y1:y0 + 0.5, y2:y0 + 0.5, class:'axis'})
  );

  // Area + Line path
  if (maxCents > 0){
    const pts = series.map((pt, i) => [x(i), y(pt.totalCents)]);
    const lineD = pts.map((p, i) => (i === 0 ? 'M' : 'L') + p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ');
    const areaD = lineD + ' L' + pts[pts.length - 1][0].toFixed(1) + ',' + y0.toFixed(1) + ' L' + pts[0][0].toFixed(1) + ',' + y0.toFixed(1) + ' Z';
    svg.append(
      s('path', {d:areaD, fill:cIn, 'fill-opacity':'0.14'}),
      s('path', {d:lineD, fill:'none', stroke:cIn, 'stroke-width':'2.5', 'stroke-linejoin':'round', 'stroke-linecap':'round'})
    );
    pts.forEach(function(p, i){
      if (series[i].anyData){
        svg.append(s('circle', {
          cx:p[0].toFixed(1),
          cy:p[1].toFixed(1),
          r:series[i].anyRecorded ? 4 : 2.5,
          fill:series[i].anyRecorded ? cIn : cSheet,
          stroke:cIn,
          'stroke-width':2
        }));
      }
    });
  }

  // Hover bands & X labels
  series.forEach(function(pt, i){
    const cx = x(i);
    const rx = n > 1 ? Math.max(mL, cx - band / 2) : mL;
    const rw = n > 1 ? Math.min(W - mR - rx, (i === 0 || i === n - 1 ? band / 2 : band)) : pw;
    const hit = s('rect', {
      x:rx, y:mT, width:Math.max(8, rw), height:ph + 8, class:'hit', tabindex:0,
      'aria-label':longMonth(pt.ym) + ': ' + money(pt.totalCents)
    });
    bindTip(hit, longMonth(pt.ym), function(){
      const rows = [{color:cIn, value:money(pt.totalCents), label:pt.anyRecorded ? 'total portfolio' : (pt.anyData ? 'carried forward' : 'no snapshot')}];
      if (i > 0 && series[i - 1].anyData && pt.anyData){
        const diff = pt.totalCents - series[i - 1].totalCents;
        rows.push({value:(diff >= 0 ? '+' : '\u2212') + money(Math.abs(diff)), label:'vs. ' + shortMonth(series[i - 1].ym)});
      }
      pt.breakdown.slice(0, 3).forEach(function(b){
        rows.push({value:money(b.cents), label:b.owner ? b.name + ' (' + b.owner + ')' : b.name});
      });
      return rows;
    });
    svg.append(hit);

    if (band >= 34 || i === 0 || i === n - 1 || (n - 1 - i) % 2 === 0){
      svg.append(s('text', {x:cx, y:y0 + 16, 'text-anchor':'middle', class:i === n - 1 ? 'on' : null}, shortMonth(pt.ym)));
      if (i === 0 || pt.ym.slice(5) === '01'){
        svg.append(s('text', {x:cx, y:y0 + 30, 'text-anchor':'middle'}, pt.ym.slice(0, 4)));
      }
    }
  });

  box.append(svg);
}

function drawPayoffChart(box, activeSim, baseSim){
  box.textContent = '';
  const W = Math.max(240, Math.floor(box.clientWidth || 640));
  const H = 250;
  const mL = 54, mR = 16, mT = 18, mB = 36;
  const pw = W - mL - mR, ph = H - mT - mB, y0 = mT + ph;

  // Choose clean X horizon so active curve isn't squished when baseline is stalled/capped.
  let maxM = Math.max(activeSim.months, baseSim.months, 1);
  let horizonNote = '';
  if (baseSim.capped && !activeSim.capped){
    maxM = Math.min(180, Math.max(activeSim.months + 12, Math.ceil(activeSim.months * 1.35), 24));
    horizonNote = 'Baseline (minimums only) does not reach $0 within 50 years; chart trimmed to ' + fmtMonths(maxM) + '.';
  } else if (baseSim.capped && activeSim.capped){
    maxM = 120;
    horizonNote = 'Showing first 10 years. Increase monthly payment above interest to pay off faster.';
  }

  // Clamp Y scale so diverging negative-amortization baseline doesn't crush the active curve.
  const activeMax = Math.max.apply(null, activeSim.curve.slice(0, maxM + 1).map(p => p.totalBalanceCents).concat([activeSim.startTotalCents]));
  const baseMaxInHorizon = Math.max.apply(null, baseSim.curve.slice(0, maxM + 1).map(p => p.totalBalanceCents).concat([baseSim.startTotalCents]));
  const yCeilingCents = baseSim.capped ? Math.min(baseMaxInHorizon, Math.max(activeMax * 1.25, activeSim.startTotalCents * 1.25)) : Math.max(activeMax, baseMaxInHorizon);
  const sc = niceScale(yCeilingCents / 100);
  const maxDollars = sc.max;

  const x = m => mL + (Math.min(m, maxM) / Math.max(1, maxM)) * pw;
  const y = c => {
    const clamped = Math.max(0, Math.min(c / 100, maxDollars));
    return y0 - (clamped / maxDollars) * ph;
  };

  const cIn = css('--c-in') || '#1F8A5B';
  const cMuted = css('--muted') || '#52635C';
  const cSheet = css('--sheet') || '#FAFCF7';

  const svg = s('svg', {viewBox:'0 0 ' + W + ' ' + H, role:'group', 'aria-label':'Debt remaining balance over time: your plan compared with minimums only'});

  // Grid & Y labels
  for (let t = sc.step; t <= sc.max + 1e-9; t += sc.step){
    const yy = Math.round(y(t * 100)) + 0.5;
    svg.append(
      s('line', {x1:mL, x2:W - mR, y1:yy, y2:yy, class:'grid'}),
      s('text', {x:mL - 8, y:yy + 4, 'text-anchor':'end'}, compact(t))
    );
  }
  svg.append(
    s('text', {x:mL - 8, y:y0 + 4, 'text-anchor':'end'}, '$0'),
    s('line', {x1:mL, x2:W - mR, y1:y0 + 0.5, y2:y0 + 0.5, class:'axis'})
  );

  // Sample curve helper (down-sample smoothly if maxM > 120 for crisp SVG)
  function samplePoints(curveArr){
    const out = [];
    const stride = maxM > 180 ? Math.ceil(maxM / 120) : 1;
    for (let m = 0; m <= maxM; m += stride){
      const pt = curveArr[Math.min(m, curveArr.length - 1)];
      out.push([x(m), y(m < curveArr.length ? pt.totalBalanceCents : 0)]);
    }
    if ((maxM % stride) !== 0){
      const lastBal = maxM < curveArr.length ? curveArr[maxM].totalBalanceCents : 0;
      out.push([x(maxM), y(lastBal)]);
    }
    return out;
  }

  const basePts = samplePoints(baseSim.curve);
  const actPts = samplePoints(activeSim.curve);

  const pathOf = pts => pts.map((p, i) => (i === 0 ? 'M' : 'L') + p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' ');
  const baseD = pathOf(basePts);
  const actD = pathOf(actPts);
  const actAreaD = actD + ' L' + actPts[actPts.length - 1][0].toFixed(1) + ',' + y0.toFixed(1) + ' L' + actPts[0][0].toFixed(1) + ',' + y0.toFixed(1) + ' Z';

  svg.append(
    s('path', {d:actAreaD, fill:cIn, 'fill-opacity':'0.12'}),
    s('path', {d:baseD, fill:'none', stroke:cMuted, 'stroke-width':'2', 'stroke-dasharray':'6 4', 'stroke-linecap':'round'}),
    s('path', {d:actD, fill:'none', stroke:cIn, 'stroke-width':'2.5', 'stroke-linejoin':'round', 'stroke-linecap':'round'})
  );

  // Payoff milestone dots on adjusted curve
  activeSim.milestones.forEach(function(ms){
    if (ms.month > maxM) return;
    const pt = activeSim.curve[ms.month];
    if (!pt) return;
    svg.append(s('circle', {
      cx:x(ms.month).toFixed(1),
      cy:y(pt.totalBalanceCents).toFixed(1),
      r:4.5,
      fill:cSheet,
      stroke:cIn,
      'stroke-width':2.2
    }));
  });

  // X-axis ticks (5-7 clean labels)
  const tickCount = Math.min(maxM, Math.max(2, Math.floor(pw / 85)));
  const tickStep = Math.max(1, Math.round(maxM / tickCount));
  const usedTicks = new Set();
  for (let m = 0; m <= maxM; m += tickStep){
    usedTicks.add(m);
  }
  usedTicks.add(maxM);
  Array.from(usedTicks).sort((a, b) => a - b).forEach(function(m, idx, arr){
    // Avoid crowding last two ticks
    if (idx === arr.length - 2 && (maxM - m) < tickStep * 0.45) return;
    const ym = shiftMonth(activeSim.startYm, m);
    const cx = x(m);
    const anchor = m === 0 ? 'start' : m === maxM ? 'end' : 'middle';
    svg.append(
      s('text', {x:cx, y:y0 + 16, 'text-anchor':anchor, class:m === activeSim.months ? 'on' : null}, m === 0 ? 'Now' : shortMonth(ym)),
      s('text', {x:cx, y:y0 + 30, 'text-anchor':anchor}, ym.slice(0, 4))
    );
  });

  // Interactive hover slices across horizon
  const slices = Math.min(maxM + 1, 48);
  const sw = pw / slices;
  const hoverLine = s('line', {x1:mL, x2:mL, y1:mT, y2:y0, stroke:cIn, 'stroke-width':'1', 'stroke-dasharray':'3 3', opacity:'0'});
  svg.append(hoverLine);

  for (let i = 0; i < slices; i++){
    const m = Math.round((i / Math.max(1, slices - 1)) * maxM);
    const ym = shiftMonth(activeSim.startYm, m);
    const actPt = activeSim.curve[m] || {totalBalanceCents:0, paidOffNames:[]};
    const basPt = baseSim.curve[m] || {totalBalanceCents:0};
    const hit = s('rect', {
      x:mL + i * sw, y:mT, width:Math.max(4, sw), height:ph, class:'hit', tabindex:0,
      'aria-label':(m === 0 ? 'Now' : longMonth(ym)) + ': Your plan ' + money(actPt.totalBalanceCents) + ', minimums only ' + money(basPt.totalBalanceCents)
    });
    const showAt = function(cx, cy){
      hoverLine.setAttribute('x1', x(m).toFixed(1));
      hoverLine.setAttribute('x2', x(m).toFixed(1));
      hoverLine.setAttribute('opacity', '0.7');
      const rows = [
        {color:cIn, value:money(actPt.totalBalanceCents), label:'your plan'},
        {color:cMuted, value:money(basPt.totalBalanceCents), label:'minimums only'}
      ];
      const ahead = basPt.totalBalanceCents - actPt.totalBalanceCents;
      if (ahead > 0) rows.push({value:money(ahead), label:'lower balance'});
      if (actPt.paidOffNames && actPt.paidOffNames.length){
        rows.push({color:cIn, value:'Paid off!', label:actPt.paidOffNames.join(', ')});
      }
      showTip(m === 0 ? 'Now (' + longMonth(ym) + ')' : longMonth(ym) + ' (mo ' + m + ')', rows, cx, cy);
    };
    hit.addEventListener('pointerenter', e => showAt(e.clientX, e.clientY));
    hit.addEventListener('pointermove', e => showAt(e.clientX, e.clientY));
    hit.addEventListener('pointerleave', function(){ hoverLine.setAttribute('opacity', '0'); hideTip(); });
    hit.addEventListener('focus', function(){ const r = hit.getBoundingClientRect(); showAt(r.left + r.width / 2, r.top + 24); });
    hit.addEventListener('blur', function(){ hoverLine.setAttribute('opacity', '0'); hideTip(); });
    svg.append(hit);
  }

  box.append(svg);
  if (horizonNote) box.append(h('p', {class:'hint'}, horizonNote));
}

/* ---------- tabs & navigation ---------- */
function syncAccountLabel(){
  if (!Shell.setAccountLabel || !me) return;
  if (who && who !== me.id && myName) Shell.setAccountLabel('Signed in as ' + myName);
  else Shell.setAccountLabel(null);
}

function renderWhoTabs(){
  const box = $('#whoTabs'), tabs = tabList();
  box.textContent = '';
  box.hidden = tabs.length < 2;
  tabs.forEach(function(p, i){
    const on = p.user_id === who;
    const b = h('button', {
      class:'tab', type:'button', role:'tab', id:'wtab-' + i,
      'aria-selected':on ? 'true' : 'false',
      'aria-controls':'goalsView',
      tabindex:on ? '0' : '-1'
    }, p.name);
    b.addEventListener('click', function(){ pickWho(p.user_id); });
    b.addEventListener('keydown', function(e){
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const nx = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      pickWho(nx.user_id);
      const t = $('#whoTabs [aria-selected=true]');
      if (t) t.focus();
    });
    box.append(b);
  });
  syncAccountLabel();
}

function renderGoalTabs(){
  const btns = document.querySelectorAll('#goalTabs [role="tab"]');
  btns.forEach(function(b){
    const on = b.getAttribute('data-view') === activeView;
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    b.setAttribute('tabindex', on ? '0' : '-1');
    if (on) $('#goalsView').setAttribute('aria-labelledby', b.id);
  });
}

function pickWho(id){
  if (id === who) return;
  who = id;
  editingSavingsGoal = false;
  resetWhatIf();
  renderWhoTabs();
  paintStatus();
  if (id === ALL_ID){
    const stale = !cache[ALL_ID] || Date.now() - cache[ALL_ID].at > 60000 || people.some(p => !cache[p.user_id]);
    if (stale) fetchAll();
    else paint();
    return;
  }
  if (!cache[id] || Date.now() - cache[id].at > 60000) fetchPerson(id);
  else paint();
}

function pickView(v){
  if (v === activeView) return;
  activeView = v;
  editingSavingsGoal = false;
  renderGoalTabs();
  paint();
}

/* ---------- view 1: Savings & Investments ---------- */
function renderSavings(box, p, mine, isAll, name){
  const goals = p.goals;
  const accounts = goals.accounts || [];
  const debts = goals.debts || [];
  const curYm = thisMonth();
  const contrib = ledgerContributions(p, curYm);

  // Header + primary actions
  const headTitle = isAll
    ? 'Household \u00B7 Savings & Investments'
    : (mine ? 'Your Savings & Investments' : name + '\u2019s Savings & Investments');
  const headSub = isAll
    ? 'Combined accounts and targets across ' + people.map(x => x.name).join(' and ') + '.'
    : mine
      ? 'Track your savings and investment balances month by month.'
      : 'Viewing ' + name + '\u2019s saved accounts and monthly goal.';

  const headerRow = h('div', {class:'sheethead', style:'margin-bottom:6px'},
    h('div', null, h('h1', {class:'dashtitle'}, headTitle)),
    mine ? h('div', {class:'tools'},
      (accounts.length || debts.length)
        ? h('button', {class:'btn primary', type:'button', onclick:openCheckinDlg}, '30-second check-in')
        : null,
      h('button', {class:accounts.length ? 'btn' : 'btn primary', type:'button', onclick:function(){ openAcctDlg(null); }}, 'Add account')
    ) : null
  );
  box.append(headerRow, h('p', {class:'sub', style:'margin-top:0'}, headSub));

  if (!mine){
    box.append(h('div', {class:'whatif-banner'},
      h('span', null,
        h('strong', null, isAll ? 'Read-only household view' : 'Read-only view of ' + name + '\u2019s saved data'),
        ' \u2014 switch to Debt Payoff to adjust what-if sliders freely without saving changes.'
      ),
      h('button', {class:'btn small', type:'button', onclick:function(){ pickView('debt'); }}, 'Open Debt Payoff')
    ));
  }

  // 1. Monthly Savings Goal Card
  const targetCents = toCents(goals.monthlySavingsTarget || 0);
  const savedCents = contrib.saveCents;
  const reached = targetCents > 0 && savedCents >= targetCents;

  const goalHead = h('div', {class:'sheethead'},
    h('h2', null, 'Monthly savings goal \u00B7 ' + longMonth(curYm)),
    mine && !editingSavingsGoal
      ? h('button', {class:'btn small', type:'button', onclick:function(){ editingSavingsGoal = true; paint(); }}, targetCents > 0 ? 'Edit goal' : 'Set goal')
      : null
  );
  const goalCard = sheet(goalHead);

  if (mine && editingSavingsGoal){
    const inp = h('input', {
      id:'msTargetInp', class:'num', type:'text', inputmode:'decimal', autocomplete:'off',
      value:goals.monthlySavingsTarget ? String(goals.monthlySavingsTarget) : '',
      placeholder:'500',
      style:'max-width:10rem'
    });
    const errEl = h('p', {class:'err', role:'alert', hidden:true});
    const form = h('form', {
      style:'display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end;margin-bottom:10px',
      onsubmit:function(e){
        e.preventDefault();
        const raw = inp.value.trim();
        const val = raw === '' ? 0 : parseAmount(raw);
        if (!isFinite(val) || val < 0){
          errEl.textContent = 'Enter a dollar amount of 0 or more.';
          errEl.hidden = false;
          inp.focus();
          return;
        }
        cache[me.id].goals.monthlySavingsTarget = val;
        editingSavingsGoal = false;
        saveGoals();
        paint();
        Shell.toast('Monthly savings goal updated');
      }
    },
      h('label', {class:'f'}, h('span', null, 'Monthly savings target ($)'), inp),
      h('button', {class:'btn primary small', type:'submit'}, 'Save goal'),
      h('button', {class:'btn small', type:'button', onclick:function(){ editingSavingsGoal = false; paint(); }}, 'Cancel')
    );
    goalCard.append(form, errEl);
    setTimeout(function(){ inp.focus(); inp.select(); }, 0);
  }

  if (targetCents > 0){
    const pct = Math.min(100, (savedCents / targetCents) * 100);
    const bar = h('div', {class:'bar save' + (reached ? ' good reached' : '')});
    const fill = h('i');
    fill.style.width = pct + '%';
    bar.append(fill);

    const diff = savedCents - targetCents;
    let statusLine;
    if (diff > 0){
      statusLine = h('p', {class:'catsub good', style:'margin-top:8px'},
        'Goal reached! ' + money(diff) + ' ahead of ' + (isAll ? 'the ' : mine ? 'your ' : name + '\u2019s ') + money(targetCents) + ' monthly goal.');
    } else if (diff === 0){
      statusLine = h('p', {class:'catsub good', style:'margin-top:8px'},
        'Goal reached! Hit the ' + money(targetCents) + ' monthly savings target.');
    } else {
      statusLine = h('p', {class:'catsub', style:'margin-top:8px'},
        money(-diff) + ' left to reach ' + money(targetCents) + ' (' + Math.round((savedCents / targetCents) * 100) + '% logged in ' + shortMonth(curYm) + ').');
    }

    goalCard.append(
      h('div', {class:'cattop'},
        h('span', {class:'catname'}, 'Logged in Savings categories this month'),
        h('span', {class:'catnum'}, money(savedCents) + ' of ' + money(targetCents))
      ),
      bar,
      statusLine
    );
  } else {
    goalCard.append(
      h('div', {class:'cattop'},
        h('span', {class:'catname'}, 'Logged in Savings categories this month'),
        h('span', {class:'catnum'}, money(savedCents))
      ),
      h('p', {class:'hint', style:'margin-top:6px'},
        mine ? 'Set a monthly savings goal to track your progress automatically from your ledger.'
             : (isAll ? 'No monthly savings goals set yet.' : name + ' has not set a monthly savings goal yet.'))
    );
  }

  if (contrib.debtCents > 0 || (!contrib.hasSaveCat && mine)){
    const chips = h('div', {class:'cf-chips'});
    if (contrib.debtCents > 0){
      chips.append(h('span', {class:'cf-chip debt'}, 'Debt paid in ' + shortMonth(curYm) + ':', h('strong', null, money(contrib.debtCents))));
    }
    if (!contrib.hasSaveCat && mine){
      chips.append(h('span', {class:'cf-chip'},
        'Tip: set a category role to Savings in ',
        h('a', {href:'index.html?open=categories', style:'font-weight:600;text-underline-offset:3px'}, 'Categories'),
        ' to auto-track this bar.'
      ));
    }
    goalCard.append(chips);
  }
  box.append(goalCard);

  // 2. Portfolio KPI Strip
  let totalLatestCents = 0, targetSumCents = 0, targetedBalCents = 0;
  let latestAnyYm = null;
  const typeCounts = {};
  accounts.forEach(function(a){
    const lat = latestSnapshot(a.balances);
    const c = toCents(lat.val);
    totalLatestCents += c;
    if (lat.ym && (!latestAnyYm || lat.ym > latestAnyYm)) latestAnyYm = lat.ym;
    if (a.target > 0){
      targetSumCents += toCents(a.target);
      targetedBalCents += Math.min(c, toCents(a.target));
    }
    typeCounts[a.type] = (typeCounts[a.type] || 0) + 1;
  });

  // Compute MoM delta at latestAnyYm vs shiftMonth(latestAnyYm, -1)
  let momTile;
  if (accounts.length && latestAnyYm){
    const prevYm = shiftMonth(latestAnyYm, -1);
    let curTot = 0, prevTot = 0, anyPrev = false;
    accounts.forEach(function(a){
      curTot += toCents(balanceAt(a.balances, latestAnyYm).val);
      const pv = balanceAt(a.balances, prevYm);
      if (pv.hasData){ anyPrev = true; prevTot += toCents(pv.val); }
    });
    if (anyPrev){
      const d = curTot - prevTot;
      const pctTxt = prevTot > 0 ? ' (' + (d >= 0 ? '+' : '\u2212') + Math.abs(Math.round(d / prevTot * 1000) / 10) + '%)' : '';
      momTile = tile(
        'Month-over-month',
        (d >= 0 ? '+' : '\u2212') + money(Math.abs(d)),
        h('div', {class:'delta'},
          h('span', {class:'dir ' + (d >= 0 ? 'good' : 'bad'), 'aria-hidden':'true'}, d >= 0 ? '\u25B2' : '\u25BC'),
          'Since ' + shortMonth(prevYm) + pctTxt
        )
      );
    } else {
      momTile = tile('Month-over-month', '\u2014', h('div', {class:'delta'}, 'First snapshot in ' + shortMonthYear(latestAnyYm)));
    }
  } else {
    momTile = tile('Month-over-month', '\u2014', h('div', {class:'delta'}, 'No snapshots yet'));
  }

  const typeSummary = Object.keys(typeCounts).map(k => typeCounts[k] + ' ' + k).join(' \u00B7 ') || 'None yet';

  let targetTile;
  if (targetSumCents > 0){
    const pct = Math.min(100, Math.round(targetedBalCents / targetSumCents * 100));
    const meter = h('div', {class:'meter good'});
    const fill = h('i');
    fill.style.width = pct + '%';
    meter.append(fill);
    targetTile = tile(
      'Target progress',
      pct + '%',
      h('div', {class:'of'}, moneyWhole(targetedBalCents) + ' of ' + moneyWhole(targetSumCents)),
      meter
    );
  } else {
    targetTile = tile('Target progress', 'No targets', h('div', {class:'delta'}, mine ? 'Add a target when editing an account' : 'No account targets set'));
  }

  box.append(h('div', {class:'kpis', style:'margin-top:16px'},
    tile('Total saved & invested', money(totalLatestCents),
      h('div', {class:'delta'}, latestAnyYm ? 'Latest snapshot ' + shortMonthYear(latestAnyYm) : 'Add balances to track')),
    momTile,
    tile('Accounts tracked', String(accounts.length), h('div', {class:'delta'}, typeSummary)),
    targetTile
  ));

  // 3. Multi-Account Grid
  if (!accounts.length){
    box.append(sheet('Accounts',
      h('p', {class:'empty'},
        mine ? 'No savings or investment accounts added yet. Add your HYSA, Roth IRA, 401(k), or brokerage to watch them grow.'
             : (isAll ? 'No savings or investment accounts have been added yet.' : name + ' has not added any savings or investment accounts yet.')),
      mine ? h('button', {class:'btn primary panelbtn', type:'button', onclick:function(){ openAcctDlg(null); }}, 'Add your first account') : null
    ));
  } else {
    const grid = h('div', {class:'acct-grid'});
    accounts.forEach(function(a){
      const lat = latestSnapshot(a.balances);
      const prev = prevSnapshot(a.balances, lat.ym);
      const latCents = toCents(lat.val);
      const targCents = toCents(a.target || 0);

      let deltaEl;
      if (lat.ym && prev){
        const diff = latCents - toCents(prev.val);
        const cls = diff > 0 ? ' good' : diff < 0 ? ' bad' : '';
        const pctStr = prev.val > 0 ? ' (' + (diff >= 0 ? '+' : '\u2212') + Math.abs(Math.round(diff / toCents(prev.val) * 1000) / 10) + '%)' : '';
        deltaEl = h('div', {class:'acct-delta' + cls},
          diff === 0 ? 'Unchanged since ' + shortMonth(prev.ym) : (diff > 0 ? '+' : '\u2212') + money(Math.abs(diff)) + pctStr + ' since ' + shortMonth(prev.ym)
        );
      } else if (lat.ym){
        deltaEl = h('div', {class:'acct-delta'}, 'Recorded ' + shortMonthYear(lat.ym));
      } else {
        deltaEl = h('div', {class:'acct-delta'}, 'No balance recorded yet');
      }

      let targetBlock = null;
      if (targCents > 0){
        const pct = Math.min(100, Math.round(latCents / targCents * 100));
        const meter = h('div', {class:'meter good'});
        const fill = h('i');
        fill.style.width = pct + '%';
        meter.append(fill);
        const rem = targCents - latCents;
        targetBlock = h('div', null,
          meter,
          h('div', {class:'acct-meta', style:'margin-top:4px'},
            h('span', null, pct + '% of ' + moneyWhole(targCents)),
            h('span', {class:rem <= 0 ? 'goodtxt' : null}, rem <= 0 ? 'Goal reached!' : moneyWhole(rem) + ' to go')
          )
        );
      }

      grid.append(h('article', {class:'acct-card'},
        h('div', {class:'acct-head'},
          h('div', {class:'acct-name'}, a.name, isAll && a.owner ? h('span', {class:'owner'}, a.owner) : null),
          h('span', {class:'acct-type'}, TYPE_LABELS[a.type] || 'Savings')
        ),
        h('div', {class:'acct-bal'}, money(latCents)),
        deltaEl,
        targetBlock,
        mine ? h('div', {class:'acct-actions'},
          h('button', {class:'btn small', type:'button', onclick:function(){ openAcctDlg(a.id); }}, 'Edit')
        ) : null
      ));
    });
    box.append(grid);

    // 4. 6 / 12 Month Portfolio Growth SVG Chart
    const rangeSeg = h('div', {class:'seg compact', role:'radiogroup', 'aria-label':'Chart range'});
    [[6, '6 months'], [12, '12 months']].forEach(function(pair){
      const inp = h('input', {type:'radio', name:'gRange', value:String(pair[0]), checked:chartRange === pair[0]});
      inp.addEventListener('change', function(){ if (inp.checked){ chartRange = pair[0]; paint(); } });
      rangeSeg.append(h('label', null, inp, h('span', null, pair[1])));
    });
    const chartHead = h('div', {class:'sheethead'}, h('h2', null, 'Portfolio growth'), rangeSeg);
    const chartBox = h('div', {class:'chart'});
    const hasAnySnap = accounts.some(a => sortedMonths(a.balances).length > 0);
    box.append(sheet(chartHead,
      hasAnySnap ? chartBox : h('p', {class:'empty'}, 'Record a balance via 30-second check-in to chart your portfolio over time.'),
      hasAnySnap ? h('p', {class:'hint'}, 'Solid dots mark recorded month-end snapshots; hollow dots carry forward the last recorded balance.') : null
    ));
    if (hasAnySnap){
      const ms = [];
      for (let i = chartRange - 1; i >= 0; i--) ms.push(shiftMonth(curYm, -i));
      drawPortfolioChart(chartBox, accounts, ms);
    }
  }
}

/* ---------- view 2: Debt Payoff & Snowball / Avalanche / Keep-in-Pocket ---------- */
function renderDebt(box, p, mine, isAll, name){
  liveDebtRefs = null;
  const goals = p.goals;
  const debts = goals.debts || [];
  const accounts = goals.accounts || [];
  const curYm = thisMonth();
  const contrib = ledgerContributions(p, curYm);

  const headTitle = isAll
    ? 'Household \u00B7 Debt Payoff Planner'
    : (mine ? 'Your Debt Payoff Planner' : name + '\u2019s Debt Payoff Planner');
  const headSub = isAll
    ? 'Simulate Snowball, Avalanche, or custom monthly payments across ' + people.map(x => x.name).join(' and ') + '.'
    : mine
      ? 'Compare Snowball, Avalanche, custom payments, and whether freed minimums roll forward or stay in your pocket.'
      : 'Test payoff scenarios on ' + name + '\u2019s debts. Nothing here saves back to the ledger.';

  const headerRow = h('div', {class:'sheethead', style:'margin-bottom:6px'},
    h('div', null, h('h1', {class:'dashtitle'}, headTitle)),
    mine ? h('div', {class:'tools'},
      (accounts.length || debts.length)
        ? h('button', {class:'btn', type:'button', onclick:openCheckinDlg}, '30-second check-in')
        : null,
      h('button', {class:'btn primary', type:'button', onclick:function(){ openDebtDlg(null); }}, 'Add debt')
    ) : null
  );
  box.append(headerRow, h('p', {class:'sub', style:'margin-top:0'}, headSub));

  // Banner holder (dynamically toggled when what-if modified on own tab, always shown on read-only tabs)
  const bannerSlot = h('div');
  box.append(bannerSlot);

  if (contrib.debtCents > 0){
    box.append(h('div', {class:'cf-chips', style:'margin:0 0 14px'},
      h('span', {class:'cf-chip debt'}, 'Logged toward debt in ' + shortMonth(curYm) + ':', h('strong', null, money(contrib.debtCents)))
    ));
  }

  if (!debts.length){
    updateWhatIfBanner(bannerSlot, debts, mine, isAll, name);
    box.append(sheet('Debts',
      h('p', {class:'empty'},
        mine ? 'No debts tracked yet. Add a credit card, student loan, or auto loan to simulate Snowball vs. Avalanche and see when monthly cash comes back into your pocket.'
             : (isAll ? 'No debts have been added yet.' : name + ' has no debts tracked yet.')),
      mine ? h('button', {class:'btn primary panelbtn', type:'button', onclick:function(){ openDebtDlg(null); }}, 'Add your first debt') : null
    ));
    return;
  }

  // Controls panel (persistent DOM while dragging sliders)
  const stratSeg = h('div', {class:'seg', role:'radiogroup', 'aria-label':'Payoff strategy'});
  const stratInputs = {};
  const extraMax = Math.max(2000, Math.ceil((sim.extraMonthly || 0) / 100) * 100);
  const extraRange = h('input', {
    id:'extraRange', type:'range', min:'0', max:String(extraMax), step:'25',
    value:String(sim.extraMonthly || 0), 'aria-label':'Extra monthly budget slider'
  });
  const extraNum = h('input', {
    id:'extraNum', type:'number', class:'num', min:'0', max:'50000', step:'25',
    value:String(sim.extraMonthly || 0), 'aria-label':'Extra monthly budget in dollars',
    style:'width:6.2rem;min-height:38px;padding:4px 8px;flex:none'
  });
  const extraLabel = h('span', {class:'lab'}, 'Extra monthly budget');

  function enterCustomMode(){
    const curSim = runActiveSim(debts);
    curSim.debts.forEach(function(sd){
      sim.customPayments[sd.id] = Math.round(Math.max(sd.minPay, sd.month1Pay)) / 100;
    });
    sim.extraMonthly = 0;
    extraRange.value = '0';
    extraNum.value = '0';
    sim.strategy = 'custom';
    if (stratInputs.custom) stratInputs.custom.checked = true;
  }

  [['snowball', 'Snowball'], ['avalanche', 'Avalanche'], ['custom', 'Custom']].forEach(function(pair){
    const inp = h('input', {type:'radio', name:'dStrat', value:pair[0], checked:sim.strategy === pair[0]});
    stratInputs[pair[0]] = inp;
    inp.addEventListener('change', function(){
      if (!inp.checked) return;
      if (pair[0] === 'custom'){
        enterCustomMode();
      } else {
        sim.strategy = pair[0];
      }
      syncDebtLive();
    });
    stratSeg.append(h('label', null, inp, h('span', null, pair[1])));
  });
  const stratHint = h('span', {class:'hint', style:'margin-top:2px'});

  extraRange.addEventListener('input', function(){
    sim.extraMonthly = Math.max(0, +extraRange.value || 0);
    extraNum.value = String(sim.extraMonthly);
    syncDebtLive();
  });
  extraNum.addEventListener('input', function(){
    const v = Math.max(0, Math.min(50000, Math.round((+extraNum.value || 0) * 100) / 100));
    sim.extraMonthly = isFinite(v) ? v : 0;
    if (sim.extraMonthly > +extraRange.max) extraRange.max = String(Math.ceil(sim.extraMonthly / 100) * 100);
    extraRange.value = String(sim.extraMonthly);
    syncDebtLive();
  });

  const rollChk = h('input', {id:'rollToggle', type:'checkbox', checked:sim.rollFreed});
  const rollLabelTxt = h('span');
  const rollHint = h('span', {class:'hint', style:'margin-top:0'});
  rollChk.addEventListener('change', function(){
    sim.rollFreed = rollChk.checked;
    syncDebtLive();
  });

  const controls = h('section', {class:'debt-controls', 'aria-label':'Debt payoff controls'},
    h('div', {class:'debt-ctrl'}, h('span', {class:'lab'}, 'Strategy'), stratSeg, stratHint),
    h('div', {class:'debt-ctrl'},
      extraLabel,
      h('div', {class:'slider-row'}, extraRange, extraNum)
    ),
    h('div', {class:'debt-ctrl'},
      h('span', {class:'lab'}, 'When a debt hits $0'),
      h('label', {class:'switch-row'}, rollChk, rollLabelTxt),
      rollHint
    )
  );
  box.append(controls);

  // Dynamic live slots
  const kpiSlot = h('div', {class:'kpis'});
  const compareSlot = h('div');
  const chartBox = h('div', {class:'chart'});
  const chartLegendSlot = h('div');
  const chartSheet = sheet('Remaining balance over time', chartLegendSlot, chartBox);

  const debtListHeaderRight = h('div', {class:'tools'});
  const debtListWrap = h('div', {class:'debt-list'});
  const debtSheet = sheet(
    h('div', {class:'sheethead'}, h('h2', null, 'Debts & monthly payments'), debtListHeaderRight),
    debtListWrap
  );

  // Build persistent debt rows with per-debt sliders so dragging never drops focus
  const rowRefs = {};
  debts.forEach(function(d){
    const balCents = toCents(d.balance);
    const minDollars = Math.round((+d.minPayment || 0) * 100) / 100;
    const maxSlider = Math.max(minDollars + 1500, Math.min(Math.ceil((d.balance || 0) / 25) * 25, 10000), 500);
    const badgeSlot = h('span');
    const metaSlot = h('div', {class:'debt-row-meta'});
    const sliderVal = h('span', {class:'slider-val'});
    const rangeInp = h('input', {
      type:'range',
      min:String(minDollars),
      max:String(maxSlider),
      step:'5',
      value:String(minDollars),
      'aria-label':'Monthly payment for ' + d.name
    });

    rangeInp.addEventListener('input', function(){
      const picked = Math.max(minDollars, +rangeInp.value || 0);
      if (sim.strategy !== 'custom'){
        enterCustomMode();
      }
      sim.customPayments[d.id] = picked;
      syncDebtLive(d.id);
    });

    const rowEl = h('article', {class:'debt-row' + (balCents === 0 ? ' paid' : '')},
      h('div', {class:'debt-row-top'},
        h('div', {class:'debt-row-name'},
          badgeSlot,
          d.name,
          isAll && d.owner ? h('span', {class:'owner'}, d.owner) : null
        ),
        h('div', {class:'debt-row-bal'}, money(balCents))
      ),
      metaSlot,
      balCents > 0
        ? h('div', {class:'debt-row-slider'}, h('span', null, 'Monthly payment'), rangeInp, sliderVal)
        : null,
      mine ? h('div', {class:'debt-row-actions'},
        h('span', {class:'hint', style:'margin:0'}, balCents === 0 ? 'Paid off!' : 'Drag slider to model custom monthly payment'),
        h('button', {class:'btn small', type:'button', onclick:function(){ openDebtDlg(d.id); }}, 'Edit')
      ) : null
    );
    debtListWrap.append(rowEl);
    rowRefs[d.id] = {debt:d, rowEl:rowEl, badgeSlot:badgeSlot, metaSlot:metaSlot, rangeInp:rangeInp, sliderVal:sliderVal};
  });

  const timelineTitle = h('h2', null, 'Back in your pocket \u2014 payoff timeline');
  const timelineSub = h('p', {class:'hint', style:'margin:0 0 8px'});
  const timelineBody = h('div');
  const timelineSheet = sheet(timelineTitle, timelineSub, timelineBody);

  box.append(kpiSlot, compareSlot, chartSheet, debtSheet, timelineSheet);

  liveDebtRefs = {
    debts:debts, mine:mine, isAll:isAll, name:name,
    bannerSlot:bannerSlot, stratInputs:stratInputs, stratHint:stratHint,
    extraRange:extraRange, extraNum:extraNum, extraLabel:extraLabel,
    rollChk:rollChk, rollLabelTxt:rollLabelTxt, rollHint:rollHint,
    kpiSlot:kpiSlot, compareSlot:compareSlot,
    chartLegendSlot:chartLegendSlot, chartBox:chartBox,
    debtListHeaderRight:debtListHeaderRight, rowRefs:rowRefs,
    timelineSub:timelineSub, timelineBody:timelineBody
  };

  syncDebtLive();
}

function runActiveSim(debts, overrideRoll){
  return simulatePayoff(debts, {
    strategy:sim.strategy,
    extraMonthly:sim.extraMonthly,
    rollFreed:overrideRoll !== undefined ? overrideRoll : sim.rollFreed,
    customPayments:sim.customPayments,
    startYm:thisMonth()
  });
}

function updateWhatIfBanner(slot, debts, mine, isAll, name){
  slot.textContent = '';
  const mod = isWhatIfModified(debts);
  if (!mine){
    slot.append(h('div', {class:'whatif-banner'},
      h('span', null,
        h('strong', null, isAll ? 'Read-only household view' : 'Read-only view of ' + name + '\u2019s saved data'),
        ' \u2014 adjust what-if sliders below freely without saving changes.'
      ),
      mod ? h('button', {class:'btn small', type:'button', onclick:function(){ resetWhatIf(); paint(); }}, 'Reset what-if') : null
    ));
  } else if (mod){
    slot.append(h('div', {class:'whatif-banner'},
      h('span', null, h('strong', null, 'What-if preview'), ' \u2014 slider adjustments are for planning and are not saved to your ledger.'),
      h('button', {class:'btn small', type:'button', onclick:function(){ resetWhatIf(); paint(); }}, 'Reset what-if')
    ));
  }
}

function syncDebtLive(activeDragId){
  const R = liveDebtRefs;
  if (!R) return;
  const debts = R.debts;

  // Baseline = strict minimums only, no extra budget, no rolling
  const baseSim = simulatePayoff(debts, {strategy:'avalanche', extraMonthly:0, rollFreed:false, startYm:thisMonth()});
  const rollSim = runActiveSim(debts, true);
  const pocketSim = runActiveSim(debts, false);
  const activeSim = sim.rollFreed ? rollSim : pocketSim;

  updateWhatIfBanner(R.bannerSlot, debts, R.mine, R.isAll, R.name);

  // Sync control copy
  R.stratHint.textContent = sim.strategy === 'snowball'
    ? 'Smallest balance first for fastest quick wins.'
    : sim.strategy === 'avalanche'
      ? 'Highest APR first to minimize total interest paid.'
      : 'Custom per-debt monthly payments below (extra cascades to highest APR).';

  R.extraLabel.textContent = sim.strategy === 'custom' ? 'Additional cascade budget' : 'Extra monthly budget';
  R.rollLabelTxt.textContent = sim.rollFreed ? 'Roll freed cash (Snowball/Avalanche)' : 'Keep freed cash in pocket';
  R.rollHint.textContent = sim.rollFreed
    ? 'When a debt hits $0, its payment rolls into the next priority debt.'
    : 'When a debt hits $0, its payment stays in your pocket as freed monthly cash flow.';

  // 1. Live Predictor KPIs
  R.kpiSlot.textContent = '';

  const monthsSaved = (!baseSim.capped && !activeSim.capped) ? (baseSim.months - activeSim.months) : null;
  const dfMain = activeSim.startTotalCents === 0
    ? 'Debt-free!'
    : activeSim.capped ? '50+ yrs' : shortMonthYear(activeSim.debtFreeYm);
  let dfDelta;
  if (activeSim.startTotalCents === 0){
    dfDelta = h('div', {class:'delta goodtxt'}, 'All tracked debts are at $0');
  } else if (activeSim.capped){
    dfDelta = h('div', {class:'delta overtxt'}, 'Raise monthly payment above interest');
  } else if (baseSim.capped){
    dfDelta = h('div', {class:'delta goodtxt'}, fmtMonths(activeSim.months) + ' (minimums alone stall)');
  } else if (monthsSaved > 0){
    dfDelta = h('div', {class:'delta'},
      h('span', {class:'dir good', 'aria-hidden':'true'}, '\u25B2'),
      fmtMonths(monthsSaved) + ' faster than minimums (' + fmtMonths(activeSim.months) + ')'
    );
  } else {
    dfDelta = h('div', {class:'delta'}, fmtMonths(activeSim.months) + ' (same as minimums)');
  }

  const intSaved = (!activeSim.capped && !baseSim.capped) ? (baseSim.totalInterestCents - activeSim.totalInterestCents) : null;
  let intDelta;
  if (activeSim.capped){
    intDelta = h('div', {class:'delta overtxt'}, 'Unpaid balance remaining');
  } else if (intSaved > 0){
    intDelta = h('div', {class:'delta goodtxt'}, 'Saves ' + money(intSaved) + ' vs. minimums');
  } else if (baseSim.capped){
    intDelta = h('div', {class:'delta goodtxt'}, 'Escapes negative amortization');
  } else {
    intDelta = h('div', {class:'delta'}, 'Same as minimums only');
  }

  const extraTotalCents = Math.max(0, activeSim.startingMonthlyCents - activeSim.minTotalCents);
  const paySub = extraTotalCents > 0
    ? moneyWhole(activeSim.minTotalCents) + ' min + ' + moneyWhole(extraTotalCents) + ' extra'
    : 'Minimum payments only';

  // Freed cash in 12 months (or next milestone)
  const nextMs = activeSim.milestones[0] || null;
  let freedVal = '$0/mo', freedSub = 'No debt cleared within 12 mo';
  if (activeSim.startTotalCents === 0){
    freedVal = '$0/mo'; freedSub = 'All debts already paid';
  } else if (activeSim.freedAt12Cents > 0){
    const count12 = activeSim.milestones.filter(ms => ms.month <= 12).length;
    if (sim.rollFreed){
      freedVal = moneyWhole(activeSim.freedAt12Cents) + '/mo';
      freedSub = activeSim.months <= 12
        ? 'Debt-free within 12 mo! ' + moneyWhole(activeSim.startingMonthlyCents) + '/mo back'
        : count12 + (count12 === 1 ? ' debt' : ' debts') + ' cleared \u2014 rolls to next debt';
    } else {
      freedVal = '+' + moneyWhole(activeSim.freedAt12Cents) + '/mo';
      freedSub = 'Back in pocket within 12 mo (' + count12 + (count12 === 1 ? ' debt' : ' debts') + ')';
    }
  } else if (nextMs){
    freedVal = '+' + moneyWhole(nextMs.freedCents) + '/mo';
    freedSub = (sim.rollFreed ? 'Rolls on ' : 'Freed in ') + shortMonthYear(nextMs.ym) + ' (' + nextMs.debtName + ')';
  }

  R.kpiSlot.append(
    tile('Debt-free date', dfMain, dfDelta),
    tile('Total interest', activeSim.capped ? '\u2014' : money(activeSim.totalInterestCents), intDelta),
    tile('Monthly payment', moneyWhole(activeSim.startingMonthlyCents) + '/mo', h('div', {class:'delta'}, paySub)),
    tile(sim.rollFreed ? 'Cash rolling (12 mo)' : 'Freed cash (12 mo)', freedVal, h('div', {class:'delta'}, freedSub))
  );

  // 2. Side-by-side comparison strip: Roll freed cash vs. Keep in pocket
  R.compareSlot.textContent = '';
  const activeCount = debts.filter(d => (+d.balance || 0) > 0).length;
  if (activeCount >= 2){
    const modeCard = function(isRollMode, simRes){
      const selected = sim.rollFreed === isRollMode;
      const dfTxt = simRes.capped ? '50+ yrs' : shortMonthYear(simRes.debtFreeYm) + ' (' + fmtMonths(simRes.months) + ')';
      const intTxt = simRes.capped ? '\u2014' : money(simRes.totalInterestCents);
      const firstMs = simRes.milestones[0];
      const cashTxt = isRollMode
        ? (rollSim.months < pocketSim.months && !rollSim.capped && !pocketSim.capped
            ? fmtMonths(pocketSim.months - rollSim.months) + ' faster & saves ' + money(Math.max(0, pocketSim.totalInterestCents - rollSim.totalInterestCents)) + ' more interest'
            : 'Maximum payoff speed by rolling every cleared payment')
        : (pocketSim.freedAt12Cents > 0
            ? '+' + moneyWhole(pocketSim.freedAt12Cents) + '/mo back in your pocket within 12 months'
            : firstMs
              ? '+' + moneyWhole(firstMs.freedCents) + '/mo back in pocket by ' + shortMonthYear(firstMs.ym)
              : 'Keeps each cleared minimum in your monthly budget');

      return h('div', {
        class:'acct-card',
        style:selected ? 'border-color:var(--c-in);box-shadow:inset 3px 0 0 var(--c-in)' : 'opacity:.85'
      },
        h('div', {class:'acct-head'},
          h('div', {class:'acct-name'}, isRollMode ? 'Roll freed cash' : 'Keep in pocket'),
          selected
            ? h('span', {class:'role-pill role-save'}, 'Active')
            : h('button', {class:'linkbtn', type:'button', style:'font-size:.875rem', onclick:function(){
                sim.rollFreed = isRollMode;
                R.rollChk.checked = isRollMode;
                syncDebtLive();
              }}, 'Use this')
        ),
        h('div', {class:'acct-meta'},
          h('span', null, 'Debt-free: ', h('strong', {style:'color:var(--ink)'}, dfTxt)),
          h('span', null, 'Interest: ', h('strong', {style:'color:var(--ink)'}, intTxt))
        ),
        h('div', {class:'acct-delta' + (selected ? ' good' : '')}, cashTxt)
      );
    };

    R.compareSlot.append(
      h('div', {class:'acct-grid', style:'grid-template-columns:repeat(auto-fit,minmax(16rem,1fr))'},
        modeCard(true, rollSim),
        modeCard(false, pocketSim)
      )
    );
  }

  // 3. Dual Payoff Curve SVG Chart
  const cIn = css('--c-in') || '#1F8A5B';
  const cMuted = css('--muted') || '#52635C';
  R.chartLegendSlot.textContent = '';
  R.chartLegendSlot.append(legend(
    [cIn, 'Your plan (' + (sim.rollFreed ? 'Roll freed cash' : 'Keep in pocket') + ')'],
    [cMuted, 'Baseline (minimums only)', true]
  ));
  drawPayoffChart(R.chartBox, activeSim, baseSim);

  // 4. Debt List Header & Per-Debt Live Metadata / Sliders
  R.debtListHeaderRight.textContent = '';
  R.debtListHeaderRight.append(
    h('span', {class:'status'}, activeCount + ' active \u00B7 ' + money(activeSim.startTotalCents) + ' total')
  );
  if (isWhatIfModified(debts)){
    R.debtListHeaderRight.append(h('button', {class:'btn small', type:'button', onclick:function(){ resetWhatIf(); paint(); }}, 'Reset what-if'));
  }

  // Priority ranking for active debts
  const priorityOrder = sortPriority(activeSim.debts.filter(d => d.startBal > 0), sim.strategy);
  const rankMap = {};
  priorityOrder.forEach(function(d, idx){ rankMap[d.id] = idx + 1; });

  activeSim.debts.forEach(function(sd){
    const ref = R.rowRefs[sd.id];
    if (!ref) return;
    ref.badgeSlot.textContent = '';
    if (sd.startBal === 0){
      ref.badgeSlot.append(h('span', {class:'role-pill role-save', style:'margin-left:0'}, 'Paid off'));
    } else if (sim.strategy !== 'custom' && rankMap[sd.id] === 1){
      ref.badgeSlot.append(h('span', {class:'role-pill role-debt', style:'margin-left:0'}, '#1 priority'));
    } else if (sim.strategy !== 'custom' && rankMap[sd.id]){
      ref.badgeSlot.append(h('span', {class:'owner', style:'margin-left:0'}, '#' + rankMap[sd.id]));
    }

    ref.metaSlot.textContent = '';
    const aprTxt = sd.apr > 0 ? sd.apr + '% APR' : '0% APR';
    ref.metaSlot.append(
      h('span', null, aprTxt),
      h('span', null, 'Min ' + money(sd.minPay) + '/mo')
    );
    if (sd.startBal > 0){
      if (sd.paidMonth){
        ref.metaSlot.append(
          h('span', {class:'goodtxt'}, 'Payoff: ' + shortMonthYear(sd.paidYm) + ' (' + fmtMonths(sd.paidMonth) + ')'),
          h('span', null, 'Interest: ' + money(sd.totalInterest))
        );
      } else if (sd.underInterest){
        ref.metaSlot.append(h('span', {class:'overtxt'}, 'Payment doesn\u2019t cover ~' + money(sd.month1Interest) + '/mo interest'));
      } else {
        ref.metaSlot.append(h('span', {class:'overtxt'}, '50+ yrs at this payment'));
      }

      const shownPay = sim.strategy === 'custom'
        ? Math.max(sd.minPay / 100, +(sim.customPayments[sd.id] != null ? sim.customPayments[sd.id] : sd.minPay / 100))
        : Math.round(sd.month1Pay) / 100;
      if (activeDragId !== sd.id){
        if (shownPay > +ref.rangeInp.max) ref.rangeInp.max = String(Math.ceil(shownPay / 50) * 50);
        ref.rangeInp.value = String(shownPay);
      }
      ref.sliderVal.textContent = moneyWhole(toCents(shownPay)) + '/mo';
    }
  });

  // 5. "Back in your pocket" Cash-Flow Milestone Timeline
  R.timelineSub.textContent = sim.rollFreed
    ? 'Each time a debt hits $0, its monthly payment rolls into your next priority debt until the final payoff frees the full monthly amount.'
    : 'Each time a debt hits $0, its monthly payment comes straight back into your pocket as freed monthly cash flow.';
  R.timelineBody.textContent = '';

  if (!activeSim.milestones.length){
    R.timelineBody.append(h('p', {class:'empty'},
      activeSim.startTotalCents === 0
        ? 'All tracked debts are already at $0.'
        : 'Increase monthly payments above interest to see your payoff milestones here.'
    ));
  } else {
    const ol = h('ol', {class:'pocket-timeline'});
    activeSim.milestones.forEach(function(ms){
      const freedLabel = ms.isFinal
        ? (ms.rolled
            ? '+' + moneyWhole(ms.finalTotalFreedCents) + '/mo back in pocket!'
            : moneyWhole(ms.finalTotalFreedCents) + '/mo total back in pocket!')
        : ms.rolled
          ? '+' + moneyWhole(ms.freedCents) + '/mo rolled \u2192 ' + ms.nextTarget
          : '+' + moneyWhole(ms.freedCents) + '/mo back in pocket';

      const cumLabel = ms.isFinal
        ? 'Debt-free! Total freed monthly cash flow: ' + moneyWhole(ms.finalTotalFreedCents) + '/mo \u00B7 ' + money(ms.interestCents) + ' interest on this debt'
        : ms.rolled
          ? 'Snowball power: ' + moneyWhole(ms.cumulativeFreedCents) + '/mo rolling forward \u00B7 ' + money(ms.interestCents) + ' interest on this debt'
          : 'Cumulative freed cash flow: ' + moneyWhole(ms.cumulativeFreedCents) + '/mo \u00B7 ' + money(ms.interestCents) + ' interest on this debt';

      ol.append(h('li', null,
        h('span', {class:'pt-when'}, shortMonthYear(ms.ym) + ' (' + fmtMonths(ms.month) + ')'),
        h('span', {class:'pt-what'},
          h('strong', null, ms.debtName),
          ' paid off',
          R.isAll && ms.owner ? h('span', {class:'owner'}, ms.owner) : null
        ),
        h('span', {class:'pt-freed'}, freedLabel),
        h('span', {class:'pt-cum'}, cumLabel)
      ));
    });
    R.timelineBody.append(ol);
  }
}

/* ---------- main paint ---------- */
function paint(){
  hideTip();
  const box = $('#goalsView');
  const p = cache[who];
  const isAll = who === ALL_ID;
  const mine = isOwn();
  const name = person().name;

  box.classList.toggle('stale', !!loading[who]);
  box.setAttribute('aria-busy', loading[who] ? 'true' : 'false');
  syncAccountLabel();
  paintStatus();

  if (!p){
    if (failedFor === who){
      box.classList.remove('stale');
      box.textContent = '';
      box.append(h('section', {class:'sheet'},
        h('h1', {class:'dashtitle'}, (isAll ? 'Household' : mine ? 'Your' : name + '\u2019s') + ' goals did not load.'),
        h('p', {class:'sub'}, 'Check your connection, then try again.'),
        h('button', {class:'btn primary panelbtn', type:'button', onclick:function(){ if (isAll) fetchAll(); else fetchPerson(who); }}, 'Load again')
      ));
    } else if (!box.childElementCount){
      box.append(h('p', {class:'empty'}, 'Loading\u2026'));
    }
    return;
  }

  box.textContent = '';
  if (activeView === 'debt') renderDebt(box, p, mine, isAll, name);
  else renderSavings(box, p, mine, isAll, name);
}

/* ---------- month select helper ---------- */
function populateMonthSelect(sel, selectedYm){
  const cur = thisMonth();
  sel.textContent = '';
  for (let i = 0; i < 18; i++){
    const ym = shiftMonth(cur, -i);
    sel.append(h('option', {value:ym}, longMonth(ym)));
  }
  if (selectedYm && !Array.from(sel.options).some(o => o.value === selectedYm)){
    sel.append(h('option', {value:selectedYm}, longMonth(selectedYm)));
  }
  sel.value = selectedYm || cur;
}

/* ---------- Dialog 1: Add / Edit Account (#acctEditDlg) ---------- */
const acctEditDlg = $('#acctEditDlg');
function openAcctDlg(id){
  if (!isOwn() || !cache[me.id]) return;
  editAcctId = id || null;
  const acct = id ? cache[me.id].goals.accounts.find(a => a.id === id) : null;
  const cur = thisMonth();

  $('#acctEditTitle').textContent = acct ? 'Edit account' : 'Add account';
  $('#aeName').value = acct ? acct.name : '';
  $('#aeType').value = acct ? acct.type : 'savings';
  $('#aeTarget').value = acct && acct.target > 0 ? String(acct.target) : '';
  populateMonthSelect($('#aeMonth'), acct ? (latestSnapshot(acct.balances).ym || cur) : cur);

  const syncBalInput = function(){
    const ym = $('#aeMonth').value;
    $('#aeBalLabel').textContent = 'Balance (' + shortMonthYear(ym) + ')';
    if (acct && Object.prototype.hasOwnProperty.call(acct.balances, ym)){
      $('#aeBal').value = String(acct.balances[ym]);
    } else if (acct){
      const lat = latestSnapshot(acct.balances);
      $('#aeBal').value = lat.ym ? String(lat.val) : '';
    } else {
      $('#aeBal').value = '';
    }
  };
  $('#aeMonth').onchange = syncBalInput;
  syncBalInput();

  $('#aeDelete').hidden = !acct;
  $('#aeErr').hidden = true;
  acctEditDlg.showModal();
  $('#aeName').focus();
}

$('#aeClose').addEventListener('click', () => acctEditDlg.close());
$('#aeCancel').addEventListener('click', () => acctEditDlg.close());
acctEditDlg.addEventListener('click', function(e){ if (e.target === acctEditDlg) acctEditDlg.close(); });

$('#acctEditForm').addEventListener('submit', function(e){
  e.preventDefault();
  if (!isOwn() || !cache[me.id]) return;
  const name = $('#aeName').value.trim().slice(0, 60);
  const type = $('#aeType').value;
  const rawTarget = $('#aeTarget').value.trim();
  const target = rawTarget === '' ? 0 : parseAmount(rawTarget);
  const rawBal = $('#aeBal').value.trim();
  const bal = rawBal === '' ? null : parseAmount(rawBal);
  const ym = $('#aeMonth').value || thisMonth();

  const err = $('#aeErr');
  if (!name){ err.textContent = 'Enter an account name.'; err.hidden = false; $('#aeName').focus(); return; }
  if (!isFinite(target) || target < 0){ err.textContent = 'Target balance must be 0 or more.'; err.hidden = false; $('#aeTarget').focus(); return; }
  if (bal !== null && (!isFinite(bal) || bal < 0)){ err.textContent = 'Balance must be 0 or more.'; err.hidden = false; $('#aeBal').focus(); return; }

  const list = cache[me.id].goals.accounts;
  if (editAcctId){
    const a = list.find(x => x.id === editAcctId);
    if (a){
      a.name = name;
      a.type = type;
      a.target = target;
      if (bal !== null) a.balances[ym] = bal;
    }
  } else {
    const balances = {};
    if (bal !== null) balances[ym] = bal;
    list.push({id:newId('acc'), name:name, type:type, target:target, balances:balances});
  }
  err.hidden = true;
  acctEditDlg.close();
  saveGoals();
  paint();
  Shell.toast(editAcctId ? 'Account updated' : 'Account added');
});

$('#aeDelete').addEventListener('click', function(){
  if (!isOwn() || !cache[me.id] || !editAcctId) return;
  cache[me.id].goals.accounts = cache[me.id].goals.accounts.filter(a => a.id !== editAcctId);
  acctEditDlg.close();
  saveGoals();
  paint();
  Shell.toast('Account deleted');
});

/* ---------- Dialog 2: 30-Second Month-End Balance Check-In (#checkinDlg) ---------- */
const checkinDlg = $('#checkinDlg');

function buildCheckinRows(){
  if (!isOwn() || !cache[me.id]) return;
  const g = cache[me.id].goals;
  const ym = $('#ckMonth').value || thisMonth();
  const body = $('#ckBody');
  body.textContent = '';
  $('#ckErr').hidden = true;

  const totalCount = g.accounts.length + g.debts.length;
  $('#ckHint').textContent = totalCount + (totalCount === 1 ? ' balance' : ' balances') + ' for ' + shortMonthYear(ym);
  $('#ckSave').disabled = totalCount === 0;

  if (!totalCount){
    body.append(h('p', {class:'empty'}, 'Add an account or debt first, then come back for a 30-second monthly check-in.'));
    return;
  }

  const makeRow = function(kind, item, subTxt, prevVal, prevYm, curVal){
    const inp = h('input', {
      type:'text', inputmode:'decimal', autocomplete:'off', class:'num',
      'data-ck-kind':kind, 'data-ck-id':item.id,
      value:curVal != null ? String(curVal) : (prevVal != null ? String(prevVal) : ''),
      placeholder:'0.00',
      'aria-label':item.name + ' balance for ' + longMonth(ym)
    });
    inp.addEventListener('focus', function(){ inp.select(); });
    return h('div', {class:'checkin-row'},
      h('div', {class:'ck-name'}, item.name, h('span', {class:'ck-sub'}, subTxt)),
      h('div', {class:'ck-prev'}, prevYm ? moneyWhole(toCents(prevVal)) + ' (' + shortMonth(prevYm) + ')' : (prevVal != null ? moneyWhole(toCents(prevVal)) : '\u2014')),
      inp
    );
  };

  if (g.accounts.length){
    body.append(
      h('h3', null, 'Savings & Investments'),
      h('div', {class:'checkin-head'}, h('span', null, 'Account'), h('span', null, 'Last recorded'), h('span', null, shortMonthYear(ym)))
    );
    g.accounts.forEach(function(a){
      const existing = Object.prototype.hasOwnProperty.call(a.balances, ym) ? a.balances[ym] : null;
      const prior = prevSnapshot(a.balances, ym) || latestSnapshot(a.balances);
      body.append(makeRow('acct', a, TYPE_LABELS[a.type] || 'Savings', prior.ym ? prior.val : null, prior.ym, existing));
    });
  }

  if (g.debts.length){
    body.append(
      h('h3', null, 'Debts'),
      h('div', {class:'checkin-head'}, h('span', null, 'Debt'), h('span', null, 'Last recorded'), h('span', null, shortMonthYear(ym)))
    );
    g.debts.forEach(function(d){
      const existing = Object.prototype.hasOwnProperty.call(d.balances || {}, ym) ? d.balances[ym] : null;
      const prior = prevSnapshot(d.balances || {}, ym);
      const prevVal = prior ? prior.val : d.balance;
      const prevYm = prior ? prior.ym : null;
      body.append(makeRow('debt', d, (d.apr > 0 ? d.apr + '% APR' : '0% APR') + ' \u00B7 Min ' + moneyWhole(toCents(d.minPayment)), prevVal, prevYm, existing != null ? existing : d.balance));
    });
  }
}

function openCheckinDlg(){
  if (!isOwn() || !cache[me.id]) return;
  populateMonthSelect($('#ckMonth'), thisMonth());
  buildCheckinRows();
  checkinDlg.showModal();
  const firstInp = $('#ckBody input');
  if (firstInp){ firstInp.focus(); firstInp.select(); }
}

$('#ckMonth').addEventListener('change', buildCheckinRows);
$('#ckClose').addEventListener('click', () => checkinDlg.close());
$('#ckCancel').addEventListener('click', () => checkinDlg.close());
checkinDlg.addEventListener('click', function(e){ if (e.target === checkinDlg) checkinDlg.close(); });

$('#checkinForm').addEventListener('submit', function(e){
  e.preventDefault();
  if (!isOwn() || !cache[me.id]) return;
  const g = cache[me.id].goals;
  const ym = $('#ckMonth').value || thisMonth();
  const inputs = Array.from(document.querySelectorAll('#ckBody input[data-ck-id]'));
  const updates = [];

  for (let i = 0; i < inputs.length; i++){
    const inp = inputs[i];
    const raw = inp.value.trim();
    if (raw === '') continue;
    const val = parseAmount(raw);
    if (!isFinite(val) || val < 0){
      $('#ckErr').textContent = 'Enter a valid balance of 0 or more for every row.';
      $('#ckErr').hidden = false;
      inp.focus();
      inp.select();
      return;
    }
    updates.push({kind:inp.getAttribute('data-ck-kind'), id:inp.getAttribute('data-ck-id'), val:val});
  }

  updates.forEach(function(u){
    if (u.kind === 'acct'){
      const a = g.accounts.find(x => x.id === u.id);
      if (a) a.balances[ym] = u.val;
    } else if (u.kind === 'debt'){
      const d = g.debts.find(x => x.id === u.id);
      if (d){
        if (!d.balances || typeof d.balances !== 'object') d.balances = {};
        d.balances[ym] = u.val;
        // Update live current balance if checking in for the latest or current month
        const latestYm = latestSnapshot(d.balances).ym;
        if (!latestYm || ym >= latestYm || ym === thisMonth()){
          d.balance = u.val;
        }
      }
    }
  });

  $('#ckErr').hidden = true;
  checkinDlg.close();
  saveGoals();
  paint();
  Shell.toast('Balances saved for ' + shortMonthYear(ym));
});

/* ---------- Dialog 3: Add / Edit Debt (#debtEditDlg) ---------- */
const debtEditDlg = $('#debtEditDlg');
function openDebtDlg(id){
  if (!isOwn() || !cache[me.id]) return;
  editDebtId = id || null;
  const d = id ? cache[me.id].goals.debts.find(x => x.id === id) : null;

  $('#debtEditTitle').textContent = d ? 'Edit debt' : 'Add debt';
  $('#deName').value = d ? d.name : '';
  $('#deBal').value = d ? String(d.balance) : '';
  $('#deApr').value = d ? String(d.apr) : '';
  $('#deMin').value = d ? String(d.minPayment) : '';
  $('#deDelete').hidden = !d;
  $('#deErr').hidden = true;
  debtEditDlg.showModal();
  $('#deName').focus();
}

$('#deClose').addEventListener('click', () => debtEditDlg.close());
$('#deCancel').addEventListener('click', () => debtEditDlg.close());
debtEditDlg.addEventListener('click', function(e){ if (e.target === debtEditDlg) debtEditDlg.close(); });

$('#debtEditForm').addEventListener('submit', function(e){
  e.preventDefault();
  if (!isOwn() || !cache[me.id]) return;
  const name = $('#deName').value.trim().slice(0, 60);
  const bal = parseAmount($('#deBal').value);
  const apr = parseApr($('#deApr').value);
  const minPay = parseAmount($('#deMin').value);
  const err = $('#deErr');

  if (!name){ err.textContent = 'Enter a debt name.'; err.hidden = false; $('#deName').focus(); return; }
  if (!isFinite(bal) || bal < 0){ err.textContent = 'Enter a current balance of 0 or more.'; err.hidden = false; $('#deBal').focus(); return; }
  if (!isFinite(apr) || apr < 0){ err.textContent = 'Enter an APR between 0 and 100 (e.g. 24.99).'; err.hidden = false; $('#deApr').focus(); return; }
  if (!isFinite(minPay) || minPay < 0){ err.textContent = 'Enter a minimum monthly payment of 0 or more.'; err.hidden = false; $('#deMin').focus(); return; }

  const list = cache[me.id].goals.debts;
  const curYm = thisMonth();
  if (editDebtId){
    const d = list.find(x => x.id === editDebtId);
    if (d){
      d.name = name;
      d.balance = bal;
      d.apr = apr;
      d.minPayment = minPay;
      if (!d.balances || typeof d.balances !== 'object') d.balances = {};
      d.balances[curYm] = bal;
      // If custom payment was below the new minimum, clamp it cleanly
      if (sim.customPayments[d.id] != null && sim.customPayments[d.id] < minPay){
        sim.customPayments[d.id] = minPay;
      }
    }
  } else {
    const balances = {};
    balances[curYm] = bal;
    list.push({id:newId('debt'), name:name, balance:bal, apr:apr, minPayment:minPay, balances:balances});
  }

  err.hidden = true;
  debtEditDlg.close();
  saveGoals();
  paint();
  Shell.toast(editDebtId ? 'Debt updated' : 'Debt added');
});

$('#deDelete').addEventListener('click', function(){
  if (!isOwn() || !cache[me.id] || !editDebtId) return;
  cache[me.id].goals.debts = cache[me.id].goals.debts.filter(d => d.id !== editDebtId);
  delete sim.customPayments[editDebtId];
  debtEditDlg.close();
  saveGoals();
  paint();
  Shell.toast('Debt deleted');
});

/* ---------- sub-view tabs & global listeners ---------- */
const goalTabBtns = Array.from(document.querySelectorAll('#goalTabs [role="tab"]'));
goalTabBtns.forEach(function(btn, i){
  btn.addEventListener('click', function(){ pickView(btn.getAttribute('data-view')); });
  btn.addEventListener('keydown', function(e){
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const nx = goalTabBtns[(i + (e.key === 'ArrowRight' ? 1 : goalTabBtns.length - 1)) % goalTabBtns.length];
    pickView(nx.getAttribute('data-view'));
    nx.focus();
  });
});

if (window.ResizeObserver){
  let resizeTimer = null;
  new ResizeObserver(function(){
    const box = $('#goalsView');
    const w = box ? box.clientWidth : 0;
    if (!w || w === lastWidth) return;
    const first = !lastWidth;
    lastWidth = w;
    if (first) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function(){
      if (!cache[who]) return;
      if (activeView === 'debt' && liveDebtRefs) syncDebtLive();
      else paint();
    }, 150);
  }).observe($('#goalsView'));
}

document.addEventListener('visibilitychange', function(){
  if (!document.hidden && me && who && !loading[who] && !dirty && !writing && !saveFailed && cache[who] && Date.now() - cache[who].at > 30000){
    if (who === ALL_ID) fetchAll();
    else fetchPerson(who);
  }
});

const repaintOnTheme = function(){
  if (!cache[who]) return;
  if (activeView === 'debt' && liveDebtRefs) syncDebtLive();
  else paint();
};
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', repaintOnTheme);
window.addEventListener('ledger:theme', repaintOnTheme);

/* ---------- start ---------- */
function onEnter(user){
  me = user;
  myName = Shell.nameOf(user);
  who = user.id;
  cache = {};
  loading = {};
  failedFor = null;
  dirty = false;
  writing = false;
  saveFailed = false;
  editingSavingsGoal = false;
  resetWhatIf();
  people = [{user_id:user.id, name:myName}];
  $('#goalsView').textContent = '';
  renderWhoTabs();
  renderGoalTabs();
  paintStatus();
  fetchPerson(who);
  Shell.members().then(function(list){
    if (me !== user || !list.some(m => m.user_id === user.id)) return;
    people = list.slice().sort((a, b) => a.user_id === user.id ? -1 : b.user_id === user.id ? 1 : a.name.localeCompare(b.name));
    const self = people.find(m => m.user_id === user.id);
    if (self) myName = self.name;
    renderWhoTabs();
    if (cache[who]) paint();
  });
}

function onLeave(){
  me = null;
  myName = '';
  who = null;
  people = [];
  cache = {};
  loading = {};
  failedFor = null;
  dirty = false;
  writing = false;
  saveFailed = false;
  liveDebtRefs = null;
  resetWhatIf();
  hideTip();
  $('#goalsView').textContent = '';
  renderWhoTabs();
  paintStatus();
}

Shell.start({
  page:'goals',
  onEnter:onEnter,
  onLeave:onLeave,
  hasUnsaved:function(){ return Boolean(dirty || writing || saveFailed); }
});
})();
