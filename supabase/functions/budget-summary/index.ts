// Budget Ledger — Supabase Edge Function: budget-summary
// Calls Anthropic Messages API (claude-sonnet-5-5) on pre-computed dashboard
// metrics and returns strict JSON coaching takeaways.

const MAX_BODY_BYTES = 16384;
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';
const MODEL = 'claude-sonnet-5-5';
const MAX_TOKENS = 700;
const UPSTREAM_TIMEOUT_MS = 25000;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const SYSTEM_PROMPT = [
  'You are a concise, practical personal-finance coach for Budget Ledger.',
  'CRITICAL RULES:',
  '- DO NOT invent numbers, fabricate transactions, or redo arithmetic.',
  '- Use ONLY the exact pre-computed metrics provided in the user JSON digest.',
  '- Respect each category role: "spend" over budget is a slowdown candidate; "save" and "debt" meeting or exceeding targets are positive wins, NEVER criticize exceeding a "save" or "debt" goal.',
  '- Reference concrete category names, merchants, debts, or goals from the digest when relevant.',
  '- Return ONLY a single valid JSON object with NO markdown code fences, NO extra prose, and NO extra keys.',
  '- Required JSON shape:',
  '  {"headline": string, "slowDown": string[], "budgetTweaks": string[], "wins": string[]}',
  '- Keep "headline" to 1 plain-English sentence (under 160 chars).',
  '- Keep each array to 0-3 short, concrete, actionable bullet strings.',
].join('\n');

interface SummaryPayload {
  scope: string;
  focusMonth: string;
  rangeMonths: number;
  pace?: {
    day: number;
    daysInMonth: number;
    isCurrentMonth: boolean;
  };
  totals: {
    income: number;
    spent: number;
    saved: number;
    debtPaid: number;
    netLeft: number;
    savingsPayoffRatePct?: number;
    avg3mSpent?: number;
    avg3mIncome?: number;
  };
  categories: Array<{
    name: string;
    role: 'spend' | 'save' | 'debt';
    priority: boolean;
    budget: number;
    cur: number;
    proj?: number;
    avg3m?: number;
    monthsOver?: number;
    monthsUnder20?: number;
    loggedMonths?: number;
  }>;
  topMerchants?: Array<{
    note: string;
    total: number;
    count: number;
  }>;
  goals?: {
    monthlySavingsTarget?: number;
    totalInvestedSaved?: number;
    totalDebt?: number;
    highestAprDebt?: {
      name: string;
      balance: number;
      apr: number;
      minPayment: number;
    } | null;
    smallestDebt?: {
      name: string;
      balance: number;
      apr: number;
      minPayment: number;
    } | null;
  } | null;
}

interface SummaryOutput {
  headline: string;
  slowDown: string[];
  budgetTweaks: string[];
  wins: string[];
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function clampStr(v: unknown, maxLen: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function normRole(v: unknown): 'spend' | 'save' | 'debt' {
  return v === 'save' || v === 'debt' ? v : 'spend';
}

function validateDebtRef(
  raw: unknown,
): { name: string; balance: number; apr: number; minPayment: number } | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!isPlainObject(raw)) return undefined;
  const name = clampStr(raw.name, 80);
  if (!name || !isFiniteNum(raw.balance) || !isFiniteNum(raw.apr) || !isFiniteNum(raw.minPayment)) {
    return undefined;
  }
  return {
    name,
    balance: raw.balance,
    apr: raw.apr,
    minPayment: raw.minPayment,
  };
}

function validatePayload(raw: unknown): { ok: true; data: SummaryPayload } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }

  const scope = clampStr(raw.scope, 80);
  if (!scope) {
    return { ok: false, error: 'Missing or invalid "scope".' };
  }

  if (typeof raw.focusMonth !== 'string' || !/^\d{4}-\d{2}$/.test(raw.focusMonth)) {
    return { ok: false, error: 'Missing or invalid "focusMonth" (expected YYYY-MM).' };
  }

  if (!isFiniteNum(raw.rangeMonths) || raw.rangeMonths < 1 || raw.rangeMonths > 36) {
    return { ok: false, error: 'Missing or invalid "rangeMonths" (expected 1-36).' };
  }

  if (!isPlainObject(raw.totals)) {
    return { ok: false, error: 'Missing or invalid "totals" object.' };
  }
  const t = raw.totals;
  if (
    !isFiniteNum(t.income) ||
    !isFiniteNum(t.spent) ||
    !isFiniteNum(t.saved) ||
    !isFiniteNum(t.debtPaid) ||
    !isFiniteNum(t.netLeft)
  ) {
    return { ok: false, error: '"totals" requires finite numbers for income, spent, saved, debtPaid, and netLeft.' };
  }

  if (!Array.isArray(raw.categories)) {
    return { ok: false, error: 'Missing or invalid "categories" array.' };
  }
  if (raw.categories.length > 80) {
    return { ok: false, error: '"categories" exceeds maximum of 80 items.' };
  }

  const categories: SummaryPayload['categories'] = [];
  for (let i = 0; i < raw.categories.length; i++) {
    const item = raw.categories[i];
    if (!isPlainObject(item)) {
      return { ok: false, error: `Invalid category at index ${i}.` };
    }
    const name = clampStr(item.name, 80);
    if (!name || !isFiniteNum(item.budget) || !isFiniteNum(item.cur)) {
      return { ok: false, error: `Category at index ${i} requires name, budget, and cur.` };
    }
    const cat: SummaryPayload['categories'][number] = {
      name,
      role: normRole(item.role),
      priority: Boolean(item.priority),
      budget: item.budget,
      cur: item.cur,
    };
    if (isFiniteNum(item.proj)) cat.proj = item.proj;
    if (isFiniteNum(item.avg3m)) cat.avg3m = item.avg3m;
    if (isFiniteNum(item.monthsOver)) cat.monthsOver = item.monthsOver;
    if (isFiniteNum(item.monthsUnder20)) cat.monthsUnder20 = item.monthsUnder20;
    if (isFiniteNum(item.loggedMonths)) cat.loggedMonths = item.loggedMonths;
    categories.push(cat);
  }

  const data: SummaryPayload = {
    scope,
    focusMonth: raw.focusMonth,
    rangeMonths: Math.round(raw.rangeMonths),
    totals: {
      income: t.income,
      spent: t.spent,
      saved: t.saved,
      debtPaid: t.debtPaid,
      netLeft: t.netLeft,
      ...(isFiniteNum(t.savingsPayoffRatePct) ? { savingsPayoffRatePct: t.savingsPayoffRatePct } : {}),
      ...(isFiniteNum(t.avg3mSpent) ? { avg3mSpent: t.avg3mSpent } : {}),
      ...(isFiniteNum(t.avg3mIncome) ? { avg3mIncome: t.avg3mIncome } : {}),
    },
    categories,
  };

  if (raw.pace !== undefined && raw.pace !== null) {
    if (!isPlainObject(raw.pace)) {
      return { ok: false, error: 'Invalid "pace" object.' };
    }
    if (!isFiniteNum(raw.pace.day) || !isFiniteNum(raw.pace.daysInMonth) || typeof raw.pace.isCurrentMonth !== 'boolean') {
      return { ok: false, error: '"pace" requires day, daysInMonth, and isCurrentMonth.' };
    }
    data.pace = {
      day: raw.pace.day,
      daysInMonth: raw.pace.daysInMonth,
      isCurrentMonth: raw.pace.isCurrentMonth,
    };
  }

  if (raw.topMerchants !== undefined && raw.topMerchants !== null) {
    if (!Array.isArray(raw.topMerchants)) {
      return { ok: false, error: 'Invalid "topMerchants" array.' };
    }
    const merchants: NonNullable<SummaryPayload['topMerchants']> = [];
    for (const m of raw.topMerchants.slice(0, 15)) {
      if (!isPlainObject(m)) continue;
      const note = clampStr(m.note, 80);
      if (!note || !isFiniteNum(m.total) || !isFiniteNum(m.count)) continue;
      merchants.push({ note, total: m.total, count: m.count });
    }
    data.topMerchants = merchants;
  }

  if (raw.goals !== undefined && raw.goals !== null) {
    if (!isPlainObject(raw.goals)) {
      return { ok: false, error: 'Invalid "goals" object.' };
    }
    const g = raw.goals;
    const goals: NonNullable<SummaryPayload['goals']> = {};
    if (isFiniteNum(g.monthlySavingsTarget)) goals.monthlySavingsTarget = g.monthlySavingsTarget;
    if (isFiniteNum(g.totalInvestedSaved)) goals.totalInvestedSaved = g.totalInvestedSaved;
    if (isFiniteNum(g.totalDebt)) goals.totalDebt = g.totalDebt;
    const hi = validateDebtRef(g.highestAprDebt);
    if (hi !== undefined) goals.highestAprDebt = hi;
    const sm = validateDebtRef(g.smallestDebt);
    if (sm !== undefined) goals.smallestDebt = sm;
    data.goals = goals;
  }

  return { ok: true, data };
}

async function readBodyLimited(req: Request, maxBytes: number): Promise<{ ok: true; text: string } | { ok: false; tooLarge: true }> {
  const cl = req.headers.get('content-length');
  if (cl !== null) {
    const declared = Number(cl);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, tooLarge: true };
    }
  }

  if (!req.body) {
    return { ok: true, text: '' };
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return (fenced ? fenced[1] : trimmed).trim();
}

function validateModelOutput(raw: unknown): SummaryOutput | null {
  if (!isPlainObject(raw)) return null;
  const headline = clampStr(raw.headline, 320);
  if (!headline) return null;

  const parseList = (v: unknown): string[] | null => {
    if (!Array.isArray(v)) return null;
    const out: string[] = [];
    for (const item of v) {
      if (typeof item !== 'string') return null;
      const clean = item.trim();
      if (clean) out.push(clean);
    }
    return out;
  };

  const slowDown = parseList(raw.slowDown);
  const budgetTweaks = parseList(raw.budgetTweaks);
  const wins = parseList(raw.wins);
  if (!slowDown || !budgetTweaks || !wins) return null;

  return { headline, slowDown, budgetTweaks, wins };
}

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { status: 200, headers: CORS_HEADERS });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed. Use POST.' }, 405);
  }

  if (!req.headers.get('authorization')) {
    return jsonResponse({ error: 'Missing Authorization header.' }, 401);
  }

  const apiKey = Deno.env.get('Claude_Budget_Ledger');
  if (!apiKey) {
    console.error('budget-summary: missing required secret configuration');
    return jsonResponse({ error: 'AI summary service is not configured.' }, 500);
  }

  const bodyRead = await readBodyLimited(req, MAX_BODY_BYTES);
  if (!bodyRead.ok) {
    return jsonResponse({ error: `Payload exceeds maximum size of ${MAX_BODY_BYTES} bytes.` }, 413);
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(bodyRead.text);
  } catch {
    return jsonResponse({ error: 'Invalid JSON payload.' }, 400);
  }

  const validated = validatePayload(parsedBody);
  if (!validated.ok) {
    return jsonResponse({ error: validated.error }, 400);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        thinking: { type: 'between_tools' },
        output_config: { effort: 'low' },
        system: SYSTEM_PROMPT,
        messages: [
          {
            role: 'user',
            content: JSON.stringify(validated.data),
          },
        ],
      }),
    });
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    console.error('budget-summary: upstream request failed', isAbort ? 'timeout' : 'network_error');
    return jsonResponse(
      { error: isAbort ? 'AI summary request timed out.' : 'Unable to reach AI summary service.' },
      504,
    );
  } finally {
    clearTimeout(timer);
  }

  if (!upstreamRes.ok) {
    const upstreamStatus = upstreamRes.status;
    let errType = '';
    let errMsg = '';
    try {
      const errJson = await upstreamRes.json();
      if (isPlainObject(errJson) && isPlainObject(errJson.error)) {
        errType = typeof errJson.error.type === 'string' ? errJson.error.type : '';
        errMsg = typeof errJson.error.message === 'string' ? errJson.error.message.slice(0, 240) : '';
      }
    } catch {
      // ignore non-JSON upstream error bodies
    }
    console.error(`budget-summary: upstream returned HTTP ${upstreamStatus}`, errType, errMsg);
    const clientStatus = upstreamStatus === 429 ? 429 : 502;
    let message = 'AI summary service returned an error.';
    if (upstreamStatus === 429) {
      message = 'AI summary rate limit reached. Please try again shortly.';
    } else if (/credit balance/i.test(errMsg)) {
      message = 'Anthropic API credit balance is too low. Add credits in console.anthropic.com and try again.';
    } else if (upstreamStatus === 401 || /authentication_error/i.test(errType)) {
      message = 'Anthropic API key in Claude_Budget_Ledger was rejected. Check the secret in Supabase.';
    }
    return jsonResponse({ error: message }, clientStatus);
  }

  let upstreamJson: Record<string, unknown>;
  try {
    const raw = await upstreamRes.json();
    if (!isPlainObject(raw)) {
      throw new Error('Unexpected upstream payload');
    }
    upstreamJson = raw;
  } catch {
    console.error('budget-summary: failed to parse upstream response JSON');
    return jsonResponse({ error: 'AI summary service returned an unreadable response.' }, 502);
  }

  const contentBlocks = Array.isArray(upstreamJson.content) ? upstreamJson.content : [];
  const textContent = contentBlocks
    .filter((b): b is { type: string; text: string } => isPlainObject(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');

  let modelPayload: unknown;
  try {
    modelPayload = JSON.parse(stripCodeFences(textContent));
  } catch {
    console.error('budget-summary: model output was not valid JSON');
    return jsonResponse({ error: 'AI summary returned malformed JSON.' }, 502);
  }

  const summary = validateModelOutput(modelPayload);
  if (!summary) {
    console.error('budget-summary: model JSON did not match required contract');
    return jsonResponse({ error: 'AI summary output did not match the expected format.' }, 502);
  }

  const rawUsage = isPlainObject(upstreamJson.usage) ? upstreamJson.usage : {};
  const usage = {
    input_tokens: isFiniteNum(rawUsage.input_tokens) ? rawUsage.input_tokens : 0,
    output_tokens: isFiniteNum(rawUsage.output_tokens) ? rawUsage.output_tokens : 0,
  };
  const model = typeof upstreamJson.model === 'string' && upstreamJson.model ? upstreamJson.model : MODEL;

  return jsonResponse({
    headline: summary.headline,
    slowDown: summary.slowDown,
    budgetTweaks: summary.budgetTweaks,
    wins: summary.wins,
    model,
    usage,
  });
});
