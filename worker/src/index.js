// hoper-chat — Cloudflare Worker + Durable Object 聊天室后端
// 额度纪律：WebSocket Hibernation（空闲不计时长）+ setWebSocketAutoResponse（协议层 ping 不计费）
// 出站消息不计费；收到的消息按 20:1 折算请求额度。

const MAXLEN = 500;
const RATE_WINDOW = 10000;   // 10s
const RATE_MAX = 5;          // 每 10s 最多 5 条
const PAGE = 30;

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/ws" && request.headers.get("Upgrade") === "websocket") {
      const room = url.searchParams.get("room") || "lobby";
      const id = env.CHAT_ROOM.idFromName(room);
      const stub = env.CHAT_ROOM.get(id);
      return stub.fetch(request);
    }
    return json({ ok: false, error: "not_found" }, 404);
  },
};

export class ChatRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        nick TEXT NOT NULL,
        text TEXT NOT NULL,
        ts INTEGER NOT NULL
      )
    `);
    // 安全网：删除/清空前的备份表（防误删，永不自动清理）
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages_backup(
        id INTEGER PRIMARY KEY,
        nick TEXT NOT NULL,
        text TEXT NOT NULL,
        ts INTEGER NOT NULL,
        purged_at INTEGER NOT NULL
      )
    `);
    this.counter = null; // 惰性加载 nextUserSeq
  }

  async nextUserSeq() {
    if (this.counter === null) {
      this.counter = (await this.state.storage.get("nextUserSeq")) || 0;
    }
    this.counter += 1;
    await this.state.storage.put("nextUserSeq", this.counter);
    return this.counter;
  }

  async fetch(request) {
    const pair = new WebSocketPair();
    this.state.acceptWebSocket(pair[1]);

    // 连接保活：协议层 ping 自动应答，不唤醒 DO、不计费、不计请求
    this.state.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong")
    );

    pair[1].serializeAttachment({ nick: "", lastTs: 0, burst: 0 });
    this.broadcast({ type: "online", n: this.state.getWebSockets().length });

    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return this.say(ws, { type: "error", message: "消息格式错误" }); }
    const att = ws.deserializeAttachment() || { nick: "", lastTs: 0, burst: 0 };

    switch (m.type) {
      case "hello": {
        let nick = String(m.nick || "").trim().slice(0, 20);
        if (!nick) nick = `用户${await this.nextUserSeq()}`;
        att.nick = nick;
        ws.serializeAttachment(att);
        const last = this.lastId();
        this.broadcast({ type: "joined", nick, online: this.state.getWebSockets().length }, ws);
        this.say(ws, {
          type: "welcome",
          nick,
          online: this.state.getWebSockets().length,
          lastId: last,
        });
        return;
      }
      case "msg": {
        const text = String(m.text || "").slice(0, MAXLEN);
        if (!text.trim()) return;
        // 限流（内存级；DO 休眠后计数归零，作为软限制足够）
        const now = Date.now();
        if (now - att.lastTs < RATE_WINDOW) {
          att.burst = (att.burst || 0) + 1;
          if (att.burst > RATE_MAX) {
            ws.serializeAttachment(att);
            return this.say(ws, { type: "error", message: "说慢一点 ~" });
          }
        } else {
          att.burst = 0;
        }
        att.lastTs = now;
        ws.serializeAttachment(att);
        if (!att.nick) return this.say(ws, { type: "error", message: "请先 hello" });

        const ts = Date.now();
        this.sql.exec("INSERT INTO messages(nick,text,ts) VALUES(?,?,?)", att.nick, text, ts);
        const row = this.sql.exec("SELECT last_insert_rowid() AS id").toArray()[0];
        this.broadcast({ type: "msg", id: row.id, nick: att.nick, text, ts, rid: m.rid || "" });
        return;
      }
      case "history": {
        const before = m.before == null ? Number.MAX_SAFE_INTEGER : Number(m.before);
        const rows = this.sql
          .exec(
            "SELECT id,nick,text,ts FROM messages WHERE id < ? ORDER BY id DESC LIMIT ?",
            before, PAGE
          )
          .toArray()
          .reverse();
        const hasMore = rows.length === PAGE;
        this.say(ws, { type: "history", rid: m.rid || "", messages: rows, hasMore });
        return;
      }
      case "sync": {
        const since = Number(m.since) || 0;
        const rows = this.sql
          .exec("SELECT id,nick,text,ts FROM messages WHERE id > ? ORDER BY id ASC LIMIT 200", since)
          .toArray();
        this.say(ws, { type: "sync", rid: m.rid || "", messages: rows });
        return;
      }
      case "rename": {
        const nick = String(m.nick || "").trim().slice(0, 20);
        if (!nick) return this.say(ws, { type: "error", message: "昵称不能为空" });
        const old = att.nick;
        att.nick = nick;
        ws.serializeAttachment(att);
        this.broadcast({ type: "renamed", oldNick: old, nick });
        return;
      }
      case "ping": // 应用层 ping 不应出现（协议层由 autoResponse 处理），容忍即可
        return this.say(ws, { type: "pong" });
      case "admin": {
        // 管理：需 env.ADMIN_KEY（wrangler secret）。op: purge=清空全部消息；rm=删单条
        if (!this.env.ADMIN_KEY || String(m.key || "") !== this.env.ADMIN_KEY)
          return this.say(ws, { type: "error", message: "无权操作" });
        if (m.op === "purge") {
          // 先备份（备份行同时回发给操作者核对），再清空
          const doomed = this.sql.exec("SELECT id,nick,text,ts FROM messages ORDER BY id").toArray();
          const now = Date.now();
          for (const r of doomed)
            this.sql.exec("INSERT OR IGNORE INTO messages_backup(id,nick,text,ts,purged_at) VALUES(?,?,?,?,?)", r.id, r.nick, r.text, r.ts, now);
          this.sql.exec("DELETE FROM messages");
          this.say(ws, { type: "backup", rows: doomed, purgedAt: now });
          this.broadcast({ type: "purged" });
          return;
        }
        if (m.op === "rm" && m.id != null) {
          const id = Number(m.id);
          const doomed = this.sql.exec("SELECT id,nick,text,ts FROM messages WHERE id = ?", id).toArray();
          const now = Date.now();
          for (const r of doomed)
            this.sql.exec("INSERT OR IGNORE INTO messages_backup(id,nick,text,ts,purged_at) VALUES(?,?,?,?,?)", r.id, r.nick, r.text, r.ts, now);
          this.sql.exec("DELETE FROM messages WHERE id = ?", id);
          if (doomed.length) this.say(ws, { type: "backup", rows: doomed, purgedAt: now });
          this.broadcast({ type: "deleted", id });
          return;
        }
        if (m.op === "backup_list") {
          // 查看备份（最新 500 条，含被误删的）
          const rows = this.sql
            .exec("SELECT id,nick,text,ts,purged_at FROM messages_backup ORDER BY ts DESC LIMIT 500")
            .toArray();
          return this.say(ws, { type: "backup_list", rows });
        }
        if (m.op === "restore" && m.id != null) {
          // 从备份恢复单条（保留原 id，客户端按 id 去重不重复渲染）
          const r = this.sql
            .exec("SELECT id,nick,text,ts FROM messages_backup WHERE id = ?", Number(m.id))
            .toArray()[0];
          if (!r) return this.say(ws, { type: "error", message: "备份中无此消息" });
          this.sql.exec("INSERT OR IGNORE INTO messages(id,nick,text,ts) VALUES(?,?,?,?)", r.id, r.nick, r.text, r.ts);
          this.broadcast({ type: "msg", id: r.id, nick: r.nick, text: r.text, ts: r.ts, rid: m.rid || "" });
          return;
        }
        return this.say(ws, { type: "error", message: "未知管理操作" });
      }
      default:
        return;
    }
  }

  async webSocketClose(ws) {
    ws.serializeAttachment({ ...(ws.deserializeAttachment() || {}), closed: true });
    this.broadcast({ type: "online", n: this.state.getWebSockets().length });
  }

  lastId() {
    const row = this.sql.exec("SELECT COALESCE(MAX(id),0) AS id FROM messages").toArray()[0];
    return row ? row.id : 0;
  }

  say(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch { /* 客户端已断开 */ }
  }

  broadcast(obj, except = null) {
    const data = JSON.stringify(obj);
    for (const s of this.state.getWebSockets()) {
      if (s === except) continue;
      try { s.send(data); } catch { /* 忽略坏连接 */ }
    }
  }
}
