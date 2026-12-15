// =====================================================================
//  US QUANT JEV & 6-MODULE — engine.js
//  이벤트 기반 무인 미국 주식 멀티 AI 자동매매 · 데일리 라이브 포워드 테스트 엔진
//  런타임: Node.js 22 (ES Modules) / 실행: GitHub Actions 5분 주기
//
//  실행 흐름
//   [PRE-STEP] 데일리 자동 초기화 (KST 기준 하루 1회 보장)
//   [사전 작업] 감시종목 시세 로드 + 보유 계좌 실시간 평가 동기화
//   [STEP 0]  무인 자동 발동 기준 판독기 (Trigger Gate)
//   [STEP 1]  게이트 통과 종목 최신 뉴스 수집
//   [STEP 2]  Jev 정제 · 스코어링 (편향 없는 HVL / Put·Call Wall)
//   [STEP 3·4] 6개 AI 모듈별 필터 검증 + 자동 분할 매매 집행 (진입 · 물타기 · 불타기 · 분할익절 · 트레일링 · 손절)
//
//  ※ 실제 증권사 주문은 전혀 발생하지 않는 "모의(페이퍼) 포워드 테스트"입니다.
// =====================================================================

import { createClient } from '@supabase/supabase-js';

// ---------------------------------------------------------------------
// 0. 설정 상수 (여기만 바꾸면 동작이 바뀝니다)
// ---------------------------------------------------------------------
// 운용 모드
//  'cumulative' : 누적 운용 (기본) — 최초 1회만 START_CASH_USD 로 시작, 이후 리셋 없이 보유·손익을 계속 이어감
//                 매수 금액 = (현금 + 보유 원가) × 분할비율 → 익절하면 커지고 손절하면 작아짐 (복리)
//  'daily'      : 데일리 리셋 — 매일 아침 전 모듈을 START_CASH_USD 로 초기화하고 로그 삭제 (전략 비교 시험용)
const RUN_MODE = 'cumulative';
const DAILY_RESET_HOUR_KST = 7;          // 매일 이 시각(KST) 이후 첫 실행 때 일일 결산(누적) 또는 초기화(데일리)
const START_CASH_USD = 10000;            // 모듈당 시작 자본 (총 $60,000). 누적 모드에선 최초 시작 때만 사용
const TRADE_ONLY_MARKET_HOURS = true;    // true: 미국 정규장(+리셋 직후 첫 실행)에만 매매, 그 외엔 평가만
const FINNHUB_MIN_INTERVAL_MS = 1100;    // Finnhub 무료 플랜 분당 60회 보호 (약 54회/분)
const NEWS_LOOKBACK_DAYS = 3;            // STEP 1 뉴스 수집 기간
const MAX_NEWS_TICKERS = 8;              // 실행 1회당 뉴스 조회 종목 수 상한 (레이트 리밋 보호)
const MAX_LLM_CANDIDATES = 5;            // LLM에 전달할 후보 종목 수
const LLM_HOLD_COOLDOWN_MIN = 30;        // LLM이 '관망'이라 답한 모듈은 이 시간 동안 LLM 재호출 생략
const LLM_CALL_GAP_MS = 1500;            // Gemini 연속 호출 간격
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const PRICE_SPIKE_LIMIT_PCT = 25;        // 전일 대비 ±25% 초과 시세는 비정상 스파이크로 간주 → 평가/매매 제외
const SKIP_WEEKEND_SESSIONS = true;      // KST 토·일 세션은 뒤따르는 미국 정규장이 없음 → 매매·성적 기록 생략

const TRIG = {
  MOVE_PCT: 2.5,            // 기준 1: 전일 대비 등락률 절대값
  WALL_PROXIMITY_PCT: 1.5,  // 기준 2: Put/Call Wall 근접
  RANGE_PCT: 3.5,           // 기준 3: 일중 변동폭
};

const RULES = {
  WATER_DROP_PCT: -4,       // 물타기: 평단 대비 -4% 이하
  PUT_SUPPORT_PCT: 2.0,     // 물타기: 현재가가 Put Wall 위 2% 이내 (지지 확인)
  PYRAMID_GAIN_PCT: 3,      // 불타기: 평단 대비 +3% 이상
  OVERHEAT_DP: 6,           // 과열: 등락률 +6% 이상
  OVERHEAT_SOFT_DP: 4,      // 과열: +4% 이상 & 고가 부근(일중 레인지 상단 10%)
  PRICED_IN_DP: 4,          // 선반영: 호재 뉴스 2건 이상 & +4% 이상
  BIG_NEWS_CRASH_DP: -5,    // 빅뉴스 급락: -5% 이하
  COOLING_HOURS: 3,         // 빅뉴스 냉각기
};

// 모듈별 성향 · 진입 필수조건 · 추매/익절/손절 규칙 (전략 간 차이를 크게 두는 핵심 설정)
//  entry      : 이 조건을 만족하는 종목만 1차 진입 후보 (성향 필수조건)
//  water      : 평단 대비 -% 물타기 단계 (단계마다 1회, split_water_pct 를 단계 수로 균등 분할, Put Wall 위에서만)
//  pyramid    : 평단 대비 +% 불타기 단계 (단계마다 1회, split_pyramid_pct 균등 분할, HVL 위 & 비과열)
//  partialTp  : { at: +%, pct: 보유 수량 중 매도 비율 } 1회 분할 익절
//  fullTp     : +% 도달 시 전량 익절
//  trail      : { pct: 고점 대비 -%, activateAt: 고점 수익률이 +% 이상 찍힌 뒤부터 작동 } 트레일링 스톱
//  stop       : 평단 대비 -% 전량 손절
//  reentry    : 전량 청산 후 당일 '다른 종목' 재진입 허용 여부 (같은 종목 당일 재진입은 전 모듈 금지)
const MODULE_PROFILES = {
  1: {
    threshold: 62,
    persona: '정석 밸런스형 퀀트. 추세·변동성·뉴스를 균형 있게 보고 극단적 급등락 종목은 피한다.',
    entry: () => true,
    entryDesc: '전 종목 대상, 균형 점수 상위',
    water: [-3], pyramid: [2.5],
    partialTp: { at: 4, pct: 50 }, fullTp: null,
    trail: { pct: 2, activateAt: 4 },
    stop: -6, reentry: true,
  },
  2: {
    threshold: 60,
    persona: '옵션 수급 스나이퍼. Put Wall 지지·Call Wall 근접·HVL 상향 돌파 같은 수급 구조 타점만 노리는 단타형이다.',
    entry: (a) => a.nearWall || a.hvlBreakout,
    entryDesc: 'Put/Call Wall 1.5% 이내 근접 또는 HVL 상향 돌파 종목만',
    water: [], waterAtPutWall: true, pyramid: [], pyramidOnHvl: true,
    partialTp: null, fullTp: 3, tpAtCallWall: true,
    trail: null,
    stop: -4, wallStop: true, reentry: true,
  },
  3: {
    threshold: 68,
    persona: '선반영 논문 철벽방어형 회의론자. 이미 오른 호재는 선반영으로 보고 피하며, 건전한 눌림목에서만 짧게 먹고 나온다.',
    entry: (a) => a.isDip && !a.isPricedInRisk,
    entryDesc: '눌림목(-1%~-4%) & 호재 선반영 아님',
    water: [-1.5], pyramid: [],
    partialTp: null, fullTp: 2.5,
    trail: null,
    stop: -3, reentry: false,
  },
  4: {
    threshold: 60,
    persona: '시대 테마 & 불타기형. AI·반도체·원전·전력·우주·양자·크립토 테마의 상승 모멘텀을 끝까지 추종한다.',
    entry: (a) => a.isTheme && a.dp > 0,
    entryDesc: '테마 섹터(AI·반도체·원전·전력·우주·양자·크립토) & 당일 상승 중',
    water: [], pyramid: [2, 4],
    partialTp: null, fullTp: null,
    trail: { pct: 4, activateAt: 2 },
    stop: -5, reentry: true,
  },
  5: {
    threshold: 63,
    persona: '스마트머니(13F) 복제형. 대형 기관이 많이 보유한 우량 대형주를 사서 웬만한 흔들림에는 버틴다.',
    entry: (a) => SMART_MONEY_SET.has(a.symbol),
    entryDesc: '기관 선호 대형주 목록(13F 근사) 안에서만',
    water: [-4, -8], pyramid: [3],
    partialTp: null, fullTp: 8,
    trail: null,
    stop: -12, reentry: false,
  },
  6: {
    threshold: 60,
    persona: '악재-수급 괴리 역발상 사냥꾼. 악재에도 가격이 버티는 종목을 사서 평균회귀 반등에서 판다.',
    entry: (a) => a.dp < 0 && a.c >= a.putWall && (a.sentiment < 0 || a.dp <= -2),
    entryDesc: '하락 중 & 악재(또는 -2% 이하)에도 Put Wall 위에서 버팀',
    water: [-3, -6], pyramid: [],
    partialTp: null, fullTp: 3, revertTp: true,
    trail: null,
    stop: -10, reentry: true,
  },
};

// 대시보드 표시용 규칙 요약
function profileSummary(id) {
  const p = MODULE_PROFILES[id];
  const add = [];
  if (p.water.length) add.push(`물타기 ${p.water.map((v) => `${v}%`).join('·')} (Put Wall 위)`);
  if (p.waterAtPutWall) add.push('물타기: Put Wall 터치 시 1회');
  if (p.pyramid.length) add.push(`불타기 ${p.pyramid.map((v) => `+${v}%`).join('·')} (HVL 위·비과열)`);
  if (p.pyramidOnHvl) add.push('불타기: HVL 상향 돌파 시 1회');
  const tp = [];
  if (p.partialTp) tp.push(`+${p.partialTp.at}%에서 ${p.partialTp.pct}% 분할익절`);
  if (p.fullTp != null) tp.push(`+${p.fullTp}% 전량익절`);
  if (p.tpAtCallWall) tp.push('Call Wall 터치 시 전량익절');
  if (p.revertTp) tp.push('HVL 회귀(+1% 이상) 시 전량익절');
  if (p.trail) tp.push(`고점 대비 -${p.trail.pct}% 트레일링(고점 +${p.trail.activateAt}% 이후)`);
  return {
    entry: p.entryDesc,
    add: add.join(' / ') || '추가매집 없음',
    takeProfit: tp.join(' / ') || '익절 없음 (리셋까지 보유)',
    stop: `평단 ${p.stop}% 손절${p.wallStop ? ' / Put Wall -1% 이탈 즉시 손절' : ''}`,
    reentry: p.reentry ? '청산 후 당일 다른 종목 재진입' : '청산 후 당일 재진입 없음',
    threshold: p.threshold,
  };
}

// 테마 판정용 섹터 키워드 (watchlist.sector 문자열에 포함되면 테마주)
const THEME_SECTOR_KEYWORDS = ['semiconductor', 'ai', 'nuclear', 'power', 'quantum', 'space', 'crypto'];
// 13F 상위 보유 근사 목록 (정적 목록 — 실제 13F 데이터 연동 전 임시 기준)
const SMART_MONEY_SET = new Set(['NVDA', 'MSFT', 'AAPL', 'AMZN', 'META', 'GOOGL', 'AVGO', 'NFLX', 'CEG', 'VST']);

// 뉴스 감성 키워드
const POS_WORDS = ['beat', 'beats', 'surge', 'soar', 'record', 'upgrade', 'upgraded', 'raises', 'raised', 'partnership',
  'contract', 'approval', 'approved', 'buyback', 'outperform', 'strong', 'wins', 'award', 'expands', 'breakthrough',
  'rally', 'jumps', 'bullish', 'tops'];
const NEG_WORDS = ['miss', 'misses', 'downgrade', 'downgraded', 'cuts', 'lawsuit', 'probe', 'investigation', 'recall',
  'plunge', 'plunges', 'falls', 'slump', 'weak', 'warning', 'layoff', 'layoffs', 'fraud', 'delay', 'halt', 'bearish',
  'sell-off', 'short seller', 'tumbles', 'sinks'];
const GUIDANCE_WORDS = ['guidance', 'outlook', 'forecast'];
const GUIDANCE_NEG_WORDS = ['cut', 'cuts', 'lower', 'lowers', 'lowered', 'below', 'weak', 'miss', 'misses', 'disappoint'];

const CASH_LABEL = '현금관망';

// ---------------------------------------------------------------------
// 1. 환경변수 · 클라이언트
// ---------------------------------------------------------------------
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const FINNHUB_API_KEY = process.env.FINNHUB_API_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

function checkEnv() {
  const missing = [];
  if (!SUPABASE_URL) missing.push('SUPABASE_URL');
  if (!SUPABASE_KEY) missing.push('SUPABASE_KEY');
  if (!FINNHUB_API_KEY) missing.push('FINNHUB_API_KEY');
  if (missing.length) {
    console.error(`❌ [ENV] 필수 환경변수 누락: ${missing.join(', ')} — GitHub Secrets 이름을 확인하세요.`);
    process.exit(1);
  }
  if (!GEMINI_API_KEY) console.warn('⚠ [ENV] GEMINI_API_KEY 없음 → 전 모듈 규칙 기반 엔진으로 동작합니다.');
}
checkEnv();

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

// ---------------------------------------------------------------------
// 2. 공통 유틸
// ---------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const round = (v, d = 2) => Math.round(num(v) * 10 ** d) / 10 ** d;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const pctStr = (v) => `${v >= 0 ? '+' : ''}${round(v, 2).toFixed(2)}%`;
const usd = (v) => `$${round(v, 2).toFixed(2)}`;
const usdSigned = (v) => `${v < 0 ? '-' : '+'}$${Math.abs(round(v, 2)).toFixed(2)}`;

function zonedParts(timeZone, date = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    hour: Number(p.hour),
    minute: Number(p.minute),
    weekday: p.weekday,
    hm: `${p.hour}:${p.minute}`,
  };
}
const kstNow = () => zonedParts('Asia/Seoul');

function usMarketStatus() {
  const ny = zonedParts('America/New_York');
  const mins = ny.hour * 60 + ny.minute;
  const weekday = !['Sat', 'Sun'].includes(ny.weekday);
  const open = weekday && mins >= 570 && mins < 960; // 09:30 ~ 16:00 ET (공휴일은 미반영)
  return { open, label: `${ny.weekday} ${ny.hm} ET` };
}

// KST 날짜(YYYY-MM-DD)가 토·일이면 그 세션(07:00~익일 07:00) 동안 미국 정규장이 열리지 않는다
function isWeekendSessionKst(dateStr) {
  if (!dateStr) return false;
  const d = new Date(`${dateStr}T12:00:00+09:00`);
  const wd = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', weekday: 'short' }).format(d);
  return wd === 'Sat' || wd === 'Sun';
}

function utcDateNDaysAgo(n) {
  const d = new Date(Date.now() - n * 86400000);
  return d.toISOString().slice(0, 10);
}

// Supabase 결과 검사: 에러를 절대 침묵시키지 않는다
function checkDb(label, { data, error }, { fatal = true } = {}) {
  if (error) {
    console.error(`❌ [DB ERROR] ${label}`);
    console.error(`   message: ${error.message}`);
    if (error.code) console.error(`   code   : ${error.code}`);
    if (error.details) console.error(`   details: ${error.details}`);
    if (error.hint) console.error(`   hint   : ${error.hint}`);
    if (fatal) throw new Error(`DB 실패: ${label} — ${error.message}`);
    return null;
  }
  return data;
}

// ---------------------------------------------------------------------
// 3. Supabase 데이터 접근
// ---------------------------------------------------------------------
async function loadState() {
  const data = checkDb('system_state 조회', await supabase.from('system_state').select('key, value'));
  return Object.fromEntries((data || []).map((r) => [r.key, r.value ?? '']));
}

async function setState(key, value, { fatal = true } = {}) {
  return checkDb(`system_state 저장 (${key})`,
    await supabase.from('system_state').upsert({ key, value: String(value) }, { onConflict: 'key' }),
    { fatal });
}

function normalizeModule(m) {
  return {
    ...m,
    cash_usd: num(m.cash_usd),
    invested_usd: num(m.invested_usd),
    shares: Math.trunc(num(m.shares)),
    avg_price_usd: num(m.avg_price_usd),
    roi_pct: num(m.roi_pct),
    base_usd: num(m.base_usd),
    day_start_equity_usd: num(m.day_start_equity_usd),
    realized_pnl_usd: num(m.realized_pnl_usd),
    peak_price_usd: num(m.peak_price_usd),
    split_1st_pct: num(m.split_1st_pct),
    split_water_pct: num(m.split_water_pct),
    split_pyramid_pct: num(m.split_pyramid_pct),
  };
}

async function loadModules() {
  const data = checkDb('modules 조회', await supabase.from('modules').select('*').order('id', { ascending: true }));
  if (!data || data.length === 0) throw new Error('modules 테이블이 비어 있습니다 — setup.sql을 먼저 실행하세요.');
  return data.map(normalizeModule);
}

async function loadWatchlist() {
  const data = checkDb('watchlist 조회 (is_active=true)',
    await supabase.from('watchlist').select('symbol, name, sector').eq('is_active', true).order('symbol', { ascending: true }));
  return data || [];
}

async function loadRecentLogs() {
  // 최근 3,000건 (보유 포지션의 물타기·불타기·분할익절 단계 계산은 날짜를 넘어 이어짐)
  const data = checkDb('trade_logs 조회',
    await supabase.from('trade_logs').select('id, module_id, ticker, action_type, created_at')
      .order('created_at', { ascending: false }).limit(3000));
  return (data || []).reverse();
}
// 오늘 세션(마지막 일일 결산/리셋 이후) 로그만
function sessionLogs(logs, sessionStartIso) {
  const t = sessionStartIso ? new Date(sessionStartIso).getTime() : 0;
  return logs.filter((l) => new Date(l.created_at).getTime() >= t);
}

async function updateModule(id, patch, label) {
  return checkDb(`modules 업데이트 #${id} (${label})`, await supabase.from('modules').update(patch).eq('id', id));
}

async function insertLog(row) {
  return checkDb(`trade_logs 기록 (#${row.module_id} ${row.action_type} ${row.ticker})`,
    await supabase.from('trade_logs').insert(row), { fatal: false });
}

// ---------------------------------------------------------------------
// 4. Finnhub API (스로틀 + 429 재시도)
// ---------------------------------------------------------------------
let lastFinnhubAt = 0;
let finnhubCalls = 0;

async function finnhub(path, params = {}) {
  const url = new URL(`https://finnhub.io/api/v1/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set('token', FINNHUB_API_KEY);

  for (let attempt = 1; attempt <= 2; attempt++) {
    const wait = lastFinnhubAt + FINNHUB_MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastFinnhubAt = Date.now();
    finnhubCalls++;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (res.status === 429) {
        console.warn(`⚠ [FINNHUB] 429 레이트 리밋 (${path} ${params.symbol || ''}) — 5초 대기 후 재시도`);
        await sleep(5000);
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      console.warn(`⚠ [FINNHUB] ${path} ${params.symbol || ''} 실패 (시도 ${attempt}/2): ${e.message}`);
      if (attempt === 2) return null;
      await sleep(1500);
    }
  }
  return null;
}

function validateQuote(symbol, q) {
  if (!q) return { ok: false, why: '응답 없음' };
  const c = num(q.c), pc = num(q.pc);
  if (c <= 0 || pc <= 0) return { ok: false, why: `가격 0 (잘못된 티커 가능성) c=${q.c} pc=${q.pc}` };
  const move = Math.abs((c - pc) / pc) * 100;
  if (move > PRICE_SPIKE_LIMIT_PCT) return { ok: false, why: `비정상 스파이크 의심 (${move.toFixed(1)}%)` };
  let h = num(q.h), l = num(q.l), o = num(q.o);
  if (h <= 0 || l <= 0 || h < l) { h = Math.max(c, pc); l = Math.min(c, pc); }
  if (o <= 0) o = pc;
  return { ok: true, quote: { symbol, c, pc, h: Math.max(h, c), l: Math.min(l, c), o, dp: ((c - pc) / pc) * 100 } };
}

async function fetchQuotes(symbols) {
  const out = new Map();
  for (const s of symbols) {
    const raw = await finnhub('quote', { symbol: s });
    const v = validateQuote(s, raw);
    if (v.ok) out.set(s, v.quote);
    else console.warn(`⚠ [QUOTE] ${s} 제외: ${v.why}`);
  }
  return out;
}

async function fetchNews(symbol) {
  const data = await finnhub('company-news', {
    symbol, from: utcDateNDaysAgo(NEWS_LOOKBACK_DAYS), to: utcDateNDaysAgo(0),
  });
  if (!Array.isArray(data)) return [];
  return data
    .filter((n) => n && n.headline)
    .sort((a, b) => num(b.datetime) - num(a.datetime))
    .slice(0, 15)
    .map((n) => ({ headline: String(n.headline), datetime: num(n.datetime) * 1000, source: n.source || '' }));
}

// ---------------------------------------------------------------------
// 5. Gemini LLM (실패 시 null 반환 → 규칙 엔진 fallback)
// ---------------------------------------------------------------------
let llmCalls = 0, llmFails = 0, lastLlmAt = 0;

async function geminiJson(prompt) {
  if (!GEMINI_API_KEY) return null;
  const wait = lastLlmAt + LLM_CALL_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastLlmAt = Date.now();
  llmCalls++;

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: {
      temperature: 0.3,
      maxOutputTokens: 800,
      responseMimeType: 'application/json',
      thinkingConfig: { thinkingBudget: 0 },
    },
  };
  const post = (b) => fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
    body: JSON.stringify(b),
    signal: AbortSignal.timeout(25000),
  });

  try {
    let res = await post(body);
    if (res.status === 400) {
      // 일부 모델은 thinkingConfig 미지원 → 제거 후 1회 재시도
      delete body.generationConfig.thinkingConfig;
      res = await post(body);
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status} ${t.slice(0, 200)}`);
    }
    const j = await res.json();
    const text = (j?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('').trim();
    if (!text) throw new Error('빈 응답');
    const cleaned = text.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
    return JSON.parse(cleaned);
  } catch (e) {
    llmFails++;
    console.warn(`⚠ [LLM] Gemini 호출 실패 → 규칙 엔진 fallback: ${e.message}`);
    return null;
  }
}

function buildLlmPrompt(m, candidates) {
  const prof = MODULE_PROFILES[m.id];
  const filters = [
    `선반영필터=${m.priced_in_filter ? 'ON' : 'OFF'}`,
    `과열차단=${m.overheat_block ? 'ON' : 'OFF'}`,
    `가이던스우선=${m.guidance_first ? 'ON' : 'OFF'}`,
    `빅뉴스냉각3h=${m.big_news_cooling_3h ? 'ON' : 'OFF'}`,
  ].join(', ');
  const lines = candidates.map(({ a, ms }) => {
    const heads = a.news.slice(0, 2).map((n) => `"${n.headline.slice(0, 120)}"`).join(' / ') || '최근 뉴스 없음';
    return `- ${a.symbol} (${a.sector || '-'}) 현재가 ${usd(a.c)}, 등락 ${pctStr(a.dp)}, 일중변동 ${a.rangePct.toFixed(2)}%, `
      + `HVL ${usd(a.hvl)}, PutWall ${usd(a.putWall)}, CallWall ${usd(a.callWall)}, Jev ${a.jevScore}, 모듈점수 ${ms}, `
      + `감성 ${a.sentiment}, 눌림목 ${a.isDip ? 'Y' : 'N'}, 과열 ${a.isOverheated ? 'Y' : 'N'} | 뉴스: ${heads}`;
  }).join('\n');

  return `너는 미국 주식 모의 포워드 테스트의 AI 매매 모듈 "${m.code_name} (${m.name})"이다.
투자 성향: ${prof.persona}
진입 필수조건: ${prof.entryDesc}
이후 청산 규칙: ${(() => { const s = profileSummary(m.id); return `추매 ${s.add} | 익절 ${s.takeProfit} | 손절 ${s.stop}`; })()}
방어 필터 상태: ${filters}
보유 현금: ${usd(m.cash_usd)} (현재 0주 보유, 오늘 1차 신규 진입 1회 판단)
아래 후보는 규칙 엔진이 1차로 거른 종목이다. 성향에 가장 맞는 1종목을 매수(BUY)하거나, 마땅치 않으면 관망(HOLD)하라.

후보:
${lines}

반드시 아래 JSON 한 개만 출력하라. 다른 텍스트 금지.
{"decision":"BUY" 또는 "HOLD","ticker":"후보 중 티커 또는 빈 문자열","confidence":0~100 정수,"comment":"한국어 1~2문장 판단 근거"}`;
}

// ---------------------------------------------------------------------
// 6. STEP 2 — Jev 정제 · 스코어링
// ---------------------------------------------------------------------
// 편향 없는 대칭 기준선: HVL = (일중 피벗 + 전일 종가) / 2
//  - 피벗 = (고가+저가+현재가)/3 → 상승일엔 HVL이 현재가 아래, 하락일엔 위에 형성 (항상 위로 쏠리는 버그 제거)
//  - Put/Call Wall = HVL ± 밴드 (밴드 = max(일중레인지, 전일종가의 2%)) → HVL 기준 완전 대칭
function computeLevels(q) {
  const pivot = (q.h + q.l + q.c) / 3;
  const hvl = (pivot + q.pc) / 2;
  const band = Math.max(q.h - q.l, q.pc * 0.02);
  return { hvl, putWall: hvl - band, callWall: hvl + band };
}

function analyzeNews(news) {
  let sentiment = 0, posCount = 0, guidanceNeg = false, guidanceMention = false;
  for (const n of news) {
    const h = ` ${n.headline.toLowerCase()} `;
    const pos = POS_WORDS.filter((w) => h.includes(` ${w}`)).length;
    const neg = NEG_WORDS.filter((w) => h.includes(` ${w}`)).length;
    if (pos > neg) posCount++;
    sentiment += clamp(pos - neg, -2, 2);
    if (GUIDANCE_WORDS.some((w) => h.includes(w))) {
      guidanceMention = true;
      if (GUIDANCE_NEG_WORDS.some((w) => h.includes(` ${w}`))) guidanceNeg = true;
    }
  }
  return { sentiment: clamp(sentiment, -5, 5), posCount, guidanceNeg, guidanceMention };
}

function baseAnalysis(q, meta, heldSet) {
  const lv = computeLevels(q);
  const rangePct = ((q.h - q.l) / q.pc) * 100;
  const distPut = Math.abs(q.c - lv.putWall) / q.c * 100;
  const distCall = Math.abs(q.c - lv.callWall) / q.c * 100;
  const nearWall = Math.min(distPut, distCall) <= TRIG.WALL_PROXIMITY_PCT;
  const nearPutWall = q.c >= lv.putWall && (q.c - lv.putWall) / q.c * 100 <= RULES.PUT_SUPPORT_PCT;
  const hvlBreakout = q.o <= lv.hvl && q.c > lv.hvl;
  const posInRange = q.h > q.l ? (q.c - q.l) / (q.h - q.l) : 0.5;
  const isOverheated = q.dp >= RULES.OVERHEAT_DP || (q.dp >= RULES.OVERHEAT_SOFT_DP && posInRange >= 0.9);
  const isDip = q.dp <= -1 && q.dp >= -4 && q.c >= lv.putWall;
  const isBigNewsCrash = q.dp <= RULES.BIG_NEWS_CRASH_DP;
  const sector = meta?.sector || '';
  const isTheme = THEME_SECTOR_KEYWORDS.some((k) => new RegExp(`\\b${k}\\b`, 'i').test(sector));
  return {
    ...q, ...lv, sector, name: meta?.name || q.symbol,
    rangePct, nearWall, nearPutWall, hvlBreakout, isOverheated, isDip, isBigNewsCrash, isTheme,
    held: heldSet.has(q.symbol),
    news: [], newsFetched: false, sentiment: 0, posCount: 0, guidanceNeg: false,
    isPricedInRisk: false, jevScore: 50, triggers: [],
  };
}

function scoreJev(a) {
  let s = 60;
  s += a.sentiment * 3;
  if (a.isDip) s += 10;
  if (a.nearPutWall) s += 6;
  s += a.c > a.hvl ? 4 : -2;
  if (a.isOverheated) s -= 12;
  if (a.isPricedInRisk) s -= 10;
  if (a.isBigNewsCrash) s -= 15;
  if (a.guidanceNeg) s -= 8;
  if (a.rangePct > 6) s -= 4;
  return round(clamp(s, 35, 98), 1);
}

function moduleScore(m, a) {
  let s = a.jevScore;
  switch (m.id) {
    case 1: if (Math.abs(a.dp) > 5) s -= 5; if (a.isDip) s += 3; break;
    case 2: if (a.nearWall) s += 8; if (a.hvlBreakout) s += 6; break;
    case 3: if (a.dp > 2) s -= 8; if (a.isDip) s += 8; if (a.sentiment >= 2) s -= 4; break;
    case 4: if (a.isTheme) s += 6; if (a.dp > 0.5) s += 5; break;
    case 5: s += SMART_MONEY_SET.has(a.symbol) ? 8 : -6; break;
    case 6: if (a.dp < 0 && a.sentiment < 0) s += 10; if (a.isDip) s += 6; if (a.dp > 3) s -= 10; break;
    default: break;
  }
  return round(clamp(s, 0, 100), 1);
}

// ---------------------------------------------------------------------
// 7. PRE-STEP — 데일리 자동 초기화
// ---------------------------------------------------------------------
async function dailyReset(modules, prevSessionDate, todayKst, sessionStartIso) {
  console.log(`\n🔄 [PRE-STEP] 데일리 리셋 시작 — 이전 세션: ${prevSessionDate || '(없음/최초 실행)'} → 오늘 세션: ${todayKst}`);

  // 1) 전일 스냅샷 (최초 실행 / 주말 세션이면 기록할 장이 없으므로 생략)
  if (prevSessionDate && prevSessionDate === todayKst) {
    // 같은 날 수동 재리셋(last_reset_date 를 비우고 재실행) — 오늘 세션 성적은 내일 아침 리셋 때 기록해야 하므로 스냅샷 생략
    console.log(`   ℹ 같은 날(${todayKst}) 수동 재리셋 — 성적 스냅샷 생략 (오늘 성적은 내일 아침에 기록)`);
  } else if (prevSessionDate && SKIP_WEEKEND_SESSIONS && isWeekendSessionKst(prevSessionDate)) {
    console.log(`   ℹ 이전 세션 ${prevSessionDate}는 주말(미국장 없음) — 성적 스냅샷 생략`);
  } else if (prevSessionDate) {
    const held = modules.filter((m) => m.shares > 0);
    const ctxLogsForSnapshot = sessionLogs(await loadRecentLogs(), sessionStartIso);
    const finalQuotes = held.length ? await fetchQuotes([...new Set(held.map((m) => m.holding_ticker))]) : new Map();
    const rows = modules.map((m) => {
      // 보유분은 최종 시세로 평가, 0주는 실현손익만 반영
      let roi = m.shares > 0 ? m.roi_pct : accountRoi(m, m.cash_usd, 0, 0);
      const q = finalQuotes.get(m.holding_ticker);
      if (m.shares > 0 && q) roi = accountRoi(m, m.cash_usd, m.shares, q.c);
      const tradedTickers = [...new Set(ctxLogsForSnapshot.filter((l) => l.module_id === m.id && l.action_type?.startsWith('BUY')).map((l) => l.ticker))];
      const equity = m.cash_usd + (m.shares > 0 ? m.shares * (q ? q.c : m.invested_usd / m.shares) : 0);
      return {
        trade_date: prevSessionDate,
        module_id: m.id,
        holding_ticker: m.shares > 0 ? m.holding_ticker : (tradedTickers.length ? `${tradedTickers.join('→')}(청산)` : CASH_LABEL),
        final_roi_pct: round(roi, 4),
        equity_usd: round(equity, 2),
        cum_roi_pct: round(roi, 4),
      };
    });
    checkDb('daily_summaries 스냅샷 저장',
      await supabase.from('daily_summaries').upsert(rows, { onConflict: 'trade_date,module_id', ignoreDuplicates: true }));
    rows.forEach((r) => console.log(`   📸 #${r.module_id} ${r.holding_ticker} 최종 ${pctStr(r.final_roi_pct)}`));
  } else {
    console.log('   ℹ 최초 실행 — 전일 스냅샷 생략');
  }

  // 2) 6개 모듈 시작 자본 현금관망 리셋 (필터·분할비율 설정은 유지)
  checkDb('modules 데일리 리셋',
    await supabase.from('modules').update({
      cash_usd: START_CASH_USD, base_usd: START_CASH_USD, day_start_equity_usd: START_CASH_USD, invested_usd: 0, holding_ticker: CASH_LABEL,
      shares: 0, avg_price_usd: 0, roi_pct: 0, realized_pnl_usd: 0, peak_price_usd: 0,
    }).gte('id', 1));

  // 3) 전일 체결·냉각기 로그 전부 삭제
  checkDb('trade_logs 전체 삭제', await supabase.from('trade_logs').delete().gte('id', 0));

  // 4) 전일 LLM 관망 쿨다운 초기화
  checkDb('LLM 쿨다운 초기화',
    await supabase.from('system_state').upsert(
      Object.keys(MODULE_PROFILES).map((id) => ({ key: `llm_hold_until_m${id}`, value: '' })),
      { onConflict: 'key' }), { fatal: false });

  // 5) 오늘 날짜 기록 → 하루 1회 보장
  await setState('last_reset_date', todayKst);
  await setState('last_reset_at', new Date().toISOString());
  console.log(`✅ [DAILY RESET 완료] ${todayKst} — 6개 모듈 ${usd(START_CASH_USD)} × 6 = ${usd(START_CASH_USD * 6)} 재시작\n`);
}

// 누적 모드 최초 시작 (1회): 전 모듈 START_CASH_USD 로 출발, 이전 시험 기록 정리
async function cumulativeGenesis(todayKst) {
  console.log(`\n🌱 [누적 운용 시작] ${todayKst} — 6개 모듈 ${usd(START_CASH_USD)} × 6 = ${usd(START_CASH_USD * 6)} 로 출발 (이후 리셋 없음)`);
  checkDb('modules 누적 시작 초기화',
    await supabase.from('modules').update({
      cash_usd: START_CASH_USD, base_usd: START_CASH_USD, day_start_equity_usd: START_CASH_USD,
      invested_usd: 0, holding_ticker: CASH_LABEL, shares: 0, avg_price_usd: 0, roi_pct: 0,
      realized_pnl_usd: 0, peak_price_usd: 0,
    }).gte('id', 1));
  checkDb('이전 시험 로그 삭제', await supabase.from('trade_logs').delete().gte('id', 0));
  checkDb('이전 시험 성적 삭제', await supabase.from('daily_summaries').delete().gte('id', 0));
  const now = new Date().toISOString();
  checkDb('누적 운용 상태 저장', await supabase.from('system_state').upsert([
    { key: 'cumulative_start_date', value: todayKst },
    { key: 'last_reset_date', value: todayKst },
    { key: 'last_reset_at', value: now },
    ...Object.keys(MODULE_PROFILES).map((id) => ({ key: `llm_hold_until_m${id}`, value: '' })),
  ], { onConflict: 'key' }));
  console.log('✅ [누적 운용 시작 완료]\n');
}

// 누적 모드 일일 결산 (매일 1회): 포지션·현금·로그는 그대로 두고, 전일 성적만 기록
async function dailyClose(modules, prevSessionDate, todayKst) {
  console.log(`\n📒 [일일 결산] 이전 세션 ${prevSessionDate || '-'} 마감 → 오늘 세션 ${todayKst} (보유 종목·현금은 그대로 이어감)`);
  const weekend = SKIP_WEEKEND_SESSIONS && isWeekendSessionKst(prevSessionDate);
  const held = modules.filter((m) => m.shares > 0);
  const finalQuotes = held.length ? await fetchQuotes([...new Set(held.map((m) => m.holding_ticker))]) : new Map();
  const rows = [];
  for (const m of modules) {
    const q = finalQuotes.get(m.holding_ticker);
    const px = m.shares > 0 ? (q ? q.c : m.invested_usd / m.shares) : 0;
    const equity = round(m.cash_usd + m.shares * px, 2);
    const dayStart = num(m.day_start_equity_usd) > 0 ? num(m.day_start_equity_usd) : moduleBase(m);
    const dailyRoi = dayStart > 0 ? ((equity - dayStart) / dayStart) * 100 : 0;
    const cumRoi = accountRoi(m, m.cash_usd, m.shares, px);
    if (prevSessionDate && !weekend) {
      rows.push({
        trade_date: prevSessionDate, module_id: m.id,
        holding_ticker: m.shares > 0 ? m.holding_ticker : CASH_LABEL,
        final_roi_pct: round(dailyRoi, 4), equity_usd: equity, cum_roi_pct: round(cumRoi, 4),
      });
    }
    await updateModule(m.id, { day_start_equity_usd: equity }, '일일 결산 기준자산 갱신');
    m.day_start_equity_usd = equity;
  }
  if (rows.length) {
    checkDb('daily_summaries 일일 결산 저장',
      await supabase.from('daily_summaries').upsert(rows, { onConflict: 'trade_date,module_id', ignoreDuplicates: true }));
    rows.forEach((r) => console.log(`   📸 #${r.module_id} ${r.holding_ticker} 일간 ${pctStr(r.final_roi_pct)} | 누적 ${pctStr(r.cum_roi_pct)} | 총자산 ${usd(r.equity_usd)}`));
  } else {
    console.log(`   ℹ ${weekend ? '주말 세션(미국장 없음)' : '기록할 이전 세션 없음'} — 성적 기록 생략`);
  }
  await setState('last_reset_date', todayKst);
  await setState('last_reset_at', new Date().toISOString());
  console.log('✅ [일일 결산 완료]\n');
}

// ---------------------------------------------------------------------
// 8. 사전 작업 — 보유 계좌 실시간 평가 동기화
// ---------------------------------------------------------------------
// 수익률 기준 원금 (base_usd): 누적 모드 = 최초 시작 자본, 데일리 모드 = 당일 시작 자본
const moduleBase = (m) => (num(m.base_usd) > 0 ? num(m.base_usd) : m.cash_usd + m.shares * m.avg_price_usd);
// 매수 금액 기준 자본 = 현금 + 보유 원가 = 시작 자본 + 지금까지 '확정된' 손익 (미실현 평가손익은 제외)
//  → 익절하면 다음 매수가 커지고, 손절하면 작아진다
const sizingCapital = (m) => m.cash_usd + m.shares * m.avg_price_usd;

// 계좌 수익률 = (현금 + 보유 평가액 - 원금) / 원금 → 실현손익 + 미실현손익 모두 반영
//  0주 수익률 방어: 0주면 시세를 전혀 쓰지 않고 (현금 - 원금)만 반영 → 매매가 없었다면 정확히 0.00%
function accountRoi(m, cash, shares, price) {
  const base = moduleBase(m);
  if (base <= 0) return 0;
  const evalv = shares > 0 ? shares * price : 0;
  return ((cash + evalv - base) / base) * 100;
}

async function syncHoldings(modules, quotes) {
  for (const m of modules) {
    if (m.shares <= 0) {
      const roi = round(accountRoi(m, m.cash_usd, 0, 0), 4);
      if (roi !== round(m.roi_pct, 4) || m.invested_usd !== 0 || m.avg_price_usd !== 0 || m.holding_ticker !== CASH_LABEL) {
        const patch = { roi_pct: roi, invested_usd: 0, avg_price_usd: 0, peak_price_usd: 0, holding_ticker: CASH_LABEL };
        await updateModule(m.id, patch, '0주 정합성 보정');
        Object.assign(m, patch);
      }
      continue;
    }
    const q = quotes.get(m.holding_ticker);
    if (!q) { console.warn(`⚠ [SYNC] #${m.id} ${m.holding_ticker} 시세 없음 — 이전 평가 유지`); continue; }
    const invested = round(m.shares * q.c, 2);
    const roi = round(accountRoi(m, m.cash_usd, m.shares, q.c), 4);
    const peak = round(Math.max(m.peak_price_usd || 0, q.c), 4);
    if (invested !== round(m.invested_usd, 2) || roi !== round(m.roi_pct, 4) || peak !== round(m.peak_price_usd, 4)) {
      await updateModule(m.id, { invested_usd: invested, roi_pct: roi, peak_price_usd: peak }, '실시간 평가');
      m.invested_usd = invested; m.roi_pct = roi; m.peak_price_usd = peak;
    }
    const gain = ((q.c - m.avg_price_usd) / m.avg_price_usd) * 100;
    console.log(`   💼 #${m.id} ${m.holding_ticker} ${m.shares}주 @평단 ${usd(m.avg_price_usd)} → 현재 ${usd(q.c)} (${pctStr(gain)}) | 계좌 ${pctStr(roi)}`);
  }
}

// ---------------------------------------------------------------------
// 9. STEP 3 · 4 — 모듈별 필터 검증 + 매매 집행
// ---------------------------------------------------------------------
function coolingActive(logs, moduleId, ticker) {
  const since = Date.now() - RULES.COOLING_HOURS * 3600000;
  return logs.some((l) => l.module_id === moduleId && l.ticker === ticker && l.action_type === 'COOLING'
    && new Date(l.created_at).getTime() >= since);
}

function entryBlocks(m, a, logs) {
  const b = [];
  if (m.overheat_block && a.isOverheated) b.push('과열차단');
  if (m.priced_in_filter && a.isPricedInRisk) b.push('선반영필터');
  if (m.guidance_first && a.guidanceNeg) b.push('가이던스우선');
  if (m.big_news_cooling_3h && (a.isBigNewsCrash || coolingActive(logs, m.id, a.symbol))) b.push('빅뉴스냉각3h');
  return b;
}

function triggerText(a) {
  return a.triggers.length ? a.triggers.join(' · ') : '보유종목 점검';
}

async function executeBuy(m, a, n, actionType, reason, ctx, jev) {
  const cost = round(n * a.c, 2);
  if (n <= 0 || cost > m.cash_usd + 0.001) {
    console.warn(`⚠ [EXEC] #${m.id} ${a.symbol} ${actionType} 취소 — 수량/현금 부족 (n=${n}, cost=${cost}, cash=${m.cash_usd})`);
    return false;
  }
  const newShares = m.shares + n;
  const newAvg = (m.avg_price_usd * m.shares + a.c * n) / newShares;
  const newCash = round(m.cash_usd - cost, 2);
  const patch = {
    cash_usd: newCash,
    shares: newShares,
    avg_price_usd: round(newAvg, 4),
    holding_ticker: a.symbol,
    invested_usd: round(newShares * a.c, 2),
    peak_price_usd: round(m.shares > 0 ? Math.max(m.peak_price_usd || 0, a.c) : a.c, 4),
    roi_pct: round(accountRoi(m, newCash, newShares, a.c), 4),
  };
  await updateModule(m.id, patch, actionType);
  Object.assign(m, patch);

  const row = {
    module_id: m.id, ticker: a.symbol, action_type: actionType, shares: n,
    price: round(a.c, 4), reason, jev_score: jev, trigger_type: triggerText(a),
  };
  await insertLog(row);
  const rec = { ...row, created_at: new Date().toISOString() };
  ctx.logs.push(rec); ctx.session.push(rec);
  ctx.trades++;
  console.log(`   🟥 #${m.id} ${actionType} ${a.symbol} ${n}주 @ ${usd(a.c)} (=${usd(cost)}) | 잔여현금 ${usd(newCash)}`);
  return true;
}

async function executeSell(m, a, n, actionType, reason, ctx) {
  n = Math.min(Math.trunc(n), m.shares);
  if (n <= 0) return false;
  const proceeds = round(n * a.c, 2);
  const pnl = round(n * (a.c - m.avg_price_usd), 2);
  const newShares = m.shares - n;
  const newCash = round(m.cash_usd + proceeds, 2);
  const patch = {
    cash_usd: newCash,
    shares: newShares,
    realized_pnl_usd: round((m.realized_pnl_usd || 0) + pnl, 2),
    roi_pct: round(accountRoi(m, newCash, newShares, a.c), 4),
    ...(newShares === 0
      ? { holding_ticker: CASH_LABEL, avg_price_usd: 0, invested_usd: 0, peak_price_usd: 0 }
      : { invested_usd: round(newShares * a.c, 2) }),
  };
  await updateModule(m.id, patch, actionType);
  const gainPct = ((a.c - m.avg_price_usd) / m.avg_price_usd) * 100;
  Object.assign(m, patch);

  const row = {
    module_id: m.id, ticker: a.symbol, action_type: actionType, shares: n,
    price: round(a.c, 4), reason: `${reason} (실현손익 ${usdSigned(pnl)}, ${pctStr(gainPct)})`,
    jev_score: a.jevScore, trigger_type: triggerText(a),
  };
  await insertLog(row);
  const rec = { ...row, created_at: new Date().toISOString() };
  ctx.logs.push(rec); ctx.session.push(rec);
  ctx.trades++;
  console.log(`   🟦 #${m.id} ${actionType} ${a.symbol} ${n}주 @ ${usd(a.c)} (=${usd(proceeds)}, 실현 ${usdSigned(pnl)}) | 잔여 ${newShares}주 · 현금 ${usd(newCash)}`);
  return true;
}

async function tryEntry(m, analyses, ctx) {
  const prof = MODULE_PROFILES[m.id];
  const soldToday = new Set(ctx.session.filter((l) => l.module_id === m.id && l.action_type?.startsWith('SELL')).map((l) => l.ticker));
  if (soldToday.size && !prof.reentry) {
    console.log(`   · #${m.id} 오늘 이미 청산 완료 — 이 모듈은 당일 재진입 없음`);
    return;
  }
  const scored = [];
  for (const a of analyses) {
    if (soldToday.has(a.symbol)) continue;           // 같은 종목 당일 재진입 금지
    if (!prof.entry(a)) continue;                    // 모듈 성향 필수조건
    if (a.c * 2 > m.cash_usd) continue;              // 최소 2주 매수 원칙
    const blocks = entryBlocks(m, a, ctx.logs);
    if (blocks.length) continue;
    const ms = moduleScore(m, a);
    if (ms < prof.threshold) continue;
    scored.push({ a, ms });
  }
  scored.sort((x, y) => y.ms - x.ms);
  // 분할 1차 예산 안에서 2주 이상 살 수 있는 종목이 있으면 그 종목들만 후보로 (2주 강제매수로 예산 초과 방지)
  const splitBudget = Math.min(m.cash_usd, sizingCapital(m) * (m.split_1st_pct / 100));
  const fits = scored.filter(({ a }) => a.c * 2 <= splitBudget);
  if (fits.length) scored.splice(0, scored.length, ...fits);
  if (!scored.length) {
    console.log(`   · #${m.id} 신규 진입 후보 없음 (필수조건: ${prof.entryDesc} / 임계 ${prof.threshold}점)`);
    return;
  }

  let pick = scored[0];
  let aiLabel = `규칙엔진(${m.ai_model} 페르소나)`;
  let comment = `모듈점수 ${pick.ms}점 최상위 후보 자동 선택`;

  const holdKey = `llm_hold_until_m${m.id}`;
  const holdUntil = num(ctx.state[holdKey]);
  if (GEMINI_API_KEY && holdUntil > Date.now()) {
    console.log(`   · #${m.id} LLM 관망 쿨다운 중 (~${new Date(holdUntil).toISOString()}) — 진입 보류`);
    return;
  }

  if (GEMINI_API_KEY) {
    const cands = scored.slice(0, MAX_LLM_CANDIDATES);
    const ans = await geminiJson(buildLlmPrompt(m, cands));
    if (ans && typeof ans === 'object') {
      const decision = String(ans.decision || '').toUpperCase();
      const tk = String(ans.ticker || '').toUpperCase().trim();
      const cmt = String(ans.comment || '').slice(0, 300);
      if (decision === 'HOLD') {
        const until = Date.now() + LLM_HOLD_COOLDOWN_MIN * 60000;
        ctx.state[holdKey] = String(until);
        await setState(holdKey, until, { fatal: false });
        console.log(`   · #${m.id} AI 관망 판단: ${cmt || '(코멘트 없음)'} — ${LLM_HOLD_COOLDOWN_MIN}분 쿨다운`);
        return;
      }
      const found = cands.find((c) => c.a.symbol === tk);
      if (decision === 'BUY' && found) {
        pick = found;
        aiLabel = `AI(Gemini · ${m.ai_model} 페르소나, 확신 ${clamp(Math.round(num(ans.confidence)), 0, 100)})`;
        comment = cmt || 'AI 매수 판단';
      } else {
        console.warn(`⚠ [LLM] #${m.id} 응답 형식 불일치 (decision=${decision}, ticker=${tk}) → 규칙 엔진 fallback`);
        aiLabel = `규칙엔진 fallback(${m.ai_model} 페르소나)`;
      }
    } else {
      aiLabel = `규칙엔진 fallback(${m.ai_model} 페르소나)`;
    }
  }

  const a = pick.a;
  const budget = Math.min(m.cash_usd, sizingCapital(m) * (m.split_1st_pct / 100));
  let n = Math.floor(budget / a.c);
  if (n < 2) n = a.c * 2 <= m.cash_usd ? 2 : 0;     // 최소 2주 원칙
  if (n < 2) { console.log(`   · #${m.id} ${a.symbol} 2주 매수 불가 — 스킵`); return; }

  const reason = `[자동발동: ${triggerText(a)}] Jev ${a.jevScore} / 모듈점수 ${pick.ms} | ${aiLabel}: ${comment}`;
  await executeBuy(m, a, n, 'BUY_1ST', reason, ctx, a.jevScore);
}

// 현재 포지션(마지막 1차 진입 이후)의 로그만 추출
function positionLogs(logs, m) {
  let start = -1;
  logs.forEach((l, i) => { if (l.module_id === m.id && l.ticker === m.holding_ticker && l.action_type === 'BUY_1ST') start = i; });
  return start < 0 ? [] : logs.slice(start).filter((l) => l.module_id === m.id && l.ticker === m.holding_ticker);
}

// 보유 모듈: 손절 → 익절 → 추매 순으로 점검, 실행 1회당 1건만 집행
async function manageHolding(m, a, ctx) {
  if (!a) { console.log(`   · #${m.id} 보유종목 ${m.holding_ticker} 분석 데이터 없음 — 청산·추매 점검 생략`); return; }
  const p = MODULE_PROFILES[m.id];
  const gain = ((a.c - m.avg_price_usd) / m.avg_price_usd) * 100;
  const peak = Math.max(m.peak_price_usd || 0, a.c);
  const peakGain = ((peak - m.avg_price_usd) / m.avg_price_usd) * 100;
  const pos = positionLogs(ctx.logs, m);
  const cnt = (type) => pos.filter((l) => l.action_type === type).length;
  const head = `[청산·추매 점검: 평단 ${usd(m.avg_price_usd)} 대비 ${pctStr(gain)}] Jev ${a.jevScore} | 규칙엔진(${m.ai_model} 전략규칙)`;
  const cooling = m.big_news_cooling_3h && (a.isBigNewsCrash || coolingActive(ctx.logs, m.id, a.symbol));

  // 1) 손절
  if (gain <= p.stop) {
    return executeSell(m, a, m.shares, 'SELL_STOP', `${head}: 손절선 ${p.stop}% 도달 → 전량 손절`, ctx);
  }
  if (p.wallStop && a.c < a.putWall * 0.99) {
    return executeSell(m, a, m.shares, 'SELL_STOP', `${head}: Put Wall ${usd(a.putWall)} -1% 이탈(수급 구조 붕괴) → 전량 손절`, ctx);
  }

  // 2) 익절
  if (p.tpAtCallWall && gain > 0 && a.c >= a.callWall * 0.995) {
    return executeSell(m, a, m.shares, 'SELL_TP', `${head}: Call Wall ${usd(a.callWall)} 터치 → 전량 익절`, ctx);
  }
  if (p.fullTp != null && gain >= p.fullTp) {
    return executeSell(m, a, m.shares, 'SELL_TP', `${head}: 목표 +${p.fullTp}% 도달 → 전량 익절`, ctx);
  }
  if (p.revertTp && gain >= 1 && a.c >= a.hvl) {
    return executeSell(m, a, m.shares, 'SELL_TP', `${head}: HVL ${usd(a.hvl)} 평균회귀 완료 → 전량 익절`, ctx);
  }
  if (p.partialTp && gain >= p.partialTp.at && cnt('SELL_PARTIAL') === 0) {
    const n = Math.floor(m.shares * p.partialTp.pct / 100);
    if (n >= 1 && n < m.shares) {
      return executeSell(m, a, n, 'SELL_PARTIAL', `${head}: +${p.partialTp.at}% 도달 → 보유 ${p.partialTp.pct}% 분할 익절`, ctx);
    }
  }
  if (p.trail && peakGain >= p.trail.activateAt && a.c <= peak * (1 - p.trail.pct / 100)) {
    return executeSell(m, a, m.shares, 'SELL_TRAIL',
      `${head}: 고점 ${usd(peak)}(+${peakGain.toFixed(2)}%) 대비 -${p.trail.pct}% 이탈 → 트레일링 스톱 전량 매도`, ctx);
  }

  // 3) 물타기
  if (m.split_water_pct > 0 && !cooling) {
    const stages = p.water.length || (p.waterAtPutWall ? 1 : 0);
    const done = cnt('BUY_WATER');
    const lvl = p.water[done];
    const hit = p.water.length
      ? (lvl != null && gain <= lvl && a.c >= a.putWall)
      : (p.waterAtPutWall && done === 0 && gain < 0 && a.nearPutWall);
    if (hit) {
      const n = Math.floor(Math.min(m.cash_usd, sizingCapital(m) * (m.split_water_pct / 100) / stages) / a.c);
      if (n >= 1) {
        const why = p.water.length ? `물타기 ${done + 1}단계(${lvl}%) & Put Wall ${usd(a.putWall)} 위 지지` : `Put Wall ${usd(a.putWall)} 터치 지지`;
        return executeBuy(m, a, n, 'BUY_WATER', `${head}: ${why} → 추가 매집`, ctx, a.jevScore);
      }
    }
  } else if (m.split_water_pct > 0 && cooling && gain < 0) {
    console.log(`   · #${m.id} 빅뉴스 냉각기 — 물타기 보류`);
  }

  // 4) 불타기 (과열 아님은 필터 설정과 무관하게 필수)
  if (m.split_pyramid_pct > 0 && !a.isOverheated) {
    const stages = p.pyramid.length || (p.pyramidOnHvl ? 1 : 0);
    const done = cnt('BUY_PYRAMID');
    const lvl = p.pyramid[done];
    const hit = p.pyramid.length
      ? (lvl != null && gain >= lvl && a.c > a.hvl)
      : (p.pyramidOnHvl && done === 0 && gain > 0 && a.hvlBreakout);
    if (hit) {
      const n = Math.floor(Math.min(m.cash_usd, sizingCapital(m) * (m.split_pyramid_pct / 100) / stages) / a.c);
      if (n >= 1) {
        const why = p.pyramid.length ? `불타기 ${done + 1}단계(+${lvl}%) & HVL ${usd(a.hvl)} 위 유지` : `HVL ${usd(a.hvl)} 상향 돌파`;
        return executeBuy(m, a, n, 'BUY_PYRAMID', `${head}: ${why} → 추가 매집`, ctx, a.jevScore);
      }
    }
  }
  console.log(`   · #${m.id} ${m.holding_ticker} 보유 유지 (평단 대비 ${pctStr(gain)}, 고점 ${pctStr(peakGain)})`);
}

async function registerCooling(analyses, modules, ctx) {
  for (const a of analyses.filter((x) => x.isBigNewsCrash)) {
    // 냉각기가 실제로 영향을 주는 모듈에만 기록 (로그 폭주 방지)
    //  - 현금 모듈: 2주 매수가 가능한 종목일 때 (신규 진입 차단 대상)
    //  - 보유 모듈: 바로 그 종목을 보유 중일 때 (물타기 차단 대상)
    const affected = modules.filter((m) => m.big_news_cooling_3h && (
      (m.shares === 0 && a.c * 2 <= m.cash_usd) || (m.shares > 0 && m.holding_ticker === a.symbol)));
    for (const m of affected) {
      if (coolingActive(ctx.logs, m.id, a.symbol)) continue;
      const until = zonedParts('Asia/Seoul', new Date(Date.now() + RULES.COOLING_HOURS * 3600000)).hm;
      const head = a.news[0]?.headline ? ` | 헤드라인: ${a.news[0].headline.slice(0, 140)}` : '';
      const row = {
        module_id: m.id, ticker: a.symbol, action_type: 'COOLING', shares: 0, price: round(a.c, 4),
        reason: `[빅뉴스 급락 ${pctStr(a.dp)}] ${RULES.COOLING_HOURS}시간 냉각기 시작 (~${until} KST 신규진입·물타기 금지)${head}`,
        jev_score: a.jevScore, trigger_type: triggerText(a),
      };
      await insertLog(row);
      const rec = { ...row, created_at: new Date().toISOString() };
      ctx.logs.push(rec); ctx.session.push(rec);
      console.log(`   🧊 #${m.id} ${a.symbol} 냉각기 등록 (${pctStr(a.dp)})`);
    }
  }
}

// ---------------------------------------------------------------------
// 10. 메인 파이프라인
// ---------------------------------------------------------------------
async function main() {
  const t0 = Date.now();
  const kst = kstNow();
  const market = usMarketStatus();
  console.log('='.repeat(70));
  console.log(`🚀 US QUANT JEV ENGINE | KST ${kst.date} ${kst.hm} | 미국장 ${market.open ? 'OPEN' : 'CLOSED'} (${market.label})`);
  console.log('='.repeat(70));

  const state = await loadState();
  let modules = await loadModules();
  if (!['base_usd', 'realized_pnl_usd', 'peak_price_usd', 'day_start_equity_usd'].every((k) => k in modules[0])) {
    console.error('❌ [SCHEMA] modules 테이블에 누적 운용용 컬럼이 없습니다.');
    console.error('   → Supabase SQL Editor에서 migration_v2.sql(아직 안 했다면) → migration_v3.sql 순서로 실행하세요.');
    process.exit(1);
  }

  // ---------------- PRE-STEP: 누적 시작 / 일일 결산 / 데일리 리셋 ----------------
  let justReset = false;
  const lastReset = state.last_reset_date || '';
  if (RUN_MODE === 'cumulative' && !state.cumulative_start_date) {
    await cumulativeGenesis(kst.date);
    Object.assign(state, { cumulative_start_date: kst.date, last_reset_date: kst.date, last_reset_at: new Date().toISOString() });
    modules = await loadModules();
    justReset = true;   // 시작 직후 곧바로 첫 매수
  } else if (kst.hour >= DAILY_RESET_HOUR_KST && lastReset !== kst.date) {
    if (RUN_MODE === 'cumulative') {
      await dailyClose(modules, lastReset, kst.date);
    } else {
      await dailyReset(modules, lastReset, kst.date, state.last_reset_at);
      justReset = true;
    }
    state.last_reset_date = kst.date;
    state.last_reset_at = new Date().toISOString();
    modules = await loadModules();
  } else {
    console.log(`ℹ [PRE-STEP] ${RUN_MODE === 'cumulative' ? '누적 운용 중' : '데일리 모드'} — 결산 불필요 (마지막 ${lastReset || '-'}, 기준 ${DAILY_RESET_HOUR_KST}:00 KST)`);
  }

  // ---------------- 사전 작업: 시세 & 평가 ----------------
  const watch = await loadWatchlist();
  const metaMap = new Map(watch.map((w) => [w.symbol, w]));
  const heldSet = new Set(modules.filter((m) => m.shares > 0).map((m) => m.holding_ticker));
  const symbols = [...new Set([...watch.map((w) => w.symbol), ...heldSet])];
  console.log(`\n📡 [사전 작업] 시세 조회 ${symbols.length}종목 (활성 감시 ${watch.length} + 보유 ${heldSet.size})`);
  const quotes = await fetchQuotes(symbols);
  console.log(`   시세 정상 ${quotes.size}/${symbols.length}`);
  await syncHoldings(modules, quotes);

  const allLogs = await loadRecentLogs();
  const ctx = { logs: allLogs, session: sessionLogs(allLogs, state.last_reset_at), trades: 0, state };

  if (SKIP_WEEKEND_SESSIONS && isWeekendSessionKst(state.last_reset_date)) {
    await finish(t0, kst, `WEEKEND_SESSION(매매 없음) | quotes ${quotes.size}`);
    return;
  }

  const tradingAllowed = !TRADE_ONLY_MARKET_HOURS || market.open || justReset;
  if (!tradingAllowed) {
    await finish(t0, kst, `EVAL_ONLY(장외) | quotes ${quotes.size}`);
    return;
  }
  if (justReset && !market.open) console.log('ℹ 시작/리셋 직후 첫 실행 — 장외이지만 최신 종가 기준으로 첫 매수 진행');

  // ---------------- STEP 0: 발동 기준 판독 ----------------
  const analyses = [...quotes.values()].map((q) => baseAnalysis(q, metaMap.get(q.symbol), heldSet));
  const cashModules = modules.filter((m) => m.shares === 0);
  for (const a of analyses) {
    if (Math.abs(a.dp) >= TRIG.MOVE_PCT) a.triggers.push(`급등락 ${pctStr(a.dp)}`);
    if (a.nearWall) a.triggers.push(`수급벽 근접(Put ${usd(a.putWall)}/Call ${usd(a.callWall)})`);
    if (a.held && a.hvlBreakout) a.triggers.push(`HVL ${usd(a.hvl)} 상향돌파`);
    if (a.rangePct >= TRIG.RANGE_PCT) a.triggers.push(`일중변동 ${a.rangePct.toFixed(2)}%`);
    const normalSpot = !a.isOverheated && !a.isBigNewsCrash;
    if (normalSpot && cashModules.some((m) => a.c * 2 <= m.cash_usd)) a.triggers.push('신규진입 기회');
  }
  const gated = analyses.filter((a) => a.triggers.length > 0);
  const heldAnalyses = analyses.filter((a) => a.held && !a.triggers.length);
  console.log(`\n🚦 [STEP 0] 게이트 통과 ${gated.length}/${analyses.length}종목`);
  gated.forEach((a) => console.log(`   ✔ ${a.symbol.padEnd(6)} ${usd(a.c).padStart(10)} ${pctStr(a.dp).padStart(8)} | ${a.triggers.join(' · ')}`));

  if (!gated.length && !heldAnalyses.length) {
    await finish(t0, kst, `GATE_NONE | quotes ${quotes.size}`);
    return;
  }

  // ---------------- STEP 1: 뉴스 수집 ----------------
  const pipeline = [...gated, ...heldAnalyses];
  const priority = (a) => (a.held ? 1000 : 0) + (a.triggers.some((t) => !t.startsWith('신규진입')) ? 100 : 0) + Math.abs(a.dp);
  const newsTargets = [...pipeline].sort((x, y) => priority(y) - priority(x)).slice(0, MAX_NEWS_TICKERS);
  console.log(`\n📰 [STEP 1] 뉴스 수집 ${newsTargets.length}종목 (최근 ${NEWS_LOOKBACK_DAYS}일)`);
  for (const a of newsTargets) {
    a.news = await fetchNews(a.symbol);
    a.newsFetched = true;
    console.log(`   ${a.symbol}: ${a.news.length}건${a.news[0] ? ` — ${a.news[0].headline.slice(0, 80)}` : ''}`);
  }

  // ---------------- STEP 2: 정제 · 스코어링 ----------------
  console.log('\n🧮 [STEP 2] Jev 스코어링');
  for (const a of pipeline) {
    Object.assign(a, analyzeNews(a.news));
    a.isPricedInRisk = a.posCount >= 2 && a.dp >= RULES.PRICED_IN_DP;
    a.jevScore = scoreJev(a);
    const flags = [a.isOverheated && '과열', a.isPricedInRisk && '선반영', a.isBigNewsCrash && '빅뉴스급락',
      a.isDip && '눌림목', a.guidanceNeg && '가이던스악재'].filter(Boolean).join(',');
    console.log(`   ${a.symbol.padEnd(6)} Jev ${String(a.jevScore).padStart(4)} | HVL ${usd(a.hvl)} Put ${usd(a.putWall)} Call ${usd(a.callWall)} | 감성 ${a.sentiment}${flags ? ` | ${flags}` : ''}`);
  }

  // 빅뉴스 냉각기 등록
  await registerCooling(pipeline, modules, ctx);

  // ---------------- STEP 3·4: 모듈별 판단 & 집행 ----------------
  console.log('\n🤖 [STEP 3·4] 모듈별 판단 · 집행');
  const bySymbol = new Map(pipeline.map((a) => [a.symbol, a]));
  for (const m of modules) {
    try {
      if (m.shares > 0) await manageHolding(m, bySymbol.get(m.holding_ticker), ctx);
      else await tryEntry(m, gated, ctx);
    } catch (e) {
      console.error(`❌ [MODULE #${m.id}] 처리 중 오류: ${e.message}`);
    }
  }

  await finish(t0, kst, `GATE ${gated.length} | TRADES ${ctx.trades} | LLM ${llmCalls - llmFails}/${llmCalls}`);
}

async function finish(t0, kst, status) {
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const summary = `${kst.date} ${kst.hm} KST | ${status} | finnhub ${finnhubCalls}회 | ${secs}s`;
  checkDb('system_state 엔진 상태 저장', await supabase.from('system_state').upsert([
    { key: 'last_engine_run', value: new Date().toISOString() },
    { key: 'last_engine_status', value: summary },
    { key: 'start_cash_usd', value: String(START_CASH_USD) },        // 대시보드 총예산 표시용
    { key: 'run_mode', value: RUN_MODE },
    { key: 'daily_reset_hour_kst', value: String(DAILY_RESET_HOUR_KST) },
    { key: 'module_profiles', value: JSON.stringify(Object.fromEntries(Object.keys(MODULE_PROFILES).map((id) => [id, profileSummary(Number(id))]))) },
  ], { onConflict: 'key' }), { fatal: false });
  console.log(`\n🏁 완료: ${summary}`);
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(`💥 [FATAL] ${e.stack || e.message}`);
    process.exit(1);
  });