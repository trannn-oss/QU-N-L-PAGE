-- Page Management System — D1 schema.
-- Worker tu tao schema khi request dau tien; file nay de tham khao / chay tay:
--   wrangler d1 execute quan-ly-page-db --remote --file=schema.sql

CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin','employee')),
  pass_hash TEXT NOT NULL, salt TEXT NOT NULL,
  must_change INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
  csrf TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bms(
  id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, bm_id TEXT DEFAULT '',
  declared_pages INTEGER, status TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS pages(
  id INTEGER PRIMARY KEY, page_id TEXT DEFAULT '', link_id TEXT DEFAULT '',
  name TEXT NOT NULL, link TEXT DEFAULT '', bm TEXT DEFAULT '', via TEXT DEFAULT '',
  holder TEXT DEFAULT '', assigned_to TEXT DEFAULT '', status TEXT DEFAULT '',
  employee TEXT DEFAULT '', followers INTEGER, activity TEXT DEFAULT '',
  effectiveness TEXT DEFAULT '', country TEXT DEFAULT '', post_form TEXT DEFAULT '',
  post_method TEXT DEFAULT '', post_time TEXT DEFAULT '', state TEXT DEFAULT '',
  note TEXT DEFAULT '', received_date TEXT DEFAULT '', cap_fb TEXT DEFAULT '',
  live_status TEXT NOT NULL DEFAULT 'unknown' CHECK(live_status IN ('unknown','live','die')),
  last_checked_at TEXT, check_source TEXT DEFAULT '',
  last_daily_update_at TEXT, last_daily_update_by TEXT DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')), updated_by TEXT DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_pages_employee ON pages(employee);
CREATE INDEX IF NOT EXISTS idx_pages_bm ON pages(bm);
CREATE INDEX IF NOT EXISTS idx_pages_via ON pages(via);
CREATE INDEX IF NOT EXISTS idx_pages_live ON pages(live_status);
CREATE INDEX IF NOT EXISTS idx_pages_pageid ON pages(page_id);
CREATE INDEX IF NOT EXISTS idx_pages_daily ON pages(last_daily_update_at);
CREATE TABLE IF NOT EXISTS check_history(
  id INTEGER PRIMARY KEY, page_pk INTEGER NOT NULL, checked_id TEXT NOT NULL,
  result TEXT NOT NULL, source TEXT NOT NULL, checked_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS audit_log(
  id INTEGER PRIMARY KEY, username TEXT NOT NULL, action TEXT NOT NULL,
  detail TEXT DEFAULT '', created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS daily_updates(
  id INTEGER PRIMARY KEY, page_pk INTEGER NOT NULL REFERENCES pages(id),
  username TEXT NOT NULL, employee TEXT DEFAULT '',
  update_date TEXT NOT NULL DEFAULT (date('now','+7 hours')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_daily_date ON daily_updates(update_date, employee);
CREATE INDEX IF NOT EXISTS idx_daily_page ON daily_updates(page_pk, update_date);
CREATE TABLE IF NOT EXISTS login_attempts(
  key TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, until INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');
CREATE INDEX IF NOT EXISTS idx_pages_name ON pages(name);
CREATE INDEX IF NOT EXISTS idx_pages_linkid ON pages(link_id);
CREATE INDEX IF NOT EXISTS idx_pages_followers ON pages(followers DESC);
CREATE INDEX IF NOT EXISTS idx_check_time ON check_history(checked_at, result);
CREATE INDEX IF NOT EXISTS idx_check_page ON check_history(page_pk, checked_at);
