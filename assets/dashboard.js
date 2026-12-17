/* Budget ledger: the Dashboard page. Read-only charts for each person on the ledger. */
(function(){
'use strict';
const Shell = window.Shell, sb = Shell.sb, $ = Shell.$, h = Shell.h, s = Shell.s, settle = Shell.settle;

/* ---------- dates and money ---------- */
const pad = n => String(n).padStart(2, '0');
const thisMonth = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1); };
function shiftMonth(ym, delta){
  let y = +ym.slice(0, 4), m = +ym.slice(5, 7) + delta;
  while (m < 1){ m += 12; y--; } while (m > 12){ m -= 12; y++; }
  return y + '-' + pad(m);
}
const monthName = (ym, o) => new Date(+ym.slice(0, 4), +ym.slice(5, 7) - 1, 1).toLocaleDateString('en-US', o || {month:'long'});
const shortMonth = ym => monthName(ym, {month:'short'});
const longMonth = ym => monthName(ym, {month:'long', year:'numeric'});
const fmt = new Intl.NumberFormat('en-US', {style:'currency', currency:'USD'});
const money = cents => fmt.format(cents / 100);
function compact(d){                       // axis ticks and short labels, in dollars
  const f = (v, u) => '$' + (Math.round(v * 10) / 10).toString() + u;
  if (d >= 1e6) return f(d / 1e6, 'M');
  if (d >= 1000) return f(d / 1000, 'K');
  return '$' + (Number.isInteger(d) ? d : d.toFixed(2));
}
function niceScale(top){                   // top in dollars -> {max, step} on clean numbers
  if (!(top > 0)) return {max:100, step:25};
  const pow = Math.pow(10, Math.floor(Math.log10(top / 5)));
  const step = [1, 2, 2.5, 5, 10].map(k => k * pow).find(st => top / st <= 5);
  return {max:Math.ceil(top / step - 1e-9) * step, step:step};
}
const compactMoney = cents => '$' + Math.round(cents / 100).toLocaleString('en-US');
const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/* ---------- state ---------- */
const ALL_ID = '__all__';
const AI_CACHE_PREFIX = 'ledger_ai_';
let me = null, myName = '', people = [], who = null, range = 6, focus = thisMonth(), cmpMode = 'dollar';
let cache = {}, loading = {}, failedFor = null, lastWidth = 0, aiState = {};

/* ---------- data ---------- */
const toDollars = cents => Math.round(cents) / 100;
const round2 = n => Math.round(n * 100) / 100;
const isGoalRole = role => role === 'save' || role === 'debt';

function parse(rows){
  const cats = list => (Array.isArray(list) ? list : []).filter(c => c && c.id && c.name).map(c => ({
    id:String(c.id), name:String(c.name), kind:c.kind === 'income' ? 'income' : 'expense',
    budget:+c.budget > 0 ? Math.round(+c.budget * 100) : 0,
    role:c.kind === 'income' ? 'spend' : Shell.normRole(c.role),
    priority:Boolean(c.priority)}));
  // Someone who has never changed their categories has none saved: they are on the starter set.
  const p = {cats:cats(Shell.starterSettings().categories), months:{}, goals:Shell.normGoals(null), at:Date.now()};
  rows.forEach(function(r){
    const b = (r && r.body) || {};
    if (r.key === 'settings'){
      p.cats = cats(b.categories);
    } else if (r.key === 'goals'){
      p.goals = Shell.normGoals(b);
    } else if (/^m-\d{4}-\d{2}$/.test(r.key)){
      p.months[r.key.slice(2)] = (Array.isArray(b.items) ? b.items : []).filter(i => i && isFinite(+i.amount)).map(i => ({
        amount:Math.round(+i.amount * 100), kind:i.kind === 'income' ? 'income' : 'expense', cat:String(i.categoryId || ''),
        date:typeof i.date === 'string' ? i.date : '', note:i.note ? String(i.note) : ''}));
    }
  });
  return p;
}
function buildCombined(){
  const catMap = new Map(), months = {};
  const accounts = [], debts = [];
  let monthlySavingsTarget = 0;
  const normId = (kind, name) => 'n:' + kind + ':' + name.trim().toLowerCase();
  people.forEach(function(member){
    const p = cache[member.user_id];
    if (!p) return;
    const localLookup = {};
    p.cats.forEach(function(c){
      const nid = normId(c.kind, c.name);
      localLookup[c.kind + '|' + c.id] = nid;
      if (!catMap.has(nid)){
        catMap.set(nid, {id:nid, name:c.name, kind:c.kind, budget:c.budget, role:c.role, priority:c.priority});
      } else {
        const ex = catMap.get(nid);
        ex.budget += c.budget;
        if (ex.role === 'spend' && c.role !== 'spend') ex.role = c.role;
        ex.priority = ex.priority || c.priority;
      }
    });
    Object.keys(p.months).forEach(function(ym){
      if (!months[ym]) months[ym] = [];
      p.months[ym].forEach(function(it){
        const mapped = localLookup[it.kind + '|' + it.cat] || '';
        months[ym].push({amount:it.amount, kind:it.kind, cat:mapped, date:it.date, note:it.note, owner:member.name});
      });
    });
    if (p.goals){
      monthlySavingsTarget += p.goals.monthlySavingsTarget || 0;
      (p.goals.accounts || []).forEach(function(a){
        accounts.push({id:member.user_id + ':' + a.id, name:a.name, type:a.type, target:a.target, balances:a.balances, owner:member.name});
      });
      (p.goals.debts || []).forEach(function(d){
        debts.push({id:member.user_id + ':' + d.id, name:d.name, balance:d.balance, apr:d.apr, minPayment:d.minPayment, balances:d.balances, owner:member.name});
      });
    }
  });
  const goals = {monthlySavingsTarget:round2(monthlySavingsTarget), accounts:accounts, debts:debts};
  return {cats:Array.from(catMap.values()), months:months, goals:goals, at:Date.now(), combined:true};
}
// Which category line an entry belongs to; entries whose category no longer exists count as Uncategorized.
function keyOf(p, i){
  if (!p.valid) p.valid = new Set(p.cats.map(c => c.kind + '|' + c.id));
  const k = i.kind + '|' + i.cat;
  return p.valid.has(k) ? k : i.kind + '|';
}
function stats(p, ym){
  const out = {inc:0, exp:0, spent:0, saved:0, debt:0, by:{}}, valid = {}, roleByKey = {};
  p.cats.forEach(c => {
    const k = c.kind + '|' + c.id;
    valid[k] = true;
    if (c.kind === 'expense') roleByKey[k] = c.role || 'spend';
  });
  (p.months[ym] || []).forEach(function(i){
    let k = i.kind + '|' + i.cat; if (!valid[k]) k = i.kind + '|';
    if (i.kind === 'income'){
      out.inc += i.amount;
    } else {
      out.exp += i.amount;
      const role = roleByKey[k] || 'spend';
      if (role === 'save') out.saved += i.amount;
      else if (role === 'debt') out.debt += i.amount;
      else out.spent += i.amount;
    }
    out.by[k] = (out.by[k] || 0) + i.amount;
  });
  return out;
}
function model(p){
  const end = thisMonth(), ms = [];
  for (let i = range - 1; i >= 0; i--) ms.push(shiftMonth(end, -i));
  const prev = shiftMonth(focus, -1), st = {};
  ms.concat(prev).forEach(m => { if (!st[m]) st[m] = stats(p, m); });
  // Priority categories sort cleanly to the top while preserving relative order within each group.
  const ex = p.cats.filter(c => c.kind === 'expense').slice().sort((a, b) => (b.priority ? 1 : 0) - (a.priority ? 1 : 0));
  const rows = ex.map(c => ({key:'expense|' + c.id, name:c.name, budget:c.budget, role:c.role || 'spend', priority:Boolean(c.priority)}));
  if (ms.concat(prev).some(m => st[m].by['expense|'])) rows.push({key:'expense|', name:'Uncategorized', budget:0, role:'spend', priority:false});
  const spendEx = ex.filter(c => (c.role || 'spend') === 'spend');
  const budget = spendEx.reduce((a, c) => a + c.budget, 0);
  const totalBudget = ex.reduce((a, c) => a + c.budget, 0);
  const budgeted = m => spendEx.reduce((a, c) => a + (c.budget ? (st[m].by['expense|' + c.id] || 0) : 0), 0);
  const any = ms.concat(prev).some(m => st[m].inc || st[m].exp);
  const logged = ms.filter(m => (p.months[m] || []).length > 0);   // months with at least one entry of any kind
  const hasGoalCats = ex.some(c => isGoalRole(c.role));
  return {ms:ms, prev:prev, st:st, rows:rows, budget:budget, totalBudget:totalBudget, budgeted:budgeted, any:any, logged:logged, hasGoalCats:hasGoalCats};
}

/* ---------- deterministic analytics, instant signals & AI digest ---------- */
function monthPace(ym){
  const isCurrent = ym === thisMonth();
  const daysInMonth = new Date(+ym.slice(0, 4), +ym.slice(5, 7), 0).getDate();
  const day = isCurrent ? Math.min(daysInMonth, Math.max(1, new Date().getDate())) : daysInMonth;
  return {day:day, daysInMonth:daysInMonth, isCurrentMonth:isCurrent};
}
function recentLogged(M, ym, count){
  const upTo = M.logged.filter(m => m <= ym);
  const pool = upTo.length ? upTo : M.logged;
  return pool.slice(-count);
}
function analyzeCategories(M, ym, pace){
  const rec3 = recentLogged(M, ym, 3);
  const logLen = M.logged.length;
  return M.rows.map(function(r){
    const cur = M.st[ym].by[r.key] || 0;
    const totalRange = M.ms.reduce((a, m) => a + (M.st[m].by[r.key] || 0), 0);
    const avgAll = logLen ? Math.round(totalRange / logLen) : 0;
    const avg3m = rec3.length ? Math.round(rec3.reduce((a, m) => a + (M.st[m].by[r.key] || 0), 0) / rec3.length) : 0;
    let monthsOver = 0, monthsUnder20 = 0;
    if (r.budget > 0){
      M.logged.forEach(function(m){
        const v = M.st[m].by[r.key] || 0;
        if (v > r.budget) monthsOver++;
        if (v <= r.budget * 0.8) monthsUnder20++;
      });
    }
    const proj = (pace.isCurrentMonth && pace.day < pace.daysInMonth && cur > 0)
      ? Math.round(cur / pace.day * pace.daysInMonth) : null;
    return {
      key:r.key, name:r.name, role:r.role, priority:r.priority, budget:r.budget,
      cur:cur, proj:proj, avg3m:avg3m, avgAll:avgAll, totalRange:totalRange,
      monthsOver:monthsOver, monthsUnder20:monthsUnder20, loggedMonths:logLen
    };
  });
}
function goalsSnapshot(goals, ym){
  const g = goals || Shell.normGoals(null);
  let totalInvestedSaved = 0;
  (g.accounts || []).forEach(function(a){
    const keys = Object.keys(a.balances || {}).sort();
    if (!keys.length) return;
    let picked = null;
    for (let i = keys.length - 1; i >= 0; i--){
      if (keys[i] <= ym){ picked = keys[i]; break; }
    }
    if (!picked) picked = keys[keys.length - 1];
    totalInvestedSaved += (+a.balances[picked] || 0);
  });
  const activeDebts = (g.debts || []).filter(d => d && d.balance > 0);
  const totalDebt = activeDebts.reduce((a, d) => a + d.balance, 0);
  let highestAprDebt = null, smallestDebt = null;
  if (activeDebts.length){
    const byApr = activeDebts.slice().sort((a, b) => b.apr - a.apr || b.balance - a.balance);
    const byBal = activeDebts.slice().sort((a, b) => a.balance - b.balance || b.apr - a.apr);
    highestAprDebt = {name:byApr[0].name, balance:round2(byApr[0].balance), apr:byApr[0].apr, minPayment:round2(byApr[0].minPayment)};
    smallestDebt = {name:byBal[0].name, balance:round2(byBal[0].balance), apr:byBal[0].apr, minPayment:round2(byBal[0].minPayment)};
  }
  const hasAny = (g.monthlySavingsTarget > 0) || (g.accounts && g.accounts.length > 0) || (g.debts && g.debts.length > 0);
  return {
    hasAny:hasAny,
    monthlySavingsTarget:round2(g.monthlySavingsTarget || 0),
    totalInvestedSaved:round2(totalInvestedSaved),
    totalDebt:round2(totalDebt),
    highestAprDebt:highestAprDebt,
    smallestDebt:smallestDebt
  };
}
function topMerchants(p, M, ym){
  const roleByKey = {};
  p.cats.forEach(c => { if (c.kind === 'expense') roleByKey['expense|' + c.id] = c.role || 'spend'; });
  const collect = function(months){
    const map = new Map();
    months.forEach(function(m){
      (p.months[m] || []).forEach(function(it){
        if (it.kind !== 'expense') return;
        const k = keyOf(p, it);
        if ((roleByKey[k] || 'spend') !== 'spend') return;
        const clean = (it.note || '').trim().replace(/\s+/g, ' ');
        if (!clean) return;
        const key = clean.toLowerCase();
        if (!map.has(key)) map.set(key, {note:clean.slice(0, 80), cents:0, count:0});
        const rec = map.get(key);
        rec.cents += it.amount; rec.count++;
      });
    });
    return Array.from(map.values()).sort((a, b) => b.cents - a.cents || b.count - a.count).slice(0, 6)
      .map(x => ({note:x.note, total:toDollars(x.cents), count:x.count}));
  };
  const inFocus = collect([ym]);
  return inFocus.length ? inFocus : collect(M.ms);
}
function computeSignals(p, M, analyzed, pace, gSnap){
  const signals = [];
  const cur = M.st[focus], focName = monthName(focus);
  const left = cur.inc - cur.exp;
  const spendBudgeted = analyzed.filter(c => c.role === 'spend' && c.budget > 0);

  // 1. Spending categories consistently over budget (>= 3 logged months), or pacing over this month
  const overStreak = spendBudgeted.filter(c => c.monthsOver >= 3)
    .sort((a, b) => b.monthsOver - a.monthsOver || (b.avgAll - b.budget) - (a.avgAll - a.budget));
  if (overStreak.length){
    const c = overStreak[0];
    signals.push({
      cls:'sig-warn', icon:'\u26A0\uFE0F',
      lead:c.name,
      body:' ran over its ' + compactMoney(c.budget) + ' budget in ' + c.monthsOver + ' of ' + c.loggedMonths + ' logged months (avg ' + compactMoney(c.avgAll) + '/mo). Trim spend or raise the budget.'
    });
  } else {
    const overNow = spendBudgeted.filter(c => c.cur > c.budget).sort((a, b) => (b.cur - b.budget) - (a.cur - a.budget));
    if (overNow.length){
      const c = overNow[0];
      signals.push({
        cls:'sig-warn', icon:'\u26A0\uFE0F',
        lead:c.name,
        body:' is ' + money(c.cur - c.budget) + ' over its ' + money(c.budget) + ' budget in ' + focName + '.'
      });
    } else if (pace.isCurrentMonth && pace.day >= 5 && pace.day < pace.daysInMonth){
      const pacingOver = spendBudgeted.filter(c => c.proj && c.proj > c.budget * 1.15)
        .sort((a, b) => (b.proj - b.budget) - (a.proj - a.budget));
      if (pacingOver.length){
        const c = pacingOver[0];
        signals.push({
          cls:'sig-warn', icon:'\u26A0\uFE0F',
          lead:c.name,
          body:' is pacing toward ' + compactMoney(c.proj) + ' this month vs. its ' + compactMoney(c.budget) + ' budget (day ' + pace.day + ' of ' + pace.daysInMonth + ').'
        });
      }
    }
  }

  // 2. Savings / debt goals met or exceeded this month
  const goalHits = analyzed.filter(c => isGoalRole(c.role) && c.budget > 0 && c.cur >= c.budget)
    .sort((a, b) => (b.cur - b.budget) - (a.cur - a.budget));
  if (goalHits.length === 1){
    const g = goalHits[0];
    const kindTxt = g.role === 'debt' ? 'payoff target' : 'savings goal';
    signals.push({
      cls:'sig-good', icon:'\u2728',
      lead:g.name,
      body:g.cur > g.budget
        ? ' beat its ' + money(g.budget) + ' ' + kindTxt + ' by ' + money(g.cur - g.budget) + ' in ' + focName + '!'
        : ' hit its ' + money(g.budget) + ' ' + kindTxt + ' in ' + focName + '!'
    });
  } else if (goalHits.length > 1){
    const totalHit = goalHits.reduce((a, g) => a + g.cur, 0);
    signals.push({
      cls:'sig-good', icon:'\u2728',
      lead:goalHits.length + ' savings & debt goals met',
      body:' in ' + focName + ' (' + goalHits.slice(0, 3).map(g => g.name).join(', ') + '), totaling ' + money(totalHit) + '.'
    });
  } else if (gSnap.monthlySavingsTarget > 0 && (cur.saved + cur.debt) >= Math.round(gSnap.monthlySavingsTarget * 100)){
    signals.push({
      cls:'sig-good', icon:'\u2728',
      lead:'Monthly savings goal reached',
      body:' \u2014 ' + money(cur.saved + cur.debt) + ' saved & put toward debt vs. your ' + money(Math.round(gSnap.monthlySavingsTarget * 100)) + ' target in ' + focName + '.'
    });
  } else if (cur.inc > 0 && (cur.saved + cur.debt) > 0){
    const rate = Math.round((cur.saved + cur.debt) / cur.inc * 1000) / 10;
    signals.push({
      cls:'sig-good', icon:'\u2728',
      lead:rate.toFixed(1).replace(/\.0$/, '') + '% savings & payoff rate',
      body:' in ' + focName + ' (' + money(cur.saved + cur.debt) + ' put toward savings and debt).'
    });
  }

  // 3. Spending categories consistently >= 20% under budget (>= 3 logged months)
  const underStreak = spendBudgeted.filter(c => c.monthsUnder20 >= 3)
    .sort((a, b) => (b.budget - b.avgAll) - (a.budget - a.avgAll));
  if (underStreak.length){
    const c = underStreak[0];
    const room = Math.max(0, c.budget - c.avgAll);
    signals.push({
      cls:'sig-info', icon:'\uD83D\uDCA1',
      lead:c.name,
      body:' stayed 20%+ under its ' + compactMoney(c.budget) + ' budget in ' + c.monthsUnder20 + ' of ' + c.loggedMonths + ' logged months (avg ' + compactMoney(c.avgAll) + '). Reallocate ~' + compactMoney(room) + '/mo toward savings or debt.'
    });
  }

  // 4. Highest-APR debt + net leftover cash opportunity
  if (gSnap.highestAprDebt){
    const d = gSnap.highestAprDebt;
    const balCents = Math.round(d.balance * 100);
    if (left > 0){
      signals.push({
        cls:'sig-info', icon:'\uD83C\uDFAF',
        lead:d.name + ' (' + d.apr + '% APR)',
        body:' carries ' + money(balCents) + '. Directing part of your ' + money(left) + ' leftover cash in ' + focName + ' here saves high-rate interest.'
      });
    } else {
      signals.push({
        cls:'sig-info', icon:'\uD83C\uDFAF',
        lead:d.name + ' (' + d.apr + '% APR)',
        body:' is your highest-rate debt at ' + money(balCents) + ' (' + money(Math.round(d.minPayment * 100)) + '/mo minimum).'
      });
    }
  }

  // Fill up to 4 if we have room and a second over-budget streak or negative net cash flow
  if (signals.length < 4 && overStreak.length > 1){
    const c = overStreak[1];
    signals.push({
      cls:'sig-warn', icon:'\u26A0\uFE0F',
      lead:c.name,
      body:' also exceeded its ' + compactMoney(c.budget) + ' budget in ' + c.monthsOver + ' of ' + c.loggedMonths + ' logged months (avg ' + compactMoney(c.avgAll) + '/mo).'
    });
  }
  if (signals.length < 4 && left < 0){
    signals.push({
      cls:'sig-warn', icon:'\u26A0\uFE0F',
      lead:'Short by ' + money(-left) + ' in ' + focName,
      body:' \u2014 total outflows exceeded income this month.'
    });
  }
  if (!signals.length){
    signals.push({
      cls:'sig-info', icon:'\u2713',
      lead:'Looking steady in ' + focName,
      body:' \u2014 no over-budget streaks flagged. Add category budgets or savings/debt goals to unlock more signals.'
    });
  }
  return signals.slice(0, 4);
}
function buildAiPayload(p, M, scopeName, analyzed, pace, gSnap){
  const cur = M.st[focus];
  const rec3 = recentLogged(M, focus, 3);
  const netLeft = cur.inc - cur.exp;
  const totals = {
    income:toDollars(cur.inc),
    spent:toDollars(cur.spent),
    saved:toDollars(cur.saved),
    debtPaid:toDollars(cur.debt),
    netLeft:toDollars(netLeft)
  };
  if (cur.inc > 0){
    totals.savingsPayoffRatePct = Math.round((cur.saved + cur.debt) / cur.inc * 1000) / 10;
  }
  if (rec3.length){
    totals.avg3mSpent = toDollars(Math.round(rec3.reduce((a, m) => a + M.st[m].spent, 0) / rec3.length));
    totals.avg3mIncome = toDollars(Math.round(rec3.reduce((a, m) => a + M.st[m].inc, 0) / rec3.length));
  }
  const categories = analyzed
    .filter(c => c.cur > 0 || c.budget > 0 || c.avg3m > 0 || c.totalRange > 0)
    .slice()
    .sort((a, b) => (b.priority ? 1 : 0) - (a.priority ? 1 : 0) || Math.max(b.cur, b.budget, b.avg3m) - Math.max(a.cur, a.budget, a.avg3m))
    .slice(0, 30)
    .map(function(c){
      const item = {
        name:c.name.slice(0, 80),
        role:c.role,
        priority:c.priority,
        budget:toDollars(c.budget),
        cur:toDollars(c.cur)
      };
      if (c.proj !== null) item.proj = toDollars(c.proj);
      if (rec3.length) item.avg3m = toDollars(c.avg3m);
      if (c.budget > 0){
        item.monthsOver = c.monthsOver;
        item.monthsUnder20 = c.monthsUnder20;
      }
      if (c.loggedMonths > 0) item.loggedMonths = c.loggedMonths;
      return item;
    });
  const payload = {
    scope:String(scopeName || 'Budget').trim().slice(0, 80) || 'Budget',
    focusMonth:focus,
    rangeMonths:range,
    pace:pace,
    totals:totals,
    categories:categories
  };
  const merchants = topMerchants(p, M, focus);
  if (merchants.length) payload.topMerchants = merchants;
  if (gSnap.hasAny){
    payload.goals = {
      monthlySavingsTarget:gSnap.monthlySavingsTarget,
      totalInvestedSaved:gSnap.totalInvestedSaved,
      totalDebt:gSnap.totalDebt,
      highestAprDebt:gSnap.highestAprDebt,
      smallestDebt:gSnap.smallestDebt
    };
  }
  return payload;
}
function hashStr(str){
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < str.length; i++){
    const c = str.charCodeAt(i);
    h1 ^= c; h1 = Math.imul(h1, 0x01000193);
    h2 ^= c; h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}
function readAiCache(key){
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.data && typeof parsed.data.headline === 'string' && Array.isArray(parsed.data.slowDown) && Array.isArray(parsed.data.budgetTweaks) && Array.isArray(parsed.data.wins)){
      return parsed.data;
    }
  } catch (e) {}
  return null;
}
function writeAiCache(key, data){
  try {
    localStorage.setItem(key, JSON.stringify({data:data, at:Date.now()}));
  } catch (e) {}
}
async function fetchPerson(id, quiet){
  const forMe = me;
  loading[id] = true; if (failedFor === id) failedFor = null;
  if (!quiet && who === id) paint();
  // Your own rows come straight from the table. Someone else's come through the
  // database's shared-read function, which only answers for people on the ledger.
  const q = id === forMe.id ? sb.from('ledger_docs').select('key,body').eq('user_id', id) : sb.rpc('ledger_read', {target:id});
  const res = await settle(q);
  if (me !== forMe) return false;
  delete loading[id];
  if (res.error || !Array.isArray(res.data)){ if (!cache[id]) failedFor = id; if (!quiet && who === id) paint(); return false; }
  cache[id] = parse(res.data);
  if (!quiet && who === id) paint();
  return true;
}
async function fetchAll(){
  const forMe = me;
  loading[ALL_ID] = true; if (failedFor === ALL_ID) failedFor = null;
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
    people.forEach(function(p){ cache[p.user_id] = parse(grouped[p.user_id] || []); });
    cache[ALL_ID] = buildCombined();
    delete loading[ALL_ID];
    if (who === ALL_ID) paint();
    return;
  }
  // Fallback if ledger_read_all is not available: fetch each member individually.
  const results = await Promise.all(people.map(p => fetchPerson(p.user_id, true)));
  if (me !== forMe) return;
  delete loading[ALL_ID];
  if (results.some(Boolean)) cache[ALL_ID] = buildCombined();
  else if (!cache[ALL_ID]) failedFor = ALL_ID;
  if (who === ALL_ID) paint();
}

/* ---------- tooltip ---------- */
const tip = $('#tip');
function hideTip(){ tip.hidden = true; }
function showTip(title, rows, x, y){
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

/* ---------- column chart ----------
   o: {label, months, values:[[cents per month] per series], colors:[...], height,
       split (cents: paint the part of a column above this in the over-budget colour),
       line (cents: reference line), mini, focus, onPick(ym), tip(i) -> rows, aria(i)} */
function columns(box, o){
  box.textContent = '';
  const W = Math.max(220, Math.floor(box.clientWidth)), H = o.height;
  const mL = o.mini ? 0 : 46, mR = o.mini ? 0 : 4, mT = o.mini ? 30 : 16, mB = o.mini ? 18 : 36;
  const pw = W - mL - mR, ph = H - mT - mB, n = o.months.length, band = pw / n, y0 = mT + ph;
  let top = o.line || 0;
  o.values.forEach(v => v.forEach(c => { if (c > top) top = c; }));
  const sc = niceScale(top / 100), max = o.mini ? Math.max(top / 100, 1) : sc.max;
  const y = c => y0 - (c / 100) / max * ph;
  const svg = s('svg', {viewBox:'0 0 ' + W + ' ' + H, role:'group', 'aria-label':o.label});
  const fi = o.focus ? o.months.indexOf(o.focus) : -1;
  if (fi >= 0 && !o.mini) svg.append(s('rect', {x:mL + fi * band, y:mT - 8, width:band, height:ph + 8, class:'focusband'}));
  if (!o.mini){
    for (let t = sc.step; t <= sc.max + 1e-9; t += sc.step){
      const yy = Math.round(y(t * 100)) + .5;
      svg.append(s('line', {x1:mL, x2:W - mR, y1:yy, y2:yy, class:'grid'}), s('text', {x:mL - 8, y:yy + 4, 'text-anchor':'end'}, compact(t)));
    }
    svg.append(s('text', {x:mL - 8, y:y0 + 4, 'text-anchor':'end'}, '$0'));
  }
  const k = o.values.length, gap = 2;
  const bw = Math.max(3, Math.min(o.mini ? 14 : 24, Math.floor((band - (o.mini ? 4 : 10) - gap * (k - 1)) / k)));
  const gw = k * bw + (k - 1) * gap;
  const bar = function(x, yt, yb, color, round){
    const hgt = yb - yt; if (hgt <= 0) return null;
    const r = round ? Math.min(4, bw / 2, hgt) : 0;
    return s('path', {class:'bar', fill:color, d:'M' + x + ',' + yb + 'V' + (yt + r) + 'Q' + x + ',' + yt + ' ' + (x + r) + ',' + yt + 'H' + (x + bw - r) + 'Q' + (x + bw) + ',' + yt + ' ' + (x + bw) + ',' + (yt + r) + 'V' + yb + 'Z'});
  };
  const add = (g, b) => { if (b) g.append(b); };
  let peak = -1, peakV = 0;
  o.months.forEach(function(m, i){
    const g = s('g', {class:'col'});
    const x0 = mL + i * band + (band - gw) / 2;
    o.values.forEach(function(v, j){
      const c = v[i], x = x0 + j * (bw + gap);
      if (c > 0){
        let yt = Math.min(y(c), y0 - 2);
        if (o.split && c > o.split && y0 - y(o.split) > 6){
          yt = Math.min(yt, y(o.split) - 5);           // keep the over-budget cap tall enough to see
          add(g, bar(x, y(o.split) + 1, y0, o.colors[j], false)); add(g, bar(x, yt, y(o.split) - 1, css('--c-over'), true));
        } else add(g, bar(x, yt, y0, o.split && c > o.split ? css('--c-over') : o.colors[j], true));
      }
      if (c > peakV){ peakV = c; peak = i; }
    });
    const hit = s('rect', {x:mL + i * band, y:0, width:band, height:H, class:'hit', 'aria-label':o.aria ? o.aria(i) : null});
    if (o.onPick){
      hit.setAttribute('role', 'button'); hit.setAttribute('tabindex', '0');
      hit.addEventListener('click', function(){ o.onPick(m); });
      hit.addEventListener('keydown', function(e){ if (e.key === 'Enter' || e.key === ' '){ e.preventDefault(); o.onPick(m); } });
    }
    if (o.tip) bindTip(hit, longMonth(m), function(){ return o.tip(i); });
    g.append(hit); svg.append(g);
    // month labels: every one when there is room, otherwise every other, always the last
    if (o.mini){
      if (i === 0 || i === n - 1) svg.append(s('text', {x:i === 0 ? 0 : W, y:H - 4, 'text-anchor':i === 0 ? 'start' : 'end'}, shortMonth(m)));
    } else if (band >= 30 || (n - 1 - i) % 2 === 0){
      const cx = mL + i * band + band / 2;
      svg.append(s('text', {x:cx, y:y0 + 16, 'text-anchor':'middle', class:i === fi ? 'on' : null}, shortMonth(m)));
      if (i === 0 || m.slice(5) === '01') svg.append(s('text', {x:cx, y:y0 + 30, 'text-anchor':'middle'}, m.slice(0, 4)));
    }
  });
  svg.append(s('line', {x1:mL, x2:W - mR, y1:y0 + .5, y2:y0 + .5, class:'axis'}));
  if (o.line){ const yy = Math.round(y(o.line)) + .5; svg.append(s('line', {x1:mL, x2:W - mR, y1:yy, y2:yy, class:'ref'})); }
  if (o.mini && peak >= 0){            // label only the tallest column
    const labelTxt = peakV < 1000000 ? compactMoney(peakV) : compact(Math.round(peakV / 100));
    const padX = Math.max(22, labelTxt.length * 3.8);
    const cx = Math.min(W - padX, Math.max(padX, peak * band + band / 2));
    let ly = y(peakV) - 9;
    if (o.split && peakV > o.split) ly = Math.min(ly, y(o.split) - 13);
    if (o.line && Math.abs(ly - 3 - y(o.line)) < 13) ly = y(o.line) - 9;
    svg.append(s('text', {x:cx, y:Math.max(12, ly), 'text-anchor':'middle', class:'on peak'}, labelTxt));
  }
  box.append(svg);
}

/* ---------- small pieces ---------- */
const swatch = (color, line) => { const i = h('i', {class:line ? 'line' : null}); i.style.background = color; return i; };
const legend = function(){ const l = h('div', {class:'legend'}); for (let i = 0; i < arguments.length; i++) if (arguments[i]) l.append(h('span', null, swatch(arguments[i][0], arguments[i][2]), arguments[i][1])); return l; };
function delta(now, was, upGood, prevName){
  const d = now - was;
  if (d === 0) return h('div', {class:'delta'}, 'Same as ' + prevName);
  return h('div', {class:'delta'},
    h('span', {class:'dir ' + ((d > 0) === upGood ? 'good' : 'bad'), 'aria-hidden':'true'}, d > 0 ? '▲' : '▼'),
    money(Math.abs(d)) + (d > 0 ? ' more than ' : ' less than ') + prevName);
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
function catBadge(r){
  const frag = document.createDocumentFragment();
  if (r.priority) frag.append(h('span', {class:'pri-star', title:'Priority category', 'aria-label':'Priority'}, '\u2605'));
  frag.append(document.createTextNode(r.name));
  if (r.role === 'save') frag.append(h('span', {class:'role-pill role-save'}, 'Savings'));
  else if (r.role === 'debt') frag.append(h('span', {class:'role-pill role-debt'}, 'Debt'));
  return frag;
}
function cellEl(tag, c, isFirst){
  if (isFirst){
    if (c && typeof c === 'object' && !c.nodeType && 'content' in c){
      return h(tag, {scope:tag === 'th' ? 'row' : null, class:'l' + (c.cls ? ' ' + c.cls : ''), title:c.title || null}, c.content);
    }
    return h(tag, {scope:tag === 'th' ? 'row' : null, class:'l'}, c);
  }
  if (c && typeof c === 'object' && !c.nodeType && 'text' in c){
    return h(tag, {class:c.cls || null}, c.text);
  }
  return h(tag, null, c);
}
function table(head, rows, foot){
  const t = h('table', {class:'tbl'}, h('thead', null, h('tr', null, ...head.map((c, i) => h('th', {scope:'col', class:i ? null : 'l'}, c)))));
  const tb = h('tbody');
  rows.forEach(r => tb.append(h('tr', null, ...r.map((c, i) => cellEl(i === 0 ? 'th' : 'td', c, i === 0)))));
  t.append(tb);
  if (foot && foot.length){
    const tf = h('tfoot');
    const footRows = Array.isArray(foot[0]) ? foot : [foot];
    footRows.forEach(r => tf.append(h('tr', null, ...r.map((c, i) => cellEl(i === 0 ? 'th' : 'td', c, i === 0)))));
    t.append(tf);
  }
  return h('div', {class:'tblwrap'}, t);
}

/* ---------- AI budget coach card ---------- */
function aiColumn(cls, title, items, emptyText){
  const col = h('div', {class:'ai-col ' + cls}, h('h3', null, title));
  if (items && items.length){
    col.append(h('ul', null, ...items.map(txt => h('li', null, txt))));
  } else {
    col.append(h('p', {class:'hint', style:'margin:0'}, emptyText));
  }
  return col;
}
async function fetchAiSummary(host, payload, cacheKey, scopeName){
  const forMe = me;
  const prev = aiState[cacheKey] || {};
  aiState[cacheKey] = {loading:true, error:null, data:prev.data || readAiCache(cacheKey), cached:Boolean(prev.cached)};
  renderAiCard(host, payload, cacheKey, scopeName);
  const res = await settle(sb.functions.invoke('budget-summary', {body:payload}));
  if (me !== forMe) return;
  let errMsg = null;
  if (res.error){
    errMsg = 'Could not generate AI summary. Try again in a moment.';
    if (res.error.context && typeof res.error.context.json === 'function'){
      try {
        const body = await res.error.context.json();
        if (body && typeof body.error === 'string' && body.error.trim()) errMsg = body.error.trim();
      } catch (e) {}
    } else if (res.error.message){
      errMsg = String(res.error.message);
    }
  } else if (res.data && typeof res.data.error === 'string' && res.data.error.trim()){
    errMsg = res.data.error.trim();
  }
  const d = res.data;
  const valid = !errMsg && d && typeof d.headline === 'string' && d.headline.trim()
    && Array.isArray(d.slowDown) && Array.isArray(d.budgetTweaks) && Array.isArray(d.wins);
  if (valid){
    const clean = {
      headline:d.headline.trim(),
      slowDown:d.slowDown.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()),
      budgetTweaks:d.budgetTweaks.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()),
      wins:d.wins.filter(x => typeof x === 'string' && x.trim()).map(x => x.trim()),
      model:typeof d.model === 'string' ? d.model : '',
      usage:d.usage && typeof d.usage === 'object' ? {
        input_tokens:+d.usage.input_tokens || 0,
        output_tokens:+d.usage.output_tokens || 0
      } : null
    };
    writeAiCache(cacheKey, clean);
    aiState[cacheKey] = {loading:false, error:null, data:clean, cached:false};
  } else {
    aiState[cacheKey] = {loading:false, error:errMsg || 'AI summary returned an unexpected format.', data:aiState[cacheKey].data || null, cached:Boolean(aiState[cacheKey].cached)};
  }
  if (host.isConnected && host.dataset.aiKey === cacheKey){
    renderAiCard(host, payload, cacheKey, scopeName);
  }
}
function renderAiCard(host, payload, cacheKey, scopeName){
  host.dataset.aiKey = cacheKey;
  host.textContent = '';
  let st = aiState[cacheKey];
  if (!st){
    const cachedData = readAiCache(cacheKey);
    if (cachedData) st = {loading:false, error:null, data:cachedData, cached:true};
    else st = {loading:false, error:null, data:null, cached:false};
  }
  const hasData = Boolean(st.data);
  const btn = h('button', {
    class:'btn small' + (hasData ? '' : ' primary'),
    type:'button',
    disabled:st.loading ? true : null,
    onclick:function(){ fetchAiSummary(host, payload, cacheKey, scopeName); }
  });
  if (st.loading){
    btn.append(h('span', {class:'spinner', 'aria-hidden':'true'}), 'Generating\u2026');
  } else {
    btn.append(hasData ? 'Refresh summary' : 'Generate AI summary');
  }
  host.append(h('div', {class:'ai-head'},
    h('h2', null, 'AI budget coach'),
    h('div', {class:'ai-actions'}, btn)));

  if (st.error){
    host.append(h('div', {class:'ai-err', role:'alert'}, st.error));
  }
  if (st.loading && !hasData){
    host.append(h('p', {class:'hint', style:'margin:0'},
      h('span', {class:'spinner', 'aria-hidden':'true'}),
      'Analyzing pre-computed metrics for ' + scopeName + ' (' + longMonth(focus) + ')\u2026'));
    return;
  }
  if (!hasData){
    host.append(h('p', {class:'hint', style:'margin:0'},
      'On-demand coaching for ' + scopeName + ' (' + longMonth(focus) + '). Sends only pre-computed totals and streaks (no raw transactions) and caches locally for 0-token revisits.'));
    return;
  }

  const d = st.data;
  host.append(
    h('p', {class:'ai-headline'}, d.headline),
    h('div', {class:'ai-grid'},
      aiColumn('ai-slow', 'Slow down', d.slowDown, 'Nothing urgent to trim right now.'),
      aiColumn('ai-tweak', 'Budget tweaks', d.budgetTweaks, 'Current budgets look well-sized.'),
      aiColumn('ai-wins', 'Wins', d.wins, 'Keep logging to build momentum.')));

  const metaParts = [];
  if (d.model) metaParts.push(d.model);
  if (d.usage && (d.usage.input_tokens || d.usage.output_tokens)){
    metaParts.push(d.usage.input_tokens + ' in / ' + d.usage.output_tokens + ' out');
  }
  if (st.cached) metaParts.push('cached');
  if (metaParts.length){
    host.append(h('div', {class:'ai-meta'}, metaParts.join(' \u00B7 ')));
  }
}

/* ---------- the page ---------- */
const tabList = () => people.length >= 2 ? people.concat([{user_id:ALL_ID, name:'Combined'}]) : people;
const person = () => tabList().find(p => p.user_id === who) || {name:''};
function syncAccountLabel(){
  if (!Shell.setAccountLabel || !me) return;
  if (who && who !== me.id && myName) Shell.setAccountLabel('Signed in as ' + myName);
  else Shell.setAccountLabel(null);
}
function syncControls(){
  const end = thisMonth(), start = shiftMonth(end, -(range - 1));
  if (focus < start) focus = start; if (focus > end) focus = end;
  $('#dMonth').textContent = longMonth(focus);
  $('#dPrev').disabled = focus <= start; $('#dNext').disabled = focus >= end;
}
function renderTabs(){
  const box = $('#whoTabs'), tabs = tabList();
  box.textContent = ''; box.hidden = tabs.length < 2;
  tabs.forEach(function(p, i){
    const on = p.user_id === who;
    const b = h('button', {class:'tab', type:'button', role:'tab', id:'tab-' + i, 'aria-selected':on ? 'true' : 'false', 'aria-controls':'dash', tabindex:on ? '0' : '-1'}, p.name);
    b.addEventListener('click', function(){ pick(p.user_id); });
    b.addEventListener('keydown', function(e){
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const nx = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      pick(nx.user_id); const t = $('#whoTabs [aria-selected=true]'); if (t) t.focus();
    });
    box.append(b);
    if (on) $('#dash').setAttribute('aria-labelledby', 'tab-' + i);
  });
  syncAccountLabel();
}
function pick(id){
  if (id === who) return;
  who = id; renderTabs();
  if (id === ALL_ID){
    const stale = !cache[ALL_ID] || Date.now() - cache[ALL_ID].at > 60000 || people.some(p => !cache[p.user_id]);
    if (stale) fetchAll(); else paint();
    return;
  }
  if (!cache[id] || Date.now() - cache[id].at > 60000) fetchPerson(id); else paint();
}
function setFocus(m){ focus = m; syncControls(); paint(); }

function paint(){
  hideTip();
  const box = $('#dash'), p = cache[who], isAll = who === ALL_ID, name = person().name, mine = me && who === me.id;
  box.classList.toggle('stale', !!loading[who]);
  box.setAttribute('aria-busy', loading[who] ? 'true' : 'false');
  syncAccountLabel();
  if (!p){
    if (failedFor === who){
      box.classList.remove('stale'); box.textContent = '';
      box.append(h('section', {class:'sheet'},
        h('h1', {class:'dashtitle'}, (isAll ? 'The combined' : mine ? 'Your' : name + '’s') + ' budget did not load.'),
        h('p', {class:'sub'}, 'Check your connection, then load it again.'),
        h('button', {class:'btn primary panelbtn', type:'button', onclick:function(){ if (isAll) fetchAll(); else fetchPerson(who); }}, 'Load again')));
    } else if (!box.childElementCount) box.append(h('p', {class:'empty'}, 'Loading'));
    return;                                  // otherwise keep the last picture, dimmed, until the new one arrives
  }
  syncControls();
  const M = model(p), cur = M.st[focus], was = M.st[M.prev], prevName = monthName(M.prev), focName = monthName(focus);
  const cIn = css('--c-in'), cOut = css('--c-out'), cSoft = css('--c-out-soft'), cOver = css('--c-over'), cRef = css('--ink');
  box.textContent = '';
  const heading = isAll ? 'Household \u00B7 ' + longMonth(focus) : (name ? name + '’s ' : '') + longMonth(focus);
  const subTxt = isAll
    ? 'Combined across ' + people.map(x => x.name).join(' and ') + ', compared with ' + prevName + '.'
    : 'Compared with ' + prevName + '. Pick another month from the chart or the arrows.';
  box.append(h('h1', {class:'dashtitle'}, heading), h('p', {class:'sub'}, subTxt));

  /* headline numbers for the chosen month */
  const left = cur.inc - cur.exp, wasLeft = was.inc - was.exp, spentBud = M.budgeted(focus);
  const curSD = cur.saved + cur.debt, wasSD = was.saved + was.debt;
  const ratePct = cur.inc > 0 ? Math.round(curSD / cur.inc * 1000) / 10 : null;
  const sdBreakdown = cur.saved && cur.debt
    ? compactMoney(cur.saved) + ' saved \u00B7 ' + compactMoney(cur.debt) + ' debt'
    : cur.saved ? compactMoney(cur.saved) + ' saved'
    : cur.debt ? compactMoney(cur.debt) + ' toward debt' : null;
  let bt;
  if (M.budget){
    const m = h('div', {class:'meter' + (spentBud > M.budget ? ' over' : '')}); const f = h('i'); f.style.width = Math.min(100, spentBud / M.budget * 100) + '%'; m.append(f);
    const room = M.budget - spentBud;
    bt = tile('Spending budget used', money(spentBud), h('div', {class:'of'}, 'of ' + money(M.budget) + ' budgeted'), m,
      h('div', {class:'delta' + (room < 0 ? ' overtxt' : '')}, room < 0 ? 'Over budget by ' + money(-room) : money(room) + ' left to spend'));
  } else {
    bt = tile('Spending budget used', 'None set',
      h('div', {class:'delta'}, M.totalBudget > 0 ? 'Only savings/debt targets set' : (mine ? h('a', {href:'index.html?open=categories'}, 'Set budgets') : (isAll ? 'No budgets set yet' : name + ' has no budgets yet'))));
  }
  box.append(h('div', {class:'kpis'},
    tile('Money in', money(cur.inc), delta(cur.inc, was.inc, true, prevName)),
    tile('True spending', money(cur.spent),
      curSD > 0 ? h('div', {class:'of'}, money(cur.exp) + ' total out') : null,
      delta(cur.spent, was.spent, false, prevName)),
    tile('Saved & debt paid', money(curSD),
      ratePct !== null ? h('div', {class:'of' + (curSD > 0 ? ' goodtxt' : '')}, ratePct.toFixed(1).replace(/\.0$/, '') + '% of income') : null,
      sdBreakdown ? h('div', {class:'of'}, sdBreakdown) : null,
      (curSD || wasSD || M.hasGoalCats)
        ? delta(curSD, wasSD, true, prevName)
        : h('div', {class:'delta'}, mine ? h('a', {href:'index.html?open=categories'}, 'Tag savings or debt') : 'No savings or debt tagged')),
    tile(left < 0 ? 'Short' : 'Left', money(Math.abs(left)), delta(left, wasLeft, true, prevName)),
    bt));

  if (!M.any){
    box.append(h('section', {class:'sheet'},
      h('p', {class:'empty'}, (isAll ? 'Nothing has been' : mine ? 'You have nothing' : name + ' has nothing') + ' logged in the last ' + range + ' months, so there is nothing to chart yet.'),
      mine ? h('a', {class:'btn primary linkish', href:'index.html'}, 'Add an entry') : null));
    return;
  }

  /* zero-token instant signals */
  const pace = monthPace(focus);
  const analyzed = analyzeCategories(M, focus, pace);
  const gSnap = goalsSnapshot(p.goals, focus);
  const signals = computeSignals(p, M, analyzed, pace, gSnap);
  box.append(sheet(
    h('div', {class:'sheethead'}, h('h2', null, 'Instant signals'), h('div', null, 'Computed locally \u00B7 0 AI tokens')),
    h('ul', {class:'signals-list'}, ...signals.map(sig =>
      h('li', {class:'signal-item ' + sig.cls},
        h('span', {'aria-hidden':'true'}, sig.icon),
        h('span', null, h('strong', null, sig.lead), sig.body))))));

  /* on-demand Claude AI budget coach (Own, Partner, Combined) */
  const scopeName = isAll ? 'Household' : (name || 'My budget');
  const aiPayload = buildAiPayload(p, M, scopeName, analyzed, pace, gSnap);
  const aiKey = AI_CACHE_PREFIX + who + '_' + range + '_' + focus + '_' + hashStr(JSON.stringify(aiPayload));
  const aiCard = h('section', {class:'sheet ai-card'});
  renderAiCard(aiCard, aiPayload, aiKey, scopeName);
  box.append(aiCard);

  /* money in and out */
  const c1 = h('div', {class:'chart'});
  box.append(sheet('Money in and out, month by month', legend([cIn, 'Money in'], [cOut, 'Money out']), c1));
  columns(c1, {
    label:'Money in and money out for each of the last ' + range + ' months', months:M.ms, height:250, focus:focus, onPick:setFocus,
    values:[M.ms.map(m => M.st[m].inc), M.ms.map(m => M.st[m].exp)], colors:[cIn, cOut],
    tip:i => {
      const t = M.st[M.ms[i]], l = t.inc - t.exp, sd = t.saved + t.debt;
      const out = [{color:cIn, value:money(t.inc), label:'in'}, {color:cOut, value:money(t.exp), label:'out'}];
      if (sd > 0) out.push({color:cIn, value:money(sd), label:'saved & debt'});
      out.push({value:money(Math.abs(l)), label:l < 0 ? 'short' : 'left'});
      return out;
    },
    aria:i => { const t = M.st[M.ms[i]]; return longMonth(M.ms[i]) + ': ' + money(t.inc) + ' in, ' + money(t.exp) + ' out. Show this month.'; }
  });

  /* spending against budget */
  if (M.budget){
    const c2 = h('div', {class:'chart'});
    box.append(sheet('Spending against budget',
      legend([cOut, 'Spent'], [cOver, 'Over budget'], [cRef, 'Spend budget, ' + money(M.budget) + ' a month', true]), c2,
      h('p', {class:'hint'}, M.hasGoalCats
        ? 'Counts spending in budgeted spending categories (savings & debt targets are tracked separately). Budgets are today\u2019s amounts, applied to every month.'
        : 'Counts spending in categories that have a budget. Budgets are today\u2019s amounts, applied to every month.')));
    columns(c2, {
      label:'Spending in budgeted categories against the monthly budget', months:M.ms, height:230, focus:focus, onPick:setFocus,
      values:[M.ms.map(m => M.budgeted(m))], colors:[cOut], split:M.budget, line:M.budget,
      tip:i => { const v = M.budgeted(M.ms[i]), r = M.budget - v; return [{color:v > M.budget ? cOver : cOut, value:money(v), label:'spent'}, {color:cRef, value:money(M.budget), label:'budget'}, {value:money(Math.abs(r)), label:r < 0 ? 'over budget' : 'under budget'}]; },
      aria:i => { const v = M.budgeted(M.ms[i]), r = M.budget - v; return longMonth(M.ms[i]) + ': ' + money(v) + ' spent of ' + money(M.budget) + ', ' + money(Math.abs(r)) + (r < 0 ? ' over' : ' under') + '. Show this month.'; }
    });
  } else {
    box.append(sheet('Spending against budget', h('p', {class:'empty'},
      M.totalBudget > 0 ? 'Only savings and debt targets are set right now. Add monthly budgets to spending categories to compare monthly spending here.'
        : (mine ? 'No budgets set yet. Give your categories a monthly amount and this chart compares each month against it.' : (isAll ? 'No one on the ledger has set budgets yet.' : name + ' has not set any budgets yet.'))),
      mine ? h('a', {class:'btn linkish', href:'index.html?open=categories'}, 'Set budgets') : null));
  }

  /* this month against last month, category by category */
  const rawRows = M.rows.map(r => ({key:r.key, name:r.name, budget:r.budget, role:r.role, priority:r.priority, now:cur.by[r.key] || 0, was:was.by[r.key] || 0}))
    .filter(r => r.now || r.was || r.budget);
  const hasAnyBudget = rawRows.some(r => r.budget > 0);
  const effectiveMode = hasAnyBudget ? cmpMode : 'dollar';
  const cmpHead = h('div', {class:'sheethead'}, h('h2', null, focName + ' compared with ' + prevName + ', by category'));
  if (hasAnyBudget){
    const modeSeg = h('div', {class:'seg compact', role:'radiogroup', 'aria-label':'Bar scale'});
    [['dollar', 'By dollar'], ['pct', '% of budget']].forEach(function(pair){
      const inp = h('input', {type:'radio', name:'cmpScale', value:pair[0], checked:effectiveMode === pair[0]});
      inp.addEventListener('change', function(){ if (inp.checked){ cmpMode = pair[0]; paint(); } });
      modeSeg.append(h('label', null, inp, h('span', null, pair[1])));
    });
    cmpHead.append(modeSeg);
  }
  const cmp = sheet(cmpHead);
  if (!rawRows.length) cmp.append(h('p', {class:'empty'}, 'No spending in either month.'));
  else {
    const rows = effectiveMode === 'pct'
      ? rawRows.slice().sort((a, b) => {
          if (!!b.priority !== !!a.priority) return b.priority ? 1 : -1;
          if (!!b.budget !== !!a.budget) return b.budget ? 1 : -1;
          if (a.budget && b.budget) return (b.now / b.budget) - (a.now / a.budget) || b.now - a.now;
          return b.now - a.now || b.was - a.was;
        })
      : rawRows.slice().sort((a, b) => (b.priority ? 1 : 0) - (a.priority ? 1 : 0) || b.now - a.now || b.was - a.was);
    const scaleDollar = Math.max.apply(null, rows.map(r => Math.max(r.now, r.was, r.budget))) || 1;
    const scalePct = Math.max(1.2, Math.max.apply(null, rows.filter(r => r.budget).map(r => Math.max(r.now, r.was) / r.budget).concat([1])));
    const anyOver = rows.some(r => !isGoalRole(r.role) && r.budget && r.now > r.budget);
    const anyGoal = rows.some(r => isGoalRole(r.role));
    cmp.append(legend([cOut, focName], anyGoal ? [cIn, 'Savings / Debt'] : null, anyOver ? [cOver, 'Over budget'] : null, [cSoft, prevName],
      hasAnyBudget ? [cRef, effectiveMode === 'pct' ? (anyGoal ? 'Budget / Goal (100%)' : 'Budget (100%)') : (anyGoal ? 'Budget / Goal' : 'Budget'), true] : null),
      h('p', {class:'hint toph'}, 'Select a category to see its entries.'));
    rows.forEach(function(r){
      const isGoal = isGoalRole(r.role);
      const bars = h('span', {class:'bars'});
      const track = h('span', {class:'bartrack'});
      let nowW, wasW, budPos = null, overW = 0;
      if (effectiveMode === 'pct' && r.budget){
        const nowR = r.now / r.budget, wasR = r.was / r.budget;
        budPos = (1 / scalePct * 100);
        if (nowR > 1){
          nowW = (1 / scalePct * 100);
          overW = ((nowR - 1) / scalePct * 100);
        } else nowW = (nowR / scalePct * 100);
        wasW = (wasR / scalePct * 100);
      } else if (effectiveMode === 'pct' && !r.budget){
        nowW = 0; wasW = 0;
      } else {
        if (r.budget && r.now > r.budget){
          nowW = (r.budget / scaleDollar * 100);
          overW = ((r.now - r.budget) / scaleDollar * 100);
        } else nowW = (r.now / scaleDollar * 100);
        wasW = (r.was / scaleDollar * 100);
        if (r.budget) budPos = (r.budget / scaleDollar * 100);
      }
      if (isGoal){
        const totalW = nowW + overW;
        if (totalW > 0){ const a = h('i', {class:'good'}); a.style.width = totalW + '%'; track.append(a); }
      } else {
        if (nowW > 0){ const a = h('i', {class:'now'}); a.style.width = nowW + '%'; track.append(a); }
        if (overW > 0){ const ov = h('i', {class:'over'}); ov.style.width = overW + '%'; track.append(ov); }
      }
      const b = h('i', {class:'was'}); b.style.width = wasW + '%';
      if (effectiveMode === 'pct' && !r.budget){
        bars.append(h('span', {class:'hint', style:'margin:0'}, isGoal ? 'No monthly goal set' : 'No monthly budget set'));
      } else {
        bars.append(track, b);
        if (budPos !== null){ const t = h('b', {title:(isGoal ? 'Goal ' : 'Budget ') + money(r.budget)}); t.style.left = 'calc(' + budPos + '% - 1px)'; bars.append(t); }
      }
      const d = r.now - r.was;
      const pctLabel = effectiveMode === 'pct' && r.budget ? Math.round(r.now / r.budget * 100) + '% of ' + compactMoney(r.budget) : null;
      let statusNote = null;
      if (r.budget && isGoal && r.now > r.budget){
        statusNote = h('small', {class:'goodtxt'}, r.role === 'debt' ? 'Extra ' + money(r.now - r.budget) + ' toward principal' : 'Ahead of goal by ' + money(r.now - r.budget));
      } else if (r.budget && isGoal && r.now === r.budget){
        statusNote = h('small', {class:'goodtxt'}, 'Goal met');
      } else if (r.budget && !isGoal && r.now > r.budget){
        statusNote = h('small', {class:'overtxt'}, 'Over budget by ' + money(r.now - r.budget));
      }
      cmp.append(h('button', {class:'cmp', type:'button', 'aria-haspopup':'dialog', onclick:function(){ showEntries(p, M, r, mine, isAll ? '' : name); }},
        h('span', {class:'nm'}, catBadge(r)),
        bars,
        h('span', {class:'num'}, h('strong', null, money(r.now)),
          h('small', null, pctLabel || (d === 0 ? 'Same as ' + prevName : money(Math.abs(d)) + (d > 0 ? ' more' : ' less'))),
          statusNote),
        h('span', {class:'chev', 'aria-hidden':'true'}, '\u203A')));
    });
  }
  box.append(cmp);

  /* each category over time */
  const minis = h('div', {class:'minis'}), mrows = M.rows.filter(r => r.budget || M.ms.some(m => M.st[m].by[r.key]));
  const miniHasGoal = mrows.some(r => isGoalRole(r.role));
  const miniHasSpendBud = mrows.some(r => !isGoalRole(r.role) && r.budget);
  const miniHasAnyBud = mrows.some(r => r.budget);
  box.append(sheet('Each category over the last ' + range + ' months',
    (miniHasAnyBud || miniHasGoal)
      ? legend([cOut, 'Spent'], miniHasGoal ? [cIn, 'Savings / Debt'] : null, miniHasSpendBud ? [cOver, 'Over budget'] : null, miniHasAnyBud ? [cRef, miniHasGoal ? 'Budget / Goal' : 'Budget', true] : null)
      : null,
    minis, h('p', {class:'hint'}, 'Each chart has its own scale. The tallest month is labelled. Averages count only months with at least one entry in any category.')));
  mrows.forEach(function(r){
    const isGoal = isGoalRole(r.role);
    const vals = M.ms.map(m => M.st[m].by[r.key] || 0), total = vals.reduce((a, c) => a + c, 0);
    const c = h('div', {class:'chart'});
    minis.append(h('div', {class:'mini'}, h('h3', null, catBadge(r)),
      h('p', null, (M.logged.length ? 'Averages ' + compactMoney(total / M.logged.length) + ' a month over ' + M.logged.length + (M.logged.length === 1 ? ' logged month' : ' logged months') : 'No months logged yet') + (r.budget ? (isGoal ? ', goal ' : ', budget ') + compactMoney(r.budget) : '')), c));
    columns(c, {label:r.name + ', ' + (isGoal ? 'activity' : 'spending') + ' by month', months:M.ms, height:120, mini:true, values:[vals],
      colors:[isGoal ? cIn : cOut], split:isGoal ? 0 : (r.budget || 0), line:r.budget || 0,
      tip:i => {
        const col = isGoal ? cIn : (r.budget && vals[i] > r.budget ? cOver : cOut);
        const out = [{color:col, value:money(vals[i]), label:r.name}];
        if (r.budget) out.push({color:cRef, value:money(r.budget), label:isGoal ? 'goal' : 'budget'});
        return out;
      }});
  });

  /* the same numbers as tables */
  const t1IncSum = M.ms.reduce((a, m) => a + M.st[m].inc, 0);
  const t1ExpSum = M.ms.reduce((a, m) => a + M.st[m].exp, 0);
  const t1LeftSum = t1IncSum - t1ExpSum;
  const t1BudSpentSum = M.budget ? M.ms.reduce((a, m) => a + M.budgeted(m), 0) : 0;
  const t1Foot = ['Total', money(t1IncSum), money(t1ExpSum), (t1LeftSum < 0 ? '\u2212' : '') + money(Math.abs(t1LeftSum))]
    .concat(M.budget ? [money(t1BudSpentSum), money(M.budget) + '/mo'] : []);
  const t1 = table(['Month', 'Money in', 'Money out', 'Left'].concat(M.budget ? ['Budgeted spending', 'Spend budget'] : []),
    M.ms.map(m => {
      const t = M.st[m], bSpent = M.budgeted(m);
      return [shortMonth(m) + ' ' + m.slice(0, 4), money(t.inc), money(t.exp), (t.inc - t.exp < 0 ? '\u2212' : '') + money(Math.abs(t.inc - t.exp))]
        .concat(M.budget ? [{text:money(bSpent), cls:bSpent > M.budget ? 'overcell' : null}, money(M.budget)] : []);
    }), t1Foot);

  const t2MonthTotals = M.ms.map(m => mrows.reduce((a, r) => a + (M.st[m].by[r.key] || 0), 0));
  const t2GrandTotal = t2MonthTotals.reduce((a, v) => a + v, 0);
  const t2BudgetTotal = mrows.reduce((a, r) => a + r.budget, 0);
  const t2Foot = ['Total']
    .concat(t2MonthTotals.map(v => v ? money(v) : {text:'\u2014', cls:'zero'}))
    .concat([
      M.logged.length && t2GrandTotal ? money(Math.round(t2GrandTotal / M.logged.length)) : {text:'\u2014', cls:'zero'},
      t2BudgetTotal ? money(t2BudgetTotal) : {text:'\u2014', cls:'zero'}
    ]);
  const t2 = table(['Category'].concat(M.ms.map(m => shortMonth(m) + ' ' + m.slice(2, 4)), [range + '-mo avg', 'Budget']),
    mrows.map(r => {
      const isGoal = isGoalRole(r.role);
      let rowSum = 0;
      const cells = M.ms.map(m => {
        const v = M.st[m].by[r.key] || 0;
        rowSum += v;
        if (!v) return {text:'\u2014', cls:'zero'};
        const cls = isGoal ? (r.budget && v >= r.budget ? 'goodcell' : null) : (r.budget && v > r.budget ? 'overcell' : null);
        return {text:money(v), cls:cls};
      });
      let avgCell;
      if (!M.logged.length || !rowSum){
        avgCell = {text:'\u2014', cls:'zero'};
      } else {
        const avg = Math.round(rowSum / M.logged.length);
        const avgCls = isGoal ? (r.budget && avg >= r.budget ? 'goodcell' : null) : (r.budget && avg > r.budget ? 'overcell' : null);
        avgCell = {text:money(avg), cls:avgCls};
      }
      return [{content:catBadge(r), title:r.name}].concat(cells, [avgCell, r.budget ? money(r.budget) : {text:'\u2014', cls:'zero'}]);
    }), t2Foot);
  box.append(h('section', {class:'sheet'}, h('h2', null, 'The numbers behind the charts'),
    h('details', null, h('summary', null, 'Month by month'), t1),
    h('details', null, h('summary', null, 'Categories by month'), t2)));
}

/* ---------- entries for one category ---------- */
const entDlg = h('dialog', {id:'entDlg', class:'entdlg', 'aria-labelledby':'entTitle'});
document.body.append(entDlg);
entDlg.addEventListener('click', function(e){ if (e.target === entDlg) entDlg.close(); });
function showEntries(p, M, r, mine, name){
  hideTip();
  const isGoal = isGoalRole(r.role);
  const months = M.ms.concat(M.ms.indexOf(M.prev) < 0 ? [M.prev] : []).sort().reverse();
  const groups = months.map(m => ({m:m, items:(p.months[m] || []).filter(i => i.kind === 'expense' && keyOf(p, i) === r.key)
    .sort((a, b) => a.date < b.date ? 1 : a.date > b.date ? -1 : 0)})).filter(g => g.items.length);
  const total = groups.reduce((a, g) => a + g.items.reduce((x, i) => x + i.amount, 0), 0);
  const count = groups.reduce((a, g) => a + g.items.length, 0);
  const span = 'the last ' + range + ' months';
  const whoTxt = p.combined ? 'Household' : mine ? 'Your' : (name ? name + '\u2019s' : 'All');
  entDlg.textContent = '';
  entDlg.append(
    h('div', {class:'enthead'}, h('h2', {id:'entTitle'}, catBadge(r)),
      h('button', {class:'iconbtn', type:'button', 'aria-label':'Close', onclick:function(){ entDlg.close(); }}, '\u00D7')),
    h('p', {class:'sub'}, count ? whoTxt + ' entries in ' + span + ': ' + money(total) + ' across ' + count + (count === 1 ? ' entry.' : ' entries.') : 'No entries in this category in ' + span + '.',
      r.budget ? (isGoal ? ' Goal ' : ' Budget ') + money(r.budget) + ' a month.' : ''));
  groups.forEach(function(g){
    const sub = g.items.reduce((a, i) => a + i.amount, 0);
    let subCls = null, subTxt = money(sub);
    if (r.budget > 0 && isGoal && sub >= r.budget){
      subCls = 'goodtxt';
      subTxt += sub > r.budget ? ' (+' + money(sub - r.budget) + ' ahead)' : ' (goal met)';
    } else if (r.budget > 0 && !isGoal && sub > r.budget){
      subCls = 'overtxt';
      subTxt += ' (over by ' + money(sub - r.budget) + ')';
    }
    const sec = h('section', {class:'entgrp'}, h('h3', null,
      h('span', null, longMonth(g.m)),
      h('span', {class:subCls}, subTxt)));
    g.items.forEach(function(i){
      const d = /^\d{4}-\d{2}-\d{2}$/.test(i.date) ? new Date(i.date + 'T00:00:00').toLocaleDateString('en-US', {month:'short', day:'numeric'}) : '';
      sec.append(h('div', {class:'entrow'},
        h('span', {class:'d'}, d),
        h('span', {class:'n'}, i.note || 'No description', p.combined && i.owner ? h('span', {class:'owner'}, i.owner) : null),
        h('span', {class:'a'}, money(i.amount))));
    });
    entDlg.append(sec);
  });
  entDlg.showModal();
}

/* ---------- controls ---------- */
$('#dPrev').addEventListener('click', function(){ setFocus(shiftMonth(focus, -1)); });
$('#dNext').addEventListener('click', function(){ setFocus(shiftMonth(focus, 1)); });
document.querySelectorAll('input[name="range"]').forEach(r => r.addEventListener('change', function(){ if (r.checked){ range = +r.value; syncControls(); paint(); } }));
if (window.ResizeObserver){
  let timer = null;
  new ResizeObserver(function(){
    const w = $('#dash').clientWidth;
    if (!w || w === lastWidth) return;
    const first = !lastWidth; lastWidth = w;
    if (first) return;
    clearTimeout(timer); timer = setTimeout(function(){ if (cache[who]) paint(); }, 150);
  }).observe($('#dash'));
}
document.addEventListener('visibilitychange', function(){
  if (!document.hidden && me && who && !loading[who] && cache[who] && Date.now() - cache[who].at > 30000){
    if (who === ALL_ID) fetchAll(); else fetchPerson(who);
  }
});
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', function(){ if (cache[who]) paint(); });
window.addEventListener('ledger:theme', function(){ if (cache[who]) paint(); });

/* ---------- start ---------- */
function onEnter(user){
  me = user; myName = Shell.nameOf(user); who = user.id; focus = thisMonth(); cache = {}; loading = {}; failedFor = null; aiState = {};
  people = [{user_id:user.id, name:myName}];
  $('#dash').textContent = '';
  renderTabs(); syncControls(); fetchPerson(who);
  Shell.members().then(function(list){
    if (me !== user || !list.some(m => m.user_id === user.id)) return;
    people = list.slice().sort((a, b) => a.user_id === user.id ? -1 : b.user_id === user.id ? 1 : a.name.localeCompare(b.name));
    const self = people.find(m => m.user_id === user.id);
    if (self) myName = self.name;
    renderTabs(); if (cache[who]) paint();
  });
}
function onLeave(){ me = null; myName = ''; who = null; people = []; cache = {}; loading = {}; aiState = {}; hideTip(); $('#dash').textContent = ''; renderTabs(); }
Shell.start({page:'dashboard', onEnter:onEnter, onLeave:onLeave});
})();
