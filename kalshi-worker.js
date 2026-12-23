// Cloudflare Worker for Quarter Hour BTC. Paper only: it never places orders and has no account access.
// 1. A read-only relay for Kalshi's public 15-minute Bitcoin market data (GET only, KXBTC15M only).
// 2. A shared paper checker (version 2026-12-22.15): once a minute it runs the same rules v2 as the page,
//    keeps one paper trade list for all your devices in a D1 database, and sends phone alerts by web push.
//    The /shared/ paths need your own SYNC_KEY secret, so nobody else can read your list or sign up for alerts.
const KALSHI = 'https://api.elections.kalshi.com/trade-api/v2';
const ALLOWED_ORIGIN = 'https://crangrulla.github.io';
const SITE = ALLOWED_ORIGIN + '/quarter-hour-btc/';
const CB = 'https://api.exchange.coinbase.com/products/BTC-USD';
const KRAKEN = 'https://api.kraken.com/0/public';
const W = 900, RULES = 'v4', GAP_DEFAULT = 0.08, MAX_TRADES = 500, MAX_SUBS = 10;

const cors = {
  'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Sync-Key',
  'Vary': 'Origin',
};
const json = (o, status = 200) => new Response(JSON.stringify(o), {status, headers: {...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store'}});

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, {headers: cors});
    const url = new URL(request.url);
    if (url.pathname.startsWith('/shared/')) return shared(request, env, url).catch(e => json({error: 'server', msg: String(e && e.message || e)}, 500));
    if (request.method !== 'GET') return new Response('Only GET', {status: 405, headers: cors});

    const q = url.searchParams;
    const okMarkets = url.pathname === '/markets' && q.get('series_ticker') === 'KXBTC15M';
    const okTrades = url.pathname === '/markets/trades' && (q.get('ticker') || '').startsWith('KXBTC15M-');
    // Past minute prices for one 15-minute Bitcoin market (for the exit test).
    const okCandles = /^\/series\/KXBTC15M\/markets\/KXBTC15M-[A-Z0-9-]+\/candlesticks$/.test(url.pathname)
      || /^\/historical\/markets\/KXBTC15M-[A-Z0-9-]+\/candlesticks$/.test(url.pathname);
    if (!okMarkets && !okTrades && !okCandles) return new Response('Not allowed', {status: 404, headers: cors});

    const upstream = await fetch(KALSHI + url.pathname + url.search, {
      headers: {accept: 'application/json'},
      cf: {cacheTtl: okCandles ? 30 : 2, cacheEverything: true},
    });
    const body = await upstream.text();
    return new Response(body, {
      status: upstream.status,
      headers: {...cors, 'Content-Type': 'application/json', 'Cache-Control': 'max-age=2'},
    });
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCheck(env).catch(async e => { try { const p = await get(env, 'status', {}) || {}; await put(env, 'status', {at: now(), err: String(e && e.message || e), tally: p.tally}); } catch {} }));
  },
};

// ---------- storage (D1, one small table) ----------
let ready = false;
async function db(env) {
  if (!env.DB) throw new Error('No D1 database is connected as DB.');
  if (!ready) { await env.DB.prepare('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)').run(); ready = true; }
  return env.DB;
}
async function get(env, k, dflt) {
  const r = await (await db(env)).prepare('SELECT v FROM kv WHERE k = ?').bind(k).first();
  return r ? JSON.parse(r.v) : dflt;
}
async function put(env, k, v) {
  await (await db(env)).prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').bind(k, JSON.stringify(v)).run();
}

// ---------- the /shared/ paths ----------
function sameKey(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function shared(request, env, url) {
  const p = url.pathname;
  const setup = {db: !!env.DB, key: !!env.SYNC_KEY && env.SYNC_KEY.length >= 8};
  if (p === '/shared/ping') return json({ok: true, setup});
  if (!setup.db || !setup.key) return json({error: 'setup', setup}, 503);
  if (p === '/shared/vapid') return json({ok: true, vapid: (await vapidKeys(env)).pub}); // public half only, for the phone's alert sign-up
  if (!sameKey(request.headers.get('X-Sync-Key') || '', env.SYNC_KEY)) return json({error: 'key'}, 401);
  const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};
  if (p === '/shared/state' && request.method === 'GET') {
    const [trades, status, gap, vapid, subs] = await Promise.all([get(env, 'trades', []), get(env, 'status', null), get(env, 'gap', GAP_DEFAULT), vapidKeys(env), get(env, 'subs', [])]);
    return json({ok: true, setup, trades: trades.slice(-300), status, gap, vapid: vapid.pub, devices: subs.length, rules: RULES, now: now()});
  }
  if (request.method !== 'POST') return json({error: 'method'}, 405);
  if (p === '/shared/subscribe') {
    const s = body.sub;
    if (!s || typeof s.endpoint !== 'string' || !/^https:\/\//.test(s.endpoint) || !s.keys || !s.keys.p256dh || !s.keys.auth) return json({error: 'sub'}, 400);
    const subs = (await get(env, 'subs', [])).filter(x => x.endpoint !== s.endpoint);
    subs.push({endpoint: s.endpoint, keys: {p256dh: s.keys.p256dh, auth: s.keys.auth}, label: String(body.label || '').slice(0, 40), at: now()});
    await put(env, 'subs', subs.slice(-MAX_SUBS));
    return json({ok: true, devices: Math.min(subs.length, MAX_SUBS)});
  }
  if (p === '/shared/unsubscribe') {
    const subs = (await get(env, 'subs', [])).filter(x => x.endpoint !== body.endpoint);
    await put(env, 'subs', subs);
    return json({ok: true, devices: subs.length});
  }
  if (p === '/shared/settings') {
    const g = +body.gap;
    if (![0.05, 0.08, 0.12, 0.2].includes(g)) return json({error: 'gap'}, 400);
    await put(env, 'gap', g);
    return json({ok: true, gap: g});
  }
  if (p === '/shared/test') {
    const n = await pushAll(env, {title: 'Quarter Hour BTC', body: 'Test alert from your relay. Paper only.', tag: 'qhb-test'});
    return json({ok: true, sent: n});
  }
  return json({error: 'path'}, 404);
}

// ---------- market data ----------
const now = () => Date.now() / 1000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const n = v => v == null || v === '' ? NaN : +v;
const UA = {'User-Agent': 'quarter-hour-btc-paper-checker', accept: 'application/json'};
async function getJ(u) { const r = await fetch(u, {headers: UA}); if (!r.ok) throw new Error(`${new URL(u).host} ${r.status}`); return r.json(); }

async function hourSigma(src) {
  // Same as the page: standard deviation of 1-minute log returns over the last hour of finished minutes.
  const nowMin = Math.floor(Date.now() / 60000) * 60;
  let closes;
  if (src === 'coinbase') {
    const rows = await getJ(CB + '/candles?granularity=60');
    closes = rows.filter(r => r[0] < nowMin).slice(0, 61).reverse().map(r => +r[4]);
  } else {
    const d = await getJ(KRAKEN + '/OHLC?pair=XBTUSD&interval=1');
    const rows = Object.values(d.result || {}).find(Array.isArray) || [];
    closes = rows.filter(r => r[0] < nowMin).slice(-61).map(r => +r[4]);
  }
  if (closes.length < 10) throw new Error('Not enough minute prices');
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, rets.length - 1));
  return Math.max(sd, 0.00015);
}
async function btcPrice(src) {
  if (src === 'coinbase') return +(await getJ(CB + '/ticker')).price;
  const d = await getJ(KRAKEN + '/Ticker?pair=XBTUSD');
  const t = Object.values(d.result || {})[0];
  return +t.c[0];
}
async function kalshiMarket(start) {
  const end = start + W;
  const d = await getJ(`${KALSHI}/markets?series_ticker=KXBTC15M&min_close_ts=${end - 1}&max_close_ts=${end + 1}`);
  const m = (d.markets || []).find(m => Date.parse(m.close_time) / 1000 === end);
  if (!m) return null;
  return {ticker: m.ticker, yb: n(m.yes_bid_dollars), ya: n(m.yes_ask_dollars), nb: n(m.no_bid_dollars), na: n(m.no_ask_dollars),
    yaSz: n(m.yes_ask_size_fp), ybSz: n(m.yes_bid_size_fp), ptb: m.floor_strike != null ? +m.floor_strike : null, at: now()};
}
const Phi = z => { const t = 1 / (1 + 0.2316419 * Math.abs(z)), d = 0.3989423 * Math.exp(-z * z / 2); const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z > 0 ? 1 - p : p; };

// ---------- the same paper rules v2 as the page ----------
const feeCents = (c, p) => Math.ceil(0.07 * c * p * (1 - p) * 100 - 1e-9) / 100;
const perFee = (c, p) => feeCents(c, p) / c;
const sideQ = (side, k) => side === 'up' ? {bid: k.yb, ask: k.ya} : {bid: k.nb, ask: k.na};
const midOf = q => (q.bid > 0 && q.ask > 0) ? (q.bid + q.ask) / 2 : (q.ask > 0 ? q.ask : q.bid);
const NM = s => s === 'up' ? 'Up' : 'Down';
const pct = p => p == null || isNaN(p) ? '…' : Math.round(p * 100) + '¢';
const usd = v => '$' + Number(v).toLocaleString('en-US', {minimumFractionDigits: 2, maximumFractionDigits: 2});
function fillPrice(side, kind, c, k) {
  if (kind === 'buy') { const p = side === 'up' ? k.ya : k.na, sz = side === 'up' ? k.yaSz : k.ybSz; return {p: Math.min(0.99, p + (isNaN(sz) || sz < c ? 0.01 : 0)), thin: isNaN(sz) || sz < c}; }
  const p = side === 'up' ? k.yb : k.nb, sz = side === 'up' ? k.ybSz : k.yaSz; return {p: Math.max(0.01, p - (isNaN(sz) || sz < c ? 0.01 : 0)), thin: isNaN(sz) || sz < c};
}

async function runCheck(env) {
  const t0 = now(), start = Math.floor(t0 / W) * W, end = start + W;
  const trades = await get(env, 'trades', []), gap = await get(env, 'gap', GAP_DEFAULT);
  let changed = false;
  // Trades from an earlier window: an unfilled buy is "not filled"; a filled one with no sell is held to Kalshi's result.
  for (const e of trades) if (e.start !== start && e.outP == null && !e.held && !e.missed && !e.skipped) { if (e.inP == null) e.missed = true; else e.held = true; if (e.sellT) e.sellT = null; changed = true; }
  // Look up Kalshi's result for held trades.
  let looked = 0;
  for (const e of trades) {
    if (!e.held || e.result || t0 < e.start + W + 20 || looked >= 4) continue;
    looked++;
    try {
      const d = await getJ(`${KALSHI}/markets?series_ticker=KXBTC15M&min_close_ts=${e.start + W - 1}&max_close_ts=${e.start + W + 1}`);
      const m = (d.markets || []).find(m => Date.parse(m.close_time) / 1000 === e.start + W);
      if (m && (m.result === 'yes' || m.result === 'no')) { e.result = m.result; changed = true; }
      else if (t0 > e.start + W + 86400) { e.result = 'unknown'; changed = true; }
    } catch {}
  }
  if (changed) await put(env, 'trades', trades.slice(-MAX_TRADES));
  changed = false;

  // Bitcoin price source: Coinbase like the page, Kraken only if Coinbase can't be reached from Cloudflare.
  let src = 'coinbase', sigma;
  try { sigma = await hourSigma('coinbase'); } catch { src = 'kraken'; sigma = await hourSigma('kraken'); }
  const sample = async () => {
    const [k, price] = await Promise.all([kalshiMarket(start), btcPrice(src)]);
    if (!k || k.ptb == null || !(price > 0)) return null;
    const left = end - now();
    const fair = left > 0 ? Phi(Math.log(price / k.ptb) / (sigma * Math.sqrt(Math.max(left, 1) / 60))) : null;
    return fair == null ? null : {k, price, fair, left, fs: side => side === 'up' ? fair : 1 - fair};
  };
  const reasons = (s, side, kind, extra) => {
    const f = s.fs(side), q = sideQ(side, s.k), r = [];
    r.push(`Fair chance of ${NM(side)}: ${Math.round(f * 100)}%. Bitcoin ${usd(s.price)} is ${usd(Math.abs(s.price - s.k.ptb))} ${s.price >= s.k.ptb ? 'above' : 'below'} the price to beat ${usd(s.k.ptb)} with ${Math.floor(s.left / 60)}:${String(Math.floor(s.left % 60)).padStart(2, '0')} left.`);
    if (kind === 'buy') r.push('Approved on 2 of your relay\'s checks in a row, about a minute apart. Your relay keeps watching and sends a separate sell alert if the exit rules say to sell.');
    if (kind === 'buy') r.push(`Kalshi asks ${pct(q.ask)} for ${NM(side)}. Gap ${Math.round((f - q.ask) * 100)}¢, minus about ${(0.07 * q.ask * (1 - q.ask) * 100).toFixed(1)}¢ fee per contract = ${Math.round((f - q.ask - 0.07 * q.ask * (1 - q.ask)) * 100)}¢. Your setting is ${Math.round(gap * 100)}¢.`);
    else r.push(`Kalshi bid for ${NM(side)}: ${pct(q.bid)}. ${extra}`);
    r.push(`Checked by your relay (once a minute), with ${src === 'coinbase' ? 'Coinbase' : 'Kraken'} Bitcoin prices.`);
    r.push('The fair chance is an estimate from recent price swings. It can be wrong, and Kalshi settles on a different Bitcoin index than Coinbase.');
    return r;
  };

  let s = await sample(), note = '';
  // What this check saw, so the page can show the relay is alive and how close a signal came.
  const prev = await get(env, 'status', {}) || {};
  const day = new Date(t0 * 1000).toLocaleDateString('en-US', {timeZone: 'America/Los_Angeles'});
  const tally = prev.tally && prev.tally.d === day ? prev.tally : {d: day, checks: 0, once: 0, buys: 0, sells: 0, best: null};
  tally.checks++;
  let best = null, stage = '';
  if (s) for (const side of ['up', 'down']) {
    const q = sideQ(side, s.k), p = q.ask;
    if (!(p > 0)) continue;
    const edge = s.fs(side) - p - 0.07 * p * (1 - p);
    if (!best || edge > best.edge) best = {side, edge: +edge.toFixed(3), ask: p, fair: +s.fs(side).toFixed(3), left: Math.round(s.left)};
  }
  if (best && (!tally.best || best.edge > tally.best.edge)) tally.best = {...best, at: now()};
  if (!s) note = 'No Kalshi market or price to beat for this window yet.';
  const cur = s && trades.find(e => e.start === start && e.outP == null && !e.held && !e.missed && !e.skipped);
  if (cur && cur.inP == null) { cur.missed = true; changed = true; } // a buy left unfilled by an earlier run that stopped early
  else if (cur && cur.inP != null && cur.outP == null) {
    const c = 10 / cur.inP, q = sideQ(cur.side, s.k), f = s.fs(cur.side), b = q.bid;
    const net = b > 0 ? b - perFee(c, b) : 0, cost = cur.inP + perFee(c, cur.inP);
    if (b > 0 && net >= f && net > cost) {
      // A sell needs the executable bid after Kalshi's fee to beat both the fair chance and what was paid.
      const why = `Sell opportunity: selling at the ${pct(b)} bid nets ${(net * 100).toFixed(1)}¢ a contract after the fee. That's at least the ${Math.round(f * 100)}% fair chance of a $1 payout, and more than the ${(cost * 100).toFixed(1)}¢ paid with fees.`;
      cur.sellT = now(); cur.sellWhy = reasons(s, cur.side, 'sell', why); changed = true;
      tally.sells++;
      await pushAll(env, {title: `Sell alert: ${NM(cur.side)} (paper)`, body: why, tag: 'qhb'});
      // Paper sell fills 5 seconds later, and only if it still makes money after both fees.
      await sleep(5000);
      const s2 = await sample().catch(() => null);
      if (s2) {
        const fp = fillPrice(cur.side, 'sell', c, s2.k), net2 = fp.p - perFee(c, fp.p);
        if (net2 > cost) { cur.outP = fp.p; cur.outThin = fp.thin; cur.outT = now(); cur.midOut = midOf(sideQ(cur.side, s2.k)); }
        else {
          (cur.sellSkips = cur.sellSkips || []).push({t: now(), alertT: cur.sellT, alertWhy: cur.sellWhy, why: `Profit gone at fill: the bid was ${pct(fp.p)}${fp.thin ? ' (1¢ taken off for a thin book)' : ''}, which nets ${(net2 * 100).toFixed(1)}¢ after the fee, not more than the ${(cost * 100).toFixed(1)}¢ paid with fees. Still holding.`});
          cur.sellT = null; cur.sellWhy = null;
        }
      } else { cur.sellT = null; cur.sellWhy = null; }
    } else {
      // The buy's reason fading is logged once, but it isn't a sell.
      const ask = q.ask, gapNow = f - ask - 0.07 * ask * (1 - ask);
      if (!cur.invalidT && ask > 0 && gapNow < cur.gapSet) {
        cur.invalidT = now(); changed = true;
        cur.invalidWhy = `Buy reason no longer holds: fair chance ${Math.round(f * 100)}%, Kalshi asks ${pct(ask)}, a gap of ${Math.round(gapNow * 100)}¢ after the fee, below your ${Math.round(cur.gapSet * 100)}¢ setting. Not a sell: selling at the ${pct(b)} bid would net ${(net * 100).toFixed(1)}¢ against ${(cost * 100).toFixed(1)}¢ paid.`;
      }
    }
  } else if (s && !cur) {
    // A buy needs the gap after the fee to hold on 3 checks in a row, 2 seconds apart.
    const mine = trades.filter(e => e.start === start);
    const okSide = (x, side) => {
      const tries = mine.filter(e => e.side === side), traded = tries.some(e => e.inP != null);
      const q = sideQ(side, x.k), p = q.ask, edge = x.fs(side) - p - 0.07 * p * (1 - p);
      return !traded && tries.length < 3 && x.left > 90 && x.left < W - 60 && p > 0.03 && p < 0.97 && edge >= gap;
    };
    let sides = ['up', 'down'].filter(side => okSide(s, side));
    for (let i = 0; i < 2 && sides.length; i++) {
      await sleep(2000);
      const x = await sample().catch(() => null);
      if (!x) { sides = []; break; }
      s = x; sides = sides.filter(side => okSide(s, side));
    }
    // Rules v4: the signal must also have been approved on your relay's previous check, about a minute earlier, for the same side.
    const pend = await get(env, 'pend', null);
    const confirmed = sides.filter(side => pend && pend.start === start && pend.side === side && now() - pend.at <= 150);
    if (sides.length) tally.once++;
    stage = sides.length ? (confirmed.length ? 'confirmed' : 'first') : (s.left <= 90 || s.left >= W - 60 ? 'timing' : 'gap');
    if (sides.length && !confirmed.length) { await put(env, 'pend', {start, side: sides[0], at: now()}); sides = []; }
    else if (!sides.length && pend) await put(env, 'pend', null);
    else sides = confirmed;
    if (sides.length) {
      await put(env, 'pend', null); tally.buys++;
      const side = sides[0], q = sideQ(side, s.k), f = s.fs(side), t = now();
      const e = {id: Math.round(t * 1000), rules: RULES, src: 'shared', start, side, buyT: t, askAtAlert: q.ask, bidAtAlert: q.bid, midAlert: midOf(q), fairIn: +f.toFixed(3), gapSet: gap, buyWhy: reasons(s, side, 'buy'), inP: null, sellT: null, outP: null, held: false, missed: false, skipped: false, result: null};
      trades.push(e); changed = true;
      await pushAll(env, {title: `Buy alert: ${NM(side)} (paper)`, body: `Kalshi ${pct(q.ask)} vs fair ${Math.round(f * 100)}%. Approved on 2 checks in a row. A sell alert comes if the exit rules say to sell.`, tag: 'qhb'});
      // Paper buy fills 5 seconds after the alert, and only if the edge still clears your setting at that price.
      await sleep(5000);
      const s2 = await sample().catch(() => null);
      if (!s2) e.missed = true;
      else {
        const q2 = sideQ(side, s2.k), fp = fillPrice(side, 'buy', 10 / q2.ask, s2.k), f2 = s2.fs(side);
        const edge = f2 - fp.p - 0.07 * fp.p * (1 - fp.p);
        if (edge < gap) {
          e.skipped = true; e.skipT = now();
          e.skipWhy = `Edge gone at fill: ${NM(side)} would cost ${pct(fp.p)}${fp.thin ? ' (1¢ added for a thin book)' : ''} against a fair chance of ${Math.round(f2 * 100)}%, a gap of ${Math.round(edge * 100)}¢ after the fee, below your ${Math.round(gap * 100)}¢ setting. No paper trade.`;
        } else { e.inP = fp.p; e.inThin = fp.thin; e.inT = now(); e.midIn = midOf(q2); e.fairAtFill = +f2.toFixed(3); }
      }
    }
  }
  if (changed) await put(env, 'trades', trades.slice(-MAX_TRADES));
  if (!stage && cur) stage = 'holding';
  await put(env, 'status', {at: now(), src, note, ticker: s ? s.k.ticker : null, best, stage, gap, tally});
}

// ---------- web push (VAPID, aes128gcm), using only the Worker's built-in crypto ----------
const te = new TextEncoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const cat = (...a) => { const o = new Uint8Array(a.reduce((x, y) => x + y.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };

async function vapidKeys(env) {
  // Made once by the Worker itself and kept in your database; the private half never leaves Cloudflare.
  let v = await get(env, 'vapid', null);
  if (!v) {
    const kp = await crypto.subtle.generateKey({name: 'ECDSA', namedCurve: 'P-256'}, true, ['sign', 'verify']);
    v = {jwk: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: b64u(await crypto.subtle.exportKey('raw', kp.publicKey))};
    await put(env, 'vapid', v);
  }
  return v;
}
async function vapidAuth(endpoint, v) {
  const aud = new URL(endpoint).origin;
  const head = b64u(te.encode(JSON.stringify({typ: 'JWT', alg: 'ES256'})));
  const claims = b64u(te.encode(JSON.stringify({aud, exp: Math.floor(now()) + 12 * 3600, sub: SITE})));
  const key = await crypto.subtle.importKey('jwk', v.jwk, {name: 'ECDSA', namedCurve: 'P-256'}, false, ['sign']);
  const sig = await crypto.subtle.sign({name: 'ECDSA', hash: 'SHA-256'}, key, te.encode(head + '.' + claims));
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${v.pub}`;
}
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({name: 'HKDF', hash: 'SHA-256', salt, info}, k, len * 8));
}
async function encryptPush(sub, payload) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const as = await crypto.subtle.generateKey({name: 'ECDH', namedCurve: 'P-256'}, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, {name: 'ECDH', namedCurve: 'P-256'}, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({name: 'ECDH', public: uaKey}, as.privateKey, 256));
  const ikm = await hkdf(auth, ecdh, cat(te.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({name: 'AES-GCM', iv: nonce}, key, cat(te.encode(payload), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // record size 4096
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}
async function pushAll(env, msg) {
  const subs = await get(env, 'subs', []);
  if (!subs.length) return 0;
  const v = await vapidKeys(env), keep = [];
  let sent = 0;
  for (const sub of subs) {
    try {
      const body = await encryptPush(sub, JSON.stringify({...msg, url: SITE}));
      const r = await fetch(sub.endpoint, {method: 'POST', body, headers: {
        Authorization: await vapidAuth(sub.endpoint, v), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '300', Urgency: 'high'}});
      if (r.status === 404 || r.status === 410) continue; // the device turned alerts off
      if (r.ok) sent++;
      keep.push(sub);
    } catch { keep.push(sub); }
  }
  if (keep.length !== subs.length) await put(env, 'subs', keep);
  return sent;
}
