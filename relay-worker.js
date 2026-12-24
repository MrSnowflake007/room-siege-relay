// Room Siege relay: one Durable Object per lobby code. It only passes small JSON messages between players.
import { DurableObject } from "cloudflare:workers";

const MAX_PLAYERS = 8, MAX_MSG = 4096;
const okCode = c => /^[a-z0-9]{2,12}$/.test(c);
const clean = v => typeof v === "number" ? (isFinite(v) ? v : null) : typeof v === "boolean" ? v : typeof v === "string" ? v.slice(0, 40) : null;

const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "content-type" };
const hash = async s => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, "0")).join("");
// The inbox. Player text is only ever added as plain text, never as HTML.
const PAGE = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Room Siege feedback</title><style>
:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;background:#121614;color:#e9ede4;font:16px/1.45 system-ui,sans-serif}main{max-width:680px;margin:auto;padding:20px 16px 60px}h1{font-size:26px;margin:0 0 4px}p{margin:6px 0}#s{color:#a5b0a6}input,button{font:inherit;border-radius:8px;border:1px solid #46524a;background:#1d2420;color:inherit;padding:11px 14px;min-height:44px}button{cursor:pointer;font-weight:600}#go{background:#ffcb3d;color:#15130a;border:0}#in{display:flex;gap:8px;margin:14px 0}#in input{flex:1;min-width:0}#e{color:#ff9d8a;min-height:1.4em}.c{background:#1b211e;border-radius:10px;padding:13px 14px;margin:10px 0}.t{display:flex;justify-content:space-between;gap:10px;align-items:baseline}.t b{color:#ffcb3d;letter-spacing:1px}.t span,.m{color:#a5b0a6;font-size:14px}.x{white-space:pre-wrap;overflow-wrap:anywhere;margin:7px 0}.g i{font-style:normal;background:#2d3831;border-radius:6px;padding:2px 8px;margin-right:5px;font-size:14px}.d{background:none;border:0;color:#a5b0a6;padding:8px 0;font-size:14px;min-height:36px}
</style></head><body><main><h1>Room Siege feedback</h1><p id="s"></p><div id="in"><input id="p" type="password" placeholder="PIN" autocomplete="current-password" aria-label="PIN"><button id="go">Open</button></div><p id="e" role="status"></p><div id="l"></div></main><script>
const $=i=>document.getElementById(i),api=(u,b)=>fetch(u,{method:"POST",body:JSON.stringify(b)}).then(r=>r.json()),mk=(t,c,x)=>{const e=document.createElement(t);if(c)e.className=c;if(x!==undefined)e.textContent=x;return e};let pin="";
api("/feedback/state",{}).then(d=>{$("s").textContent=d.set?"Enter your PIN to read what players sent.":"First visit: choose a PIN now. After this, only that PIN opens this page.";$("go").textContent=d.set?"Open":"Set PIN"}).catch(()=>{});
function show(d){if(d.e){$("e").textContent=d.e;return}$("e").textContent="";$("in").style.display="none";const l=d.list,r=l.filter(x=>x.stars),avg=r.length?(r.reduce((a,x)=>a+x.stars,0)/r.length).toFixed(1):"-";$("s").textContent=l.length?l.length+" notes · average "+avg+" stars":"Nothing yet. Notes show up here as players send them.";const o=$("l");o.textContent="";
l.forEach(x=>{const c=mk("div","c"),t=mk("div","t");t.append(mk("b","",x.stars?"★".repeat(x.stars)+"☆".repeat(5-x.stars):"No stars"),mk("span","",(x.name||"Player")+" · "+new Date(x.t).toLocaleString()));c.append(t);if(x.text)c.append(mk("p","x",x.text));if(x.tags.length){const g=mk("p","g");x.tags.forEach(q=>g.append(mk("i","",q)));c.append(g)}
c.append(mk("p","m",[x.night?"Night "+x.night+", task "+x.step:x.map,x.wave?"wave "+x.wave:"",x.fps?x.fps+" fps":"",x.gfx,x.coop?"co-op, "+x.coop+" players":"solo",x.phone,"v"+x.v].filter(Boolean).join(" · ")));const b=mk("button","d","Delete");b.onclick=()=>{if(b.textContent==="Delete"){b.textContent="Tap again to delete";return}api("/feedback/delete",{pin,id:x.id}).then(show)};c.append(b);o.append(c)})}
$("go").onclick=()=>{pin=$("p").value;api("/feedback/list",{pin}).then(show).catch(()=>{$("e").textContent="Could not connect."})};$("p").onkeydown=e=>{if(e.key==="Enter")$("go").click()};
</script></body></html>`;

export class Lobby extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.rl = new Map();
  }
  async fetch(request) {
    if (new URL(request.url).pathname.startsWith("/feedback")) return this.feedback(request);
    if (new URL(request.url).pathname.startsWith("/scores")) return this.scores(request);
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
    const pair = new WebSocketPair(), [client, server] = Object.values(pair);
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
    const others = this.ctx.getWebSockets();
    this.ctx.acceptWebSocket(server);
    if (others.length >= MAX_PLAYERS) {
      server.send(JSON.stringify({ t: "full" }));
      server.close(1008, "full");
      return new Response(null, { status: 101, webSocket: client });
    }
    server.serializeAttachment({ id, p: {} });
    const peers = others.map(w => w.deserializeAttachment()).filter(Boolean).map(a => ({ id: a.id, p: a.p }));
    server.send(JSON.stringify({ t: "hello", id, peers }));
    this.bc(server, { t: "j", id, p: {} });
    return new Response(null, { status: 101, webSocket: client });
  }
  bc(except, obj) {
    const s = JSON.stringify(obj);
    for (const w of this.ctx.getWebSockets()) if (w !== except) { try { w.send(s); } catch (e) {} }
  }
  async webSocketMessage(ws, msg) {
    if (typeof msg !== "string" || msg.length > MAX_MSG) return;
    const a = ws.deserializeAttachment();
    if (!a) return;
    const now = Date.now(), r = this.rl.get(ws) || { n: 0, t: now };
    if (now - r.t > 1000) { r.n = 0; r.t = now; }
    this.rl.set(ws, r);
    if (++r.n > 60) return;
    let m; try { m = JSON.parse(msg); } catch (e) { return; }
    if (!m || typeof m !== "object") return;
    if (m.t === "p" && m.p && typeof m.p === "object") {
      const patch = {}; let n = 0;
      for (const k of Object.keys(m.p)) { if (n++ >= 16) break; if (/^[a-z]{1,3}$/.test(k)) patch[k] = clean(m.p[k]); }
      Object.assign(a.p, patch);
      try { ws.serializeAttachment(a); } catch (e) { return; }
      this.bc(ws, { t: "p", id: a.id, p: patch });
    } else if (m.t === "e" && typeof m.k === "string" && /^[a-z][a-z0-9_.-]{0,31}$/.test(m.k)) {
      this.bc(ws, { t: "e", id: a.id, k: m.k, d: m.d === undefined ? null : m.d });
    }
  }
  // ---------- daily challenge: one best score per phone per day, kept for two weeks ----------
  async scores(request) {
    const sql = this.ctx.storage.sql, path = new URL(request.url).pathname, now = Date.now();
    const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS } });
    sql.exec("CREATE TABLE IF NOT EXISTS sc (day TEXT, id TEXT, name TEXT, score INTEGER, wave INTEGER, kills INTEGER, t INTEGER, PRIMARY KEY (day, id))");
    let body = {};
    try { const s = await request.text(); if (s.length > 600) return J({ e: "too long" }, 413); body = JSON.parse(s); } catch (e) { return J({ e: "bad" }, 400); }
    if (!body || typeof body !== "object") return J({ e: "bad" }, 400);
    const key = d => new Date(d).toISOString().slice(0, 10).replace(/-/g, ""), day = String(body.day), id = String(body.id || "");
    // yesterday still counts, so a run that goes past midnight isn't lost
    if (![key(now), key(now - 86400000)].includes(day) || !/^[a-z0-9]{6,32}$/.test(id)) return J({ e: "bad" }, 400);
    if (path === "/scores") {
      const ip = request.headers.get("CF-Connecting-IP") || "?", l = (this.rl.get(ip) || []).filter(x => now - x < 600000);
      if (l.length >= 20) return J({ e: "slow down" }, 429);
      l.push(now); this.rl.set(ip, l); if (this.rl.size > 500) this.rl.clear();
      const n = (v, m) => Math.max(0, Math.min(m, Math.floor(+v || 0)));
      const score = n(body.score, 9999999), wave = n(body.wave, 200), kills = n(body.kills, 20000), name = String(body.name || "Player").slice(0, 12);
      if (!score) return J({ e: "empty" }, 400);
      sql.exec("INSERT INTO sc VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(day, id) DO UPDATE SET name = excluded.name, score = excluded.score, wave = excluded.wave, kills = excluded.kills, t = excluded.t WHERE excluded.score > sc.score", day, id, name, score, wave, kills, now);
      sql.exec("DELETE FROM sc WHERE day < ?", key(now - 14 * 86400000));
    }
    const top = [...sql.exec("SELECT id, name, score, wave FROM sc WHERE day = ? ORDER BY score DESC, t ASC LIMIT 20", day)].map(x => ({ name: x.name, score: x.score, wave: x.wave, me: x.id === id }));
    const mine = [...sql.exec("SELECT score, t FROM sc WHERE day = ? AND id = ?", day, id)][0];
    const rank = mine ? [...sql.exec("SELECT COUNT(*) AS c FROM sc WHERE day = ? AND (score > ? OR (score = ? AND t < ?))", day, mine.score, mine.score, mine.t)][0].c + 1 : 0;
    return J({ top, rank, best: mine ? mine.score : 0 });
  }
  // ---------- feedback: players send notes, only the owner's PIN can read them ----------
  async feedback(request) {
    const sql = this.ctx.storage.sql, path = new URL(request.url).pathname, now = Date.now();
    const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS } });
    sql.exec("CREATE TABLE IF NOT EXISTS fb (id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER, d TEXT)");
    let body = {};
    try { const s = await request.text(); if (s.length > 2500) return J({ e: "too long" }, 413); body = JSON.parse(s); } catch (e) { return J({ e: "bad" }, 400); }
    if (!body || typeof body !== "object") return J({ e: "bad" }, 400);
    if (path === "/feedback") {
      // at most 6 notes per player every 10 minutes. The address is only held in memory for that check.
      const ip = request.headers.get("CF-Connecting-IP") || "?", l = (this.rl.get(ip) || []).filter(x => now - x < 600000);
      if (l.length >= 6) return J({ e: "slow down" }, 429);
      l.push(now); this.rl.set(ip, l); if (this.rl.size > 500) this.rl.clear();
      const n = (v, m) => Math.max(0, Math.min(m, Math.floor(+v || 0))), s = (v, m) => String(v === undefined || v === null ? "" : v).slice(0, m);
      const d = { name: s(body.name, 12), text: s(body.text, 600), stars: n(body.stars, 5), tags: (Array.isArray(body.tags) ? body.tags : []).slice(0, 7).map(x => s(x, 12)), v: n(body.v, 9999), map: s(body.map, 40), night: n(body.night, 9), step: n(body.step, 20), wave: n(body.wave, 999), fps: n(body.fps, 240), gfx: s(body.gfx, 6), coop: n(body.coop, 8), phone: s(body.phone, 30) };
      if (!d.text && !d.stars && !d.tags.length) return J({ e: "empty" }, 400);
      sql.exec("INSERT INTO fb (t, d) VALUES (?, ?)", now, JSON.stringify(d));
      sql.exec("DELETE FROM fb WHERE id <= (SELECT MAX(id) FROM fb) - 500");
      return J({ ok: 1 });
    }
    const st = this.ctx.storage, saved = await st.get("pin");
    if (path === "/feedback/state") return J({ set: !!saved });
    const lock = (await st.get("lock")) || { n: 0, t: 0 };
    if (lock.n >= 8 && now - lock.t < 900000) return J({ e: "Too many wrong PINs. Try again in 15 minutes." }, 429);
    const pin = String(body.pin || "");
    if (!saved) {
      if (pin.length < 4) return J({ e: "Pick a PIN with at least 4 characters." }, 400);
      const salt = crypto.randomUUID(); await st.put("pin", { salt, h: await hash(salt + pin) });
    } else if (await hash(saved.salt + pin) !== saved.h) {
      await st.put("lock", { n: (now - lock.t < 900000 ? lock.n : 0) + 1, t: now }); return J({ e: "Wrong PIN." }, 403);
    } else if (lock.n) await st.delete("lock");
    if (path === "/feedback/delete") sql.exec("DELETE FROM fb WHERE id = ?", Math.floor(+body.id || 0));
    return J({ list: [...sql.exec("SELECT id, t, d FROM fb ORDER BY id DESC LIMIT 500")].map(x => ({ id: x.id, t: x.t, ...JSON.parse(x.d) })) });
  }
  async webSocketClose(ws) { this.gone(ws); try { ws.close(1000, "bye"); } catch (e) {} }
  async webSocketError(ws) { this.gone(ws); }
  gone(ws) {
    this.rl.delete(ws);
    const a = ws.deserializeAttachment();
    if (a) this.bc(ws, { t: "l", id: a.id });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/") return Response.redirect(url.origin + "/online.html", 302);
    if (url.pathname.startsWith("/scores")) {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      if (request.method !== "POST" || !["/scores", "/scores/list"].includes(url.pathname)) return new Response("Not found", { status: 404 });
      return env.LOBBY.get(env.LOBBY.idFromName("~scores")).fetch(request);
    }
    if (url.pathname.startsWith("/feedback")) {
      if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
      if (request.method === "GET" && url.pathname === "/feedback") return new Response(PAGE, { headers: { "content-type": "text/html;charset=utf-8", "x-robots-tag": "noindex", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" } });
      if (request.method !== "POST" || !["/feedback", "/feedback/state", "/feedback/list", "/feedback/delete"].includes(url.pathname)) return new Response("Not found", { status: 404 });
      return env.LOBBY.get(env.LOBBY.idFromName("~feedback")).fetch(request);
    }
    if (url.pathname !== "/ws") return new Response("Room Siege relay is running.", { headers: { "content-type": "text/plain" } });
    if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
    const code = (url.searchParams.get("code") || "").toLowerCase();
    if (!okCode(code)) return new Response("Bad lobby code", { status: 400 });
    const allow = (env.ALLOWED || "").split(",").map(s => s.trim()).filter(Boolean);
    if (allow.length) {
      let host = ""; try { host = new URL(request.headers.get("Origin") || "").host; } catch (e) {}
      if (!allow.includes(host)) return new Response("Origin not allowed", { status: 403 });
    }
    return env.LOBBY.get(env.LOBBY.idFromName(code)).fetch(request);
  },
};
