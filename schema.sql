-- Accounts and synced items. Everything a person stores is encrypted on their device
-- first, so "body" and the KV files can't be read here.
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, hash TEXT NOT NULL,
  wrapped TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 0, made INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user INTEGER NOT NULL, made INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS items (
  user INTEGER NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, size INTEGER NOT NULL,
  gone INTEGER NOT NULL DEFAULT 0, body TEXT, file TEXT, PRIMARY KEY (user, id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS items_rev ON items (user, rev);
CREATE TABLE IF NOT EXISTS tries (who TEXT PRIMARY KEY, n INTEGER NOT NULL, until INTEGER NOT NULL);
