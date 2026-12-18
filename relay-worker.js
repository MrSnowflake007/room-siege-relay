// Room Siege relay: one Durable Object per lobby code. It only passes small JSON messages between players.
import { DurableObject } from "cloudflare:workers";

const MAX_PLAYERS = 8, MAX_MSG = 4096;
const okCode = c => /^[a-z0-9]{2,12}$/.test(c);
const clean = v => typeof v === "number" ? (isFinite(v) ? v : null) : typeof v === "boolean" ? v : typeof v === "string" ? v.slice(0, 40) : null;

export class Lobby extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    this.rl = new Map();
  }
  async fetch(request) {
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
