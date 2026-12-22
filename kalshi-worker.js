// Cloudflare Worker: read-only relay for Kalshi's public 15-minute Bitcoin market data.
// It only forwards GET requests for the paths Quarter Hour BTC uses, and only for KXBTC15M.
const KALSHI = 'https://api.elections.kalshi.com/trade-api/v2';
const ALLOWED_ORIGIN = 'https://crangrulla.github.io';

export default {
  async fetch(request) {
    const cors = {
      'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Vary': 'Origin',
    };
    if (request.method === 'OPTIONS') return new Response(null, {headers: cors});
    if (request.method !== 'GET') return new Response('Only GET', {status: 405, headers: cors});

    const url = new URL(request.url);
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
};
