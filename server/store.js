"use strict";
/*
 * 数据存储抽象层 —— 同一套异步接口，两种后端：
 *   1) SQLite（本机，零依赖，node:sqlite）—— 默认
 *   2) Postgres（云端持久，走 DATABASE_URL）—— 部署到 Render + Neon 时自动启用
 *
 * 选择规则：环境变量 DATABASE_URL 存在且非空 → Postgres；否则 → SQLite。
 * 上层只认 store.xxx(...) 的异步返回，不感知底层差异。
 *
 * 列类型注意：PG 的 BIGINT/BIGSERIAL 会以字符串返回，所有数值列在使用处都用
 * Number() 包裹后再比较/自增，SQLite 与 PG 因此行为一致。
 */

const path = require("node:path");

const SCHEMA_SQLITE = `
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, hash TEXT NOT NULL,
    created_at INTEGER NOT NULL, last_login INTEGER);
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, uid INTEGER NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS progress (
    uid INTEGER PRIMARY KEY, rev INTEGER NOT NULL,
    updated_at INTEGER NOT NULL, payload TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

const SCHEMA_PG = `
  CREATE TABLE IF NOT EXISTS users (
    id BIGSERIAL PRIMARY KEY, name TEXT UNIQUE NOT NULL,
    salt TEXT NOT NULL, hash TEXT NOT NULL,
    created_at BIGINT NOT NULL, last_login BIGINT);
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, uid BIGINT NOT NULL,
    created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS progress (
    uid BIGINT PRIMARY KEY, rev BIGINT NOT NULL,
    updated_at BIGINT NOT NULL, payload TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

/* ---------------------------- SQLite 后端 ---------------------------- */

function sqliteBackend(db, Q) {
  return {
    kind: "sqlite",
    userByName: async (n) => Q.userByName.get(n) || null,
    userById: async (id) => Q.userById.get(id) || null,
    insertUser: async (name, salt, hash, now) => {
      const r = Q.insertUser.run(name, salt, hash, now, now);
      return Number(r.lastInsertRowid);
    },
    touchLogin: async (now, id) => { Q.touchLogin.run(now, id); },
    countUsers: async () => Number(Q.countUsers.get().n),
    putSession: async (token, uid, now, exp) => { Q.putSession.run(token, uid, now, exp); },
    getSession: async (token) => Q.getSession.get(token) || null,
    delSession: async (token) => { Q.delSession.run(token); },
    gcSessions: async (now) => { Q.gcSessions.run(now); },
    getState: async (uid) => Q.getState.get(uid) || null,
    putState: async (uid, rev, now, payload) => { Q.putState.run(uid, rev, now, payload); },
    bumpState: async (now, payload, uid, rev) => { Q.bumpState.run(now, payload, uid, rev); },
    allStates: async () => Q.allStates.all(),
    getMeta: async (k) => Q.getMeta.get(k) || null,
    setMeta: async (k, v) => { Q.setMeta.run(k, v); },
    close: async () => { try { db.close(); } catch (e) { /* 忽略 */ } },
  };
}

/* --------------------------- Postgres 后端 --------------------------- */

function pgBackend(pool) {
  const q = async (sql, params) => (await pool.query(sql, params)).rows;
  const one = async (sql, params) => { const r = await q(sql, params); return r[0] || null; };
  return {
    kind: "postgres",
    userByName: (n) => one("SELECT * FROM users WHERE name = $1", [n]),
    userById: (id) => one("SELECT * FROM users WHERE id = $1", [id]),
    insertUser: async (name, salt, hash, now) => {
      const r = await one(
        "INSERT INTO users (name, salt, hash, created_at, last_login) VALUES ($1,$2,$3,$4,$5) RETURNING id",
        [name, salt, hash, now, now]);
      return Number(r.id);
    },
    touchLogin: async (now, id) => { await q("UPDATE users SET last_login = $1 WHERE id = $2", [now, id]); },
    countUsers: async () => Number((await one("SELECT COUNT(*)::int AS n FROM users")).n),
    putSession: async (token, uid, now, exp) => { await q("INSERT INTO sessions (token,uid,created_at,expires_at) VALUES ($1,$2,$3,$4)", [token, uid, now, exp]); },
    getSession: (token) => one("SELECT * FROM sessions WHERE token = $1", [token]),
    delSession: async (token) => { await q("DELETE FROM sessions WHERE token = $1", [token]); },
    gcSessions: async (now) => { await q("DELETE FROM sessions WHERE expires_at < $1", [now]); },
    getState: (uid) => one("SELECT rev, updated_at, payload FROM progress WHERE uid = $1", [uid]),
    putState: async (uid, rev, now, payload) => {
      await q("INSERT INTO progress (uid,rev,updated_at,payload) VALUES ($1,$2,$3,$4) ON CONFLICT(uid) DO UPDATE SET rev=EXCLUDED.rev, updated_at=EXCLUDED.updated_at, payload=EXCLUDED.payload", [uid, rev, now, payload]);
    },
    bumpState: async (now, payload, uid, rev) => { await q("UPDATE progress SET rev = rev + 1, updated_at = $1, payload = $2 WHERE uid = $3 AND rev = $4", [now, payload, uid, rev]); },
    allStates: () => q("SELECT u.name AS name, p.rev AS rev, p.updated_at AS updated_at, p.payload AS payload FROM users u JOIN progress p ON p.uid = u.id ORDER BY u.id"),
    getMeta: (k) => one("SELECT v FROM meta WHERE k = $1", [k]),
    setMeta: async (k, v) => { await q("INSERT INTO meta (k,v) VALUES ($1,$2) ON CONFLICT(k) DO UPDATE SET v = EXCLUDED.v", [k, v]); },
    close: async () => { try { await pool.end(); } catch (e) { /* 忽略 */ } },
  };
}

/* ------------------------------ 工厂 ------------------------------ */

async function createStore(opts) {
  const url = process.env.DATABASE_URL;
  if (url && url.trim()) {
    /* 云端：Postgres（Neon / Supabase / 自建均可，只要给连接串） */
    const { Pool } = require("pg");
    /* TLS 策略：sslmode=disable/no→明文；no-verify→加密但不校验证书；其余(含require/默认)→加密且严格校验 */
    let sslOpt;
    if (/sslmode=(?:disable|no)\b/.test(url)) sslOpt = false;
    else if (/sslmode=no-verify\b/.test(url)) sslOpt = { rejectUnauthorized: false };
    else sslOpt = { require: true, rejectUnauthorized: true };
    /* Neon 给的串通常是 sslmode=require。当前 pg 把它当作 verify-full 的别名，
       但 pg v9 起会改成 libpq 原始语义（不校验证书）。这里显式规范化，锁定严格校验行为。 */
    const safeUrl = /sslmode=require\b/.test(url) ? url.replace(/sslmode=require\b/, "sslmode=verify-full") : url;
    const pool = new Pool({
      connectionString: safeUrl.trim(),
      max: Number(process.env.PG_POOL_MAX || 5),
      ssl: sslOpt,
      /* 跑在免卡函数平台上时，函数本身有执行时长上限。这里留足余量：
         连不上就快速失败并返回明确错误，而不是把整个请求拖到被平台掐断。 */
      connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS || 8000),
    });
    await pool.query(SCHEMA_PG);          /* 建表（幂等） */
    return pgBackend(pool);
  }

  /* 本机：SQLite（内置，零第三方依赖） */
  const { DatabaseSync } = require("node:sqlite");
  const fs = require("node:fs");
  const dbFile = path.join(opts.dataDir, "zilv.db");
  fs.mkdirSync(opts.dataDir, { recursive: true });
  const db = new DatabaseSync(dbFile);
  db.exec(SCHEMA_SQLITE);                 /* 先建表，再 prepare，避免引用不存在的表 */
  const Q = {
    userByName: db.prepare("SELECT * FROM users WHERE name = ?"),
    userById: db.prepare("SELECT * FROM users WHERE id = ?"),
    insertUser: db.prepare("INSERT INTO users (name, salt, hash, created_at, last_login) VALUES (?, ?, ?, ?, ?)"),
    touchLogin: db.prepare("UPDATE users SET last_login = ? WHERE id = ?"),
    countUsers: db.prepare("SELECT COUNT(*) AS n FROM users"),
    putSession: db.prepare("INSERT INTO sessions (token, uid, created_at, expires_at) VALUES (?, ?, ?, ?)"),
    getSession: db.prepare("SELECT * FROM sessions WHERE token = ?"),
    delSession: db.prepare("DELETE FROM sessions WHERE token = ?"),
    gcSessions: db.prepare("DELETE FROM sessions WHERE expires_at < ?"),
    getState: db.prepare("SELECT rev, updated_at, payload FROM progress WHERE uid = ?"),
    putState: db.prepare("INSERT INTO progress (uid, rev, updated_at, payload) VALUES (?, ?, ?, ?) ON CONFLICT(uid) DO UPDATE SET rev = excluded.rev, updated_at = excluded.updated_at, payload = excluded.payload"),
    bumpState: db.prepare("UPDATE progress SET rev = rev + 1, updated_at = ? , payload = ? WHERE uid = ? AND rev = ?"),
    allStates: db.prepare("SELECT u.name AS name, p.rev AS rev, p.updated_at AS updated_at, p.payload AS payload FROM users u JOIN progress p ON p.uid = u.id ORDER BY u.id"),
    getMeta: db.prepare("SELECT v FROM meta WHERE k = ?"),
    setMeta: db.prepare("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v"),
  };
  return sqliteBackend(db, Q);
}

module.exports = { createStore };
