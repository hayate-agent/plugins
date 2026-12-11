// SQLite ledger connector for Hayate Core (storage.engine). Core owns the authority
// protocol (pointer, intent, migration); this module only stores one document:
// WAL + synchronous=FULL + fullfsync, one transaction per write touching only
// changed rows (Core supplies encoded rows with their SHA-256), SHA-256 per row and a per-collection manifest (row count + digest
// of the row hash list) committed with the header, so a missing or altered row,
// tail or collection refuses to load instead of yielding a shorter ledger.
import { createHash } from 'node:crypto';
import { chmod, lstat, unlink, open } from 'node:fs/promises';
import path from 'node:path';

const hashOf = raw => createHash('sha256').update(raw).digest('hex');
const encode = value => `${JSON.stringify(value)}\n`;
const digest = hashes => hashOf(hashes.join('\n'));
export const databaseFile = file => `${file}.sqlite`;

async function syncDir(dir) { const fh = await open(dir, 'r'); try { await fh.sync(); } finally { await fh.close(); } }
async function privateRegular(file) {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || (typeof process.getuid === 'function' && info.uid !== process.getuid())) throw Error('Unsafe ledger database');
    return true;
  } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

class SqliteLedgerBackend {
  constructor(file, arrays) {
    this.file = databaseFile(file);
    /** Storage identity for Core: copies of this module address the same database. */
    this.location = path.resolve(this.file);
    this.arrays = { ...arrays };
    for (const [name, chunk] of Object.entries(this.arrays)) if (!Number.isSafeInteger(chunk) || chunk < 1) throw Error(`Invalid chunk size for ${name}`);
    this.db = undefined;
    /** Committed state this writer knows (undefined: unknown, rewrite all). */
    this.header = undefined;
    this.hashes = new Map();
  }

  async connect(create) {
    if (this.db) return this.db;
    const exists = await privateRegular(this.file);
    if (!exists && !create) return undefined;
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(this.file);
    try {
      await chmod(this.file, 0o600);
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; PRAGMA checkpoint_fullfsync=ON; PRAGMA busy_timeout=5000;');
      db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS rows (collection TEXT NOT NULL, pos INTEGER NOT NULL, hash TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (collection, pos)) WITHOUT ROWID;`);
      if (!exists) await syncDir(path.dirname(this.file));
    } catch (error) { db.close(); throw error; }
    this.db = db;
    return db;
  }

  async read() {
    const db = await this.connect(false);
    if (!db) return undefined;
    const meta = new Map(db.prepare('SELECT key, value FROM meta').all().map(row => [row.key, row.value]));
    const header = meta.get('document');
    if (header === undefined) {
      if (meta.has('marker')) throw Error('Missing committed ledger document');
      this.header = undefined; this.hashes = new Map();
      return undefined;
    }
    const parsed = JSON.parse(header);
    if (!parsed?.document || typeof parsed.document !== 'object' || Array.isArray(parsed.document) || !Array.isArray(parsed.collections) ||
        !parsed.manifest || typeof parsed.manifest !== 'object' || parsed.collections.some(name => !Object.hasOwn(parsed.manifest, name))) throw Error('Invalid ledger database header');
    const document = { ...parsed.document };
    const hashes = new Map();
    for (const name of parsed.collections) {
      if (!Object.hasOwn(this.arrays, name) || Object.hasOwn(document, name)) throw Error('Invalid ledger database collection');
      hashes.set(name, []); document[name] = [];
    }
    for (const row of db.prepare('SELECT collection, pos, hash, body FROM rows ORDER BY collection, pos').all()) {
      const values = document[row.collection], list = hashes.get(row.collection);
      if (!Array.isArray(values) || !list || row.pos !== list.length) throw Error('Invalid ledger database row order');
      if (hashOf(row.body) !== row.hash) throw Error(`Ledger database checksum mismatch ${row.collection}/${row.pos}`);
      const value = JSON.parse(row.body);
      if (this.arrays[row.collection] > 1) {
        if (!Array.isArray(value) || value.length > this.arrays[row.collection]) throw Error('Invalid ledger database chunk');
        values.push(...value);
      } else values.push(value);
      list.push(row.hash);
    }
    for (const name of parsed.collections) {
      const list = hashes.get(name), expected = parsed.manifest[name];
      if (list.length !== expected.rows || digest(list) !== expected.digest) throw Error(`Ledger database rows incomplete for ${name}`);
    }
    this.header = header; this.hashes = hashes;
    return { document, ...(meta.has('marker') ? { marker: meta.get('marker') } : {}) };
  }

  async write(snapshot, marker) {
    // Core encodes rows (exact JSON text + SHA-256, cached for unchanged rows).
    const collections = [], rows = new Map();
    for (const { name, chunk, rows: list } of snapshot.collections) {
      if (this.arrays[name] !== chunk || !Array.isArray(list)) throw Object.assign(Error(`Invalid ledger collection ${name}`), { rolledBack: true });
      collections.push(name); rows.set(name, list);
    }
    const head = snapshot.header;
    const manifest = Object.fromEntries([...rows].map(([name, list]) => [name, { rows: list.length, digest: digest(list.map(row => row.hash)) }]));
    const header = JSON.stringify({ document: head, collections, manifest });
    const db = await this.connect(true);
    const reset = this.header === undefined;
    const known = reset ? new Map() : this.hashes;
    const next = new Map();
    let committing = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (reset) db.exec("DELETE FROM rows; DELETE FROM meta WHERE key = 'document';");
      if (marker !== undefined) db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('marker', ?)").run(marker);
      if (reset || header !== this.header) db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('document', ?)").run(header);
      const put = db.prepare('INSERT OR REPLACE INTO rows (collection, pos, hash, body) VALUES (?, ?, ?, ?)');
      const trim = db.prepare('DELETE FROM rows WHERE collection = ? AND pos >= ?');
      for (const [name, list] of rows) {
        const before = known.get(name) ?? [];
        list.forEach((row, pos) => { if (before[pos] !== row.hash) put.run(name, pos, row.hash, row.raw); });
        if (before.length > list.length || !known.has(name)) trim.run(name, list.length);
        next.set(name, list.map(row => row.hash));
      }
      for (const name of known.keys()) if (!rows.has(name)) trim.run(name, 0);
      committing = true;
      db.exec('COMMIT');
    } catch (error) {
      // Node 22 has no isTransaction: attempt ROLLBACK and verify with a BEGIN probe.
      let rolledBack = false;
      try { db.exec('ROLLBACK'); rolledBack = true; }
      catch (rollbackError) { rolledBack = /no transaction is active/i.test(String(rollbackError?.message)); }
      if (rolledBack) { try { db.exec('BEGIN'); db.exec('ROLLBACK'); } catch { rolledBack = false; } }
      if (committing || !rolledBack) { this.header = undefined; this.hashes = new Map(); }
      throw Object.assign(error instanceof Error ? error : Error(String(error)), { rolledBack: rolledBack && !committing });
    }
    this.hashes = next;
    this.header = header;
  }

  async remove() {
    this.db?.close(); this.db = undefined; this.header = undefined; this.hashes = new Map();
    for (const suffix of ['', '-wal', '-shm']) await unlink(`${this.file}${suffix}`).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await syncDir(path.dirname(this.file));
  }

  async compact() {
    const db = await this.connect(false);
    db?.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  }
}

export function createLedgerBackend(file, arrays) { return new SqliteLedgerBackend(file, arrays); }
export default createLedgerBackend;
