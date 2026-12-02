const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const TABLES = new Set(['providers', 'models', 'conversations', 'messages', 'tasks', 'assets', 'projects', 'planVersions', 'batchRuns', 'batchOutputs', 'documents']);
// Backups written before batch creation omit these tables; they restore as empty.
const OPTIONAL_SNAPSHOT_TABLES = new Set(['projects', 'planVersions', 'batchRuns', 'batchOutputs', 'documents']);
const LEGACY_TABLES = [...TABLES].filter(table => !OPTIONAL_SNAPSHOT_TABLES.has(table));
const VERSION = 3;
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const SECRET_FIELDS = new Set(['apiKey', 'api_key', 'authorization', 'password', 'secretKey']);

function assertNoSecrets(value) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (SECRET_FIELDS.has(key)) throw new Error('敏感字段不能写入普通数据库。');
    assertNoSecrets(child);
  }
}

function createStore({ directory }) {
  if (!directory || !path.isAbsolute(directory)) throw new Error('数据目录必须是绝对路径。');
  fs.mkdirSync(directory, { recursive: true });
  const assetsDirectory = path.join(directory, 'assets');
  fs.mkdirSync(assetsDirectory, { recursive: true });
  const db = new DatabaseSync(path.join(directory, 'workbench.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version > VERSION) {
    db.close();
    throw new Error('此数据目录由较新版本创建，请更新应用后重试。');
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    // CREATE IF NOT EXISTS upgrades user_version 0 and 1 databases in place without touching existing rows.
    for (const table of TABLES) db.exec(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK (json_valid(data)))`);
    db.exec(`CREATE TABLE IF NOT EXISTS settings (id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK (json_valid(data))); PRAGMA user_version=${VERSION}; COMMIT`);
  } catch (error) {
    db.exec('ROLLBACK');
    db.close();
    throw error;
  }

  const queries = new Map();
  for (const table of [...TABLES, 'settings']) {
    queries.set(table, {
      list: db.prepare(`SELECT data FROM ${table} ORDER BY rowid`),
      get: db.prepare(`SELECT data FROM ${table} WHERE id=?`),
      put: db.prepare(`INSERT INTO ${table}(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data`),
      delete: db.prepare(`DELETE FROM ${table} WHERE id=?`),
    });
  }
  function tableQueries(table) {
    if (!TABLES.has(table)) throw new Error('未知数据类型。');
    return queries.get(table);
  }
  function checkId(id) {
    if (typeof id !== 'string' || !ID.test(id)) throw new Error('无效的记录 ID。');
  }
  let inTransaction = false;
  return {
    directory,
    assetsDirectory,
    list(table) { return tableQueries(table).list.all().map(row => JSON.parse(row.data)); },
    get(table, id) {
      checkId(id);
      const row = tableQueries(table).get.get(id);
      return row ? JSON.parse(row.data) : null;
    },
    put(table, value) {
      checkId(value?.id);
      assertNoSecrets(value);
      const data = JSON.stringify(value);
      tableQueries(table).put.run(value.id, data);
      return JSON.parse(data);
    },
    delete(table, id) { checkId(id); return tableQueries(table).delete.run(id).changes > 0; },
    transaction(fn) {
      if (inTransaction) return fn();
      inTransaction = true;
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        if (result && typeof result.then === 'function') throw new Error('数据库事务必须同步执行。');
        db.exec('COMMIT');
        return result;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      finally { inTransaction = false; }
    },
    getSetting(id, fallback = null) {
      checkId(id);
      const row = queries.get('settings').get.get(id);
      return row ? JSON.parse(row.data) : fallback;
    },
    setSetting(id, value) {
      checkId(id);
      assertNoSecrets(value);
      queries.get('settings').put.run(id, JSON.stringify(value));
      return value;
    },
    exportData() {
      return {
        tables: Object.fromEntries([...TABLES].map(table => [table, queries.get(table).list.all().map(row => JSON.parse(row.data))])),
        settings: db.prepare('SELECT id,data FROM settings ORDER BY rowid').all().map(row => ({ id: row.id, value: JSON.parse(row.data) })),
      };
    },
    replaceData(snapshot) {
      // Every legacy table must be present; the batch tables may be absent from an older
      // backup. Unknown tables are rejected so a newer backup never silently loses data.
      if (!snapshot || typeof snapshot !== 'object' || !snapshot.tables || !Array.isArray(snapshot.settings)
          || Object.keys(snapshot.tables).some(table => !TABLES.has(table))
          || LEGACY_TABLES.some(table => !Object.hasOwn(snapshot.tables, table))) {
        throw new Error('备份数据库结构无效。');
      }
      const prepared = [];
      for (const table of [...TABLES, 'settings']) {
        const rows = table === 'settings' ? snapshot.settings
          : OPTIONAL_SNAPSHOT_TABLES.has(table) && !Object.hasOwn(snapshot.tables, table) ? [] : snapshot.tables[table];
        if (!Array.isArray(rows)) throw new Error('备份数据表无效。');
        const seen = new Set();
        for (const row of rows) {
          checkId(row?.id);
          if (seen.has(row.id)) throw new Error('备份含重复记录 ID。');
          seen.add(row.id);
          const value = table === 'settings' ? row.value : row;
          assertNoSecrets(value);
          const json = JSON.stringify(value);
          if (json === undefined) throw new Error('备份含无效数据。');
          prepared.push({ table, id: row.id, json });
        }
      }
      this.transaction(() => {
        for (const table of [...TABLES, 'settings']) db.exec(`DELETE FROM ${table}`);
        for (const row of prepared) queries.get(row.table).put.run(row.id, row.json);
      });
      return { records: prepared.length };
    },
    close() { db.close(); },
  };
}

module.exports = { createStore };
