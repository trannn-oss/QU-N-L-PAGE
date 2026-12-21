'use strict';
/**
 * Live-check adapters.
 * 1) Dongvan (temporary, per owner decision): endpoint is undocumented.
 *    Set DONGVAN_ENDPOINT (+ DONGVAN_API_KEY) in server .env once confirmed.
 *    Until then the UI provides export-IDs / import-LIVE-DIE manual flow.
 * 2) Graph API (preferred, add token later): Facebook-permitted, no VIA
 *    login, no cookies, leaves no access trace on pages/accounts.
 */

async function checkDongvan(ids) {
  const endpoint = process.env.DONGVAN_ENDPOINT || '';
  if (!endpoint) {
    const err = new Error('DONGVAN_NOT_CONFIGURED');
    err.code = 'DONGVAN_NOT_CONFIGURED';
    throw err;
  }
  const headers = { 'content-type': 'application/json' };
  if (process.env.DONGVAN_API_KEY) headers.authorization = `Bearer ${process.env.DONGVAN_API_KEY}`;
  const res = await fetch(endpoint, {
    method: 'POST', headers,
    body: JSON.stringify({ ids }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`Dongvan HTTP ${res.status}`);
  const data = await res.json();
  // Accept common shapes: {live:[],die:[]} | {results:{id:'live'|'die'}} | [{id,status}]
  const live = new Set(), die = new Set();
  const push = (id, st) => {
    const s = String(st || '').toLowerCase();
    if (s.includes('live') || s === '1' || s === 'true') live.add(String(id));
    else if (s.includes('die') || s.includes('dead') || s === '0' || s === 'false') die.add(String(id));
  };
  if (Array.isArray(data)) data.forEach((r) => push(r.id ?? r.uid, r.status ?? r.live));
  else {
    (data.live || []).forEach((id) => live.add(String(id.id ?? id)));
    (data.die || data.dead || []).forEach((id) => die.add(String(id.id ?? id)));
    if (data.results) Object.entries(data.results).forEach(([id, st]) => push(id, st));
  }
  return { live: [...live], die: [...die], source: 'dongvan' };
}

async function checkGraph(ids) {
  const token = process.env.GRAPH_API_TOKEN || '';
  if (!token) {
    const err = new Error('GRAPH_NOT_CONFIGURED');
    err.code = 'GRAPH_NOT_CONFIGURED';
    throw err;
  }
  const live = [], die = [], followers = {};
  for (const id of ids) {
    const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(id)}` +
      `?fields=id,name,followers_count,fan_count,is_published&access_token=${encodeURIComponent(token)}`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      const data = await res.json();
      if (res.ok && data.id) {
        live.push(String(id));
        if (typeof data.followers_count === 'number') followers[id] = data.followers_count;
        else if (typeof data.fan_count === 'number') followers[id] = data.fan_count;
      } else die.push(String(id));
    } catch { /* network error: leave unknown, do not mark die */ }
  }
  return { live, die, followers, source: 'graph' };
}

module.exports = { checkDongvan, checkGraph };
