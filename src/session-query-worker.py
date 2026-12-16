#!/usr/bin/env python3
"""Persistent session index + read-only query worker (stdin/stdout JSON).

mode "index": incrementally indexes the host-authorized source files into one
SQLite database (WAL) under the host-provided indexDir. Streams line by line, so
there is no file, event or window limit. Everything is stored in full.
mode "query": opens that database, exposes ONLY the host-authorized
conversation directories through temp views and runs one read-only operation.
"""
import hashlib
import json
import os
import resource
import sqlite3
import sys
import time

SCHEMA_VERSION = 2
MAX_OUTPUT = 24576
DEDUPE_MIN = 2000          # identical long texts per conversation are stored once
ARTIFACT_CHUNK = 1 << 20   # artifacts are split at line boundaries
COMMIT_BYTES = 32 << 20
COMMIT_EVENTS = 20000
HEAD_BYTES = 4096

PUBLIC = {
    "sessions": {"session_id": "TEXT", "kind": "TEXT", "conversation": "TEXT", "native_id": "TEXT", "title": "TEXT",
                 "created_at": "TEXT", "updated_at": "TEXT", "source": "TEXT"},
    "events": {"session_id": "TEXT", "event_id": "TEXT", "parent_id": "TEXT", "seq": "INTEGER", "timestamp": "TEXT",
               "role": "TEXT", "kind": "TEXT", "chars": "INTEGER", "text": "TEXT", "duplicate": "INTEGER", "truncated": "INTEGER"},
    "tool_calls": {"session_id": "TEXT", "event_id": "TEXT", "call_id": "TEXT", "tool_name": "TEXT", "arguments": "TEXT"},
    "tool_results": {"session_id": "TEXT", "event_id": "TEXT", "call_id": "TEXT", "tool_name": "TEXT", "is_error": "INTEGER", "text": "TEXT"},
    "search_hits": {"session_id": "TEXT", "event_id": "TEXT", "rank": "REAL"},
}
FUNCTIONS = {"count", "sum", "avg", "min", "max", "total", "lower", "upper", "length", "substr", "coalesce", "nullif", "like",
             "glob", "round", "abs", "instr", "replace", "trim", "ltrim", "rtrim", "ifnull", "iif", "typeof", "group_concat",
             "date", "datetime", "strftime", "json_extract", "json_valid"}
RAW = ("raw_files", "raw_sessions", "raw_events", "raw_tool_calls", "raw_tool_results", "raw_dedupe", "allowed", "event_fts")


def sha256(s):
    return hashlib.sha256(s.encode("utf-8", "replace")).hexdigest()


# ---------------------------------------------------------------- index ----
def open_index(path):
    db = sqlite3.connect(path, timeout=120, isolation_level=None)
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA synchronous=NORMAL")
    db.execute("PRAGMA cache_size=-65536")
    version = db.execute("PRAGMA user_version").fetchone()[0]
    if version not in (0, SCHEMA_VERSION):  # derived data: rebuild on schema change
        for (name,) in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall():
            db.execute('DROP TABLE IF EXISTS "%s"' % name)
    db.executescript("""
CREATE TABLE IF NOT EXISTS raw_files(path TEXT PRIMARY KEY, dir TEXT, kind TEXT, size INTEGER, mtime_ns INTEGER,
  offset INTEGER, head TEXT, session_id TEXT, seq INTEGER DEFAULT 0, bad INTEGER DEFAULT 0, indexed_at TEXT);
CREATE TABLE IF NOT EXISTS raw_sessions(session_id TEXT PRIMARY KEY, dir TEXT, kind TEXT, native_id TEXT, id_hash TEXT,
  title TEXT, created_at TEXT, updated_at TEXT, source TEXT);
CREATE INDEX IF NOT EXISTS raw_sessions_dir ON raw_sessions(dir, id_hash);
CREATE TABLE IF NOT EXISTS raw_events(id INTEGER PRIMARY KEY, dir TEXT, file TEXT, session_id TEXT, event_id TEXT, parent_id TEXT,
  seq INTEGER, timestamp TEXT, role TEXT, kind TEXT, chars INTEGER, text TEXT, dup_of INTEGER);
CREATE INDEX IF NOT EXISTS raw_events_session ON raw_events(session_id, seq);
CREATE INDEX IF NOT EXISTS raw_events_ref ON raw_events(session_id, event_id);
CREATE INDEX IF NOT EXISTS raw_events_file ON raw_events(file);
CREATE INDEX IF NOT EXISTS raw_events_dup ON raw_events(dup_of);
CREATE TABLE IF NOT EXISTS raw_tool_calls(dir TEXT, file TEXT, session_id TEXT, event_id TEXT, call_id TEXT, tool_name TEXT, arguments TEXT);
CREATE INDEX IF NOT EXISTS raw_tool_calls_s ON raw_tool_calls(session_id, event_id);
CREATE INDEX IF NOT EXISTS raw_tool_calls_f ON raw_tool_calls(file);
CREATE TABLE IF NOT EXISTS raw_tool_results(dir TEXT, file TEXT, session_id TEXT, event_id TEXT, call_id TEXT, tool_name TEXT, is_error INTEGER, text TEXT);
CREATE INDEX IF NOT EXISTS raw_tool_results_s ON raw_tool_results(session_id, event_id);
CREATE INDEX IF NOT EXISTS raw_tool_results_f ON raw_tool_results(file);
CREATE TABLE IF NOT EXISTS raw_dedupe(dir TEXT, h TEXT, id INTEGER, PRIMARY KEY(dir, h));
CREATE VIRTUAL TABLE IF NOT EXISTS event_fts USING fts5(text, content='raw_events', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
""")
    db.execute("PRAGMA user_version=%d" % SCHEMA_VERSION)
    return db


def blocks_text(content):
    if isinstance(content, str):
        return content
    out = []
    for b in content if isinstance(content, list) else []:
        if isinstance(b, dict):
            if b.get("type") == "text" and isinstance(b.get("text"), str):
                out.append(b["text"])
            elif b.get("type") == "image":
                out.append("[image]")
    return "\n".join(out)


def dumps(v):
    return json.dumps(v, ensure_ascii=False, separators=(",", ":"), default=str)


class Writer:
    def __init__(self, db, f, sid):
        self.db, self.f, self.sid, self.dir = db, f["path"], sid, f["dir"]
        self.events = 0

    def event(self, eid, parent, seq, ts, role, kind, text, sid=None):
        db, text = self.db, text or ""
        dup = None
        if len(text) >= DEDUPE_MIN:
            h = hashlib.sha1(text.encode("utf-8", "replace")).hexdigest()
            row = db.execute("SELECT id FROM raw_dedupe WHERE dir=? AND h=?", (self.dir, h)).fetchone()
            if row:
                dup = row[0]
        cur = db.execute("INSERT INTO raw_events(dir,file,session_id,event_id,parent_id,seq,timestamp,role,kind,chars,text,dup_of) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                         (self.dir, self.f, sid or self.sid, eid, parent, seq, ts, role, kind, len(text), None if dup else text, dup))
        rid = cur.lastrowid
        if not dup and text:
            db.execute("INSERT INTO event_fts(rowid,text) VALUES(?,?)", (rid, text))
            if len(text) >= DEDUPE_MIN:
                db.execute("INSERT OR IGNORE INTO raw_dedupe VALUES(?,?,?)", (self.dir, h, rid))
        self.events += 1
        return rid

    def call(self, eid, call_id, name, args):
        self.db.execute("INSERT INTO raw_tool_calls VALUES(?,?,?,?,?,?,?)", (self.dir, self.f, self.sid, eid, call_id, name, args))

    def result(self, eid, call_id, name, err, text):
        self.db.execute("INSERT INTO raw_tool_results VALUES(?,?,?,?,?,?,?,?)", (self.dir, self.f, self.sid, eid, call_id, name, err, text))


def add_entry(w, e, seq, state):
    """One session JSONL entry -> events/tool rows. Nothing is dropped except
    recursive plugin_session_query outputs and opaque image/signature payloads."""
    t, eid, parent, ts = e.get("type"), e.get("id") if isinstance(e.get("id"), str) else "line-%d" % seq, e.get("parentId"), e.get("timestamp") if isinstance(e.get("timestamp"), str) else ""
    if ts:
        state["updated"] = ts
    if t == "message":
        m = e.get("message") or {}
        role, content = m.get("role") or "message", m.get("content")
        text = blocks_text(content)
        if role == "toolResult":
            name = m.get("toolName")
            if name == "plugin_session_query":
                text = "[Session query result omitted to avoid recursive copies]"
            w.result(eid, m.get("toolCallId"), name, 1 if m.get("isError") else 0, text)
        elif role == "bashExecution":
            text = "\n".join(str(m.get(k)) for k in ("command", "output") if m.get(k) is not None) or text
        w.event(eid, parent, seq, ts, role, role, text)
        if role == "user" and not state["title"] and text.strip():
            state["title"] = text.strip()[:160]
        if role == "assistant" and isinstance(content, list):
            for b in content:
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "toolCall":
                    w.call(eid, b.get("id"), b.get("name"), dumps(b.get("arguments")))
                elif b.get("type") == "thinking" and isinstance(b.get("thinking"), str) and b["thinking"].strip():
                    w.event(eid + "#thinking", eid, seq, ts, "thinking", "thinking", b["thinking"])
    elif t == "custom_message":
        w.event(eid, parent, seq, ts, "custom_message", str(e.get("customType") or ""), blocks_text(e.get("content")))
    elif t == "compaction":
        extra = {k: e.get(k) for k in ("firstKeptEntryId", "tokensBefore", "details") if e.get(k) is not None}
        w.event(eid, parent, seq, ts, "compaction", "compaction", (e.get("summary") or "") + ("\n" + dumps(extra) if extra else ""))
    elif t == "context_edit":
        rep = e.get("replacement")
        w.event(eid, parent, seq, ts, "context_edit", "context_edit", "target:%s\n%s" % (e.get("targetId"), rep if isinstance(rep, str) else dumps(rep)))
    elif t == "custom":
        w.event(eid, parent, seq, ts, "custom", str(e.get("customType") or ""), dumps(e.get("data")) if e.get("data") is not None else "")
    else:
        rest = {k: v for k, v in e.items() if k not in ("id", "parentId", "timestamp", "type")}
        w.event(eid, parent, seq, ts, str(t), str(t), dumps(rest) if rest else "")


def reset_file(db, path):
    """Drop everything derived from one source file (FTS entries first)."""
    for rid, text in db.execute("SELECT id,text FROM raw_events WHERE file=? AND text IS NOT NULL AND text!=''", (path,)).fetchall():
        db.execute("INSERT INTO event_fts(event_fts,rowid,text) VALUES('delete',?,?)", (rid, text))
    # events elsewhere that point into this file get their own copy first
    for oid, text in db.execute("SELECT o.id,t.text FROM raw_events o JOIN raw_events t ON t.id=o.dup_of WHERE t.file=? AND o.file!=?", (path, path)).fetchall():
        db.execute("UPDATE raw_events SET text=?,dup_of=NULL WHERE id=?", (text, oid))
        if text:
            db.execute("INSERT INTO event_fts(rowid,text) VALUES(?,?)", (oid, text))
    db.execute("DELETE FROM raw_dedupe WHERE id IN (SELECT id FROM raw_events WHERE file=?)", (path,))
    for table in ("raw_events", "raw_tool_calls", "raw_tool_results"):
        db.execute("DELETE FROM %s WHERE file=?" % table, (path,))
    db.execute("DELETE FROM raw_files WHERE path=?", (path,))


def open_nofollow(path, root):
    real = os.path.realpath(path)
    if not real.startswith(os.path.realpath(root) + os.sep) or real != path and os.path.realpath(os.path.dirname(path)) != os.path.dirname(real):
        raise ValueError("unsafe_path")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    return fd, os.fdopen(fd, "rb")


def unchanged(db, path):
    """Cheap pre-check without opening the file: same size+mtime as when fully indexed."""
    row = db.execute("SELECT size,mtime_ns,offset FROM raw_files WHERE path=?", (path,)).fetchone()
    if not row:
        return False
    try:
        st = os.lstat(path)
    except OSError:
        return False
    return st.st_size == row[0] and st.st_mtime_ns == row[1]


def head_hash(fd, upto):
    return hashlib.sha1(os.pread(fd, min(HEAD_BYTES, upto), 0)).hexdigest()


def index_jsonl(db, f, root):
    if unchanged(db, f["path"]):
        return 0
    fd, fh = open_nofollow(f["path"], root)
    with fh:
        st = os.fstat(fd)
        row = db.execute("SELECT offset,head,session_id,seq,bad FROM raw_files WHERE path=?", (f["path"],)).fetchone()
        offset, sid, seq, bad = 0, None, 0, 0
        if row:
            # The head hash covers the first min(HEAD_BYTES, indexed offset) bytes: appends keep it valid, rewrites break it.
            if row[0] <= st.st_size and head_hash(fd, row[0]) == row[1]:
                offset, sid, seq, bad = row[0], row[2], row[3], row[4]
            else:
                db.execute("BEGIN"); reset_file(db, f["path"]); db.execute("COMMIT")
        if row and offset == st.st_size:
            return 0
        fh.seek(offset)
        head = None
        state = {"title": "", "updated": ""}
        if sid:
            r = db.execute("SELECT title,updated_at FROM raw_sessions WHERE session_id=?", (sid,)).fetchone()
            state = {"title": r[0] or "", "updated": r[1] or ""}
        done, pending_bytes, nevents = offset, 0, 0
        w = None
        db.execute("BEGIN")
        try:
            while True:
                line = fh.readline()
                if not line or not line.endswith(b"\n"):
                    break  # EOF or a line the writer has not finished yet
                pos = done + len(line)
                try:
                    e = json.loads(line)
                except ValueError:
                    bad += 1
                    done = pos
                    continue
                if not isinstance(e, dict):
                    done = pos
                    continue
                if sid is None:
                    if e.get("type") != "session" or not isinstance(e.get("id"), str):
                        raise ValueError("invalid_native_header")
                    sid = sha256(f["key"] + "\0" + e["id"])[:40]
                    db.execute("INSERT OR REPLACE INTO raw_sessions VALUES(?,?,?,?,?,?,?,?,?)",
                               (sid, f["dir"], "session", e["id"], sha256(e["id"]), "", e.get("timestamp") or "", e.get("timestamp") or "", f.get("rel") or f["path"]))
                    state["updated"] = e.get("timestamp") or ""
                    done, seq = pos, seq + 1
                    continue
                if w is None:
                    w = Writer(db, f, sid)
                add_entry(w, e, seq, state)
                seq += 1
                done = pos
                pending_bytes += len(line)
                if pending_bytes >= COMMIT_BYTES or w.events >= COMMIT_EVENTS:
                    save(db, f, head_hash(fd, done), st, done, sid, seq, bad, state)
                    nevents += w.events
                    w.events = pending_bytes = 0
                    db.execute("BEGIN")
            save(db, f, head_hash(fd, done), st, done, sid, seq, bad, state)
        except BaseException:
            db.execute("ROLLBACK") if db.in_transaction else None
            raise
        return 1


def save(db, f, head, st, done, sid, seq, bad, state):
    if sid is not None:
        db.execute("UPDATE raw_sessions SET title=?,updated_at=? WHERE session_id=?", (state["title"], state["updated"], sid))
    db.execute("INSERT OR REPLACE INTO raw_files VALUES(?,?,?,?,?,?,?,?,?,?,?)",
               (f["path"], f["dir"], "session", st.st_size, st.st_mtime_ns, done, head, sid, seq, bad, time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())))
    db.execute("COMMIT")


def index_archive(db, f, root):
    fd, fh = open_nofollow(f["path"], root)
    with fh:
        st = os.fstat(fd)
        row = db.execute("SELECT size,mtime_ns FROM raw_files WHERE path=?", (f["path"],)).fetchone()
        if row and row[0] == st.st_size and row[1] == st.st_mtime_ns:
            return 0
        data = json.loads(fh.read().decode("utf-8", "replace"))
    aid = str(data.get("id") or os.path.basename(f["path"])[:-5])
    sid = sha256(f["key"] + "\0archive:" + aid)[:40]
    db.execute("BEGIN")
    try:
        if row:
            reset_file(db, f["path"])
        db.execute("INSERT OR REPLACE INTO raw_sessions VALUES(?,?,?,?,?,?,?,?,?)",
                   (sid, f["dir"], "archive", aid, sha256(aid), "Archive " + aid, data.get("createdAt") or "", data.get("createdAt") or "", f.get("rel") or f["path"]))
        w = Writer(db, f, sid)
        ts = data.get("createdAt") or ""
        w.event("retrospective", None, 0, ts, "retrospective", "archive", str(data.get("retrospective") or ""))
        w.event("forward", None, 1, ts, "forward", "archive", str(data.get("forward") or ""))
        for n, ent in enumerate(data.get("entries") or []):
            if isinstance(ent, dict):
                w.event(str(ent.get("id") or "entry-%d" % n), None, n + 2, ts, str(ent.get("role") or "entry"),
                        "archive_truncated" if ent.get("truncated") else "archive", str(ent.get("text") or ""))
        db.execute("INSERT OR REPLACE INTO raw_files VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                   (f["path"], f["dir"], "archive", st.st_size, st.st_mtime_ns, st.st_size, "", sid, 0, 0, time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())))
        db.execute("COMMIT")
    except BaseException:
        db.execute("ROLLBACK") if db.in_transaction else None
        raise
    return 1


def index_artifact(db, f, root):
    fd, fh = open_nofollow(f["path"], root)
    with fh:
        st = os.fstat(fd)
        row = db.execute("SELECT size,mtime_ns FROM raw_files WHERE path=?", (f["path"],)).fetchone()
        if row and row[0] == st.st_size and row[1] == st.st_mtime_ns:
            return 0
        link = db.execute("SELECT session_id FROM raw_sessions WHERE dir=? AND id_hash=? AND kind='session'", (f["dir"], f.get("sessionHash"))).fetchone()
        sid = link[0] if link else "unlinked:" + str(f.get("sessionHash"))[:20]
        name = str(f.get("hash") or os.path.basename(f["path"]))[:16]
        db.execute("BEGIN")
        try:
            if row:
                reset_file(db, f["path"])
            w = Writer(db, f, sid)
            chunk, size, n = [], 0, 0
            for line in fh:
                chunk.append(line)
                size += len(line)
                if size >= ARTIFACT_CHUNK:
                    w.event("artifact:%s:%d" % (name, n), None, 1000000 + n, "", "artifact", "tool-result", b"".join(chunk).decode("utf-8", "replace"))
                    chunk, size, n = [], 0, n + 1
            if chunk or n == 0:
                w.event("artifact:%s:%d" % (name, n), None, 1000000 + n, "", "artifact", "tool-result", b"".join(chunk).decode("utf-8", "replace"))
            db.execute("INSERT OR REPLACE INTO raw_files VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                       (f["path"], f["dir"], "artifact", st.st_size, st.st_mtime_ns, st.st_size, "", sid, 0, 0, time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())))
            db.execute("COMMIT")
        except BaseException:
            db.execute("ROLLBACK") if db.in_transaction else None
            raise
    return 1


def index_inline(db, item):
    """Provider-backed conversation: entries arrive inline (no file), revision-checked."""
    path = "inline:%s:%s" % (item["dir"], item["id"])
    row = db.execute("SELECT head FROM raw_files WHERE path=?", (path,)).fetchone()
    if row and row[0] == item["revision"]:
        return 0
    sid = sha256(item["key"] + "\0" + item["id"])[:40]
    db.execute("BEGIN")
    try:
        if row:
            reset_file(db, path)
        f = {"path": path, "dir": item["dir"]}
        w, state, seq = Writer(db, f, sid), {"title": item.get("title") or "", "updated": item.get("updated") or ""}, 1
        db.execute("INSERT OR REPLACE INTO raw_sessions VALUES(?,?,?,?,?,?,?,?,?)",
                   (sid, item["dir"], "session", item["id"], sha256(item["id"]), state["title"], "", state["updated"], path))
        for e in item["entries"]:
            if isinstance(e, dict) and e.get("type") != "session":
                add_entry(w, e, seq, state)
                seq += 1
        db.execute("UPDATE raw_sessions SET title=?,updated_at=? WHERE session_id=?", (state["title"], state["updated"], sid))
        db.execute("INSERT OR REPLACE INTO raw_files VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                   (path, item["dir"], "session", 0, 0, 0, item["revision"], sid, seq, 0, time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())))
        db.execute("COMMIT")
    except BaseException:
        db.execute("ROLLBACK") if db.in_transaction else None
        raise
    return 1


def run_index(req):
    os.makedirs(req["indexDir"], mode=0o700, exist_ok=True)
    db = open_index(os.path.join(req["indexDir"], "index.sqlite"))
    files, root = req["files"], req["root"]
    order = {"session": 0, "archive": 1, "artifact": 2}
    files.sort(key=lambda f: order.get(f["kind"], 9))
    failed, indexed, last = [], 0, 0.0
    for n, f in enumerate(files):
        try:
            fn = {"session": index_jsonl, "archive": index_archive, "artifact": index_artifact}[f["kind"]]
            indexed += fn(db, f, root)
        except Exception as exc:  # one broken source must not block the rest
            failed.append({"file": f.get("rel") or f["path"], "error": type(exc).__name__})
            if db.in_transaction:
                db.execute("ROLLBACK")
        if time.monotonic() - last > 1:
            last = time.monotonic()
            print(json.dumps({"progress": {"done": n + 1, "total": len(files)}}), flush=True)
    for item in req.get("inline", []):
        try:
            indexed += index_inline(db, item)
        except Exception as exc:
            failed.append({"file": "inline:" + item["dir"], "error": type(exc).__name__})
            if db.in_transaction:
                db.execute("ROLLBACK")
    bad = db.execute("SELECT COALESCE(SUM(bad),0) FROM raw_files").fetchone()[0]
    db.execute("PRAGMA wal_checkpoint(PASSIVE)")
    db.close()
    return {"total": len(files), "indexedFiles": indexed, "failed": failed[:50], "failedCount": len(failed), "unparseableLines": bad}


# ---------------------------------------------------------------- query ----
def prepare(db, allowed):
    db.execute("CREATE TEMP TABLE allowed(dir TEXT PRIMARY KEY)")
    db.executemany("INSERT OR IGNORE INTO allowed VALUES(?)", [(d,) for d in allowed])
    db.executescript("""
CREATE TEMP VIEW sessions AS SELECT session_id, kind, dir AS conversation, native_id, title, created_at, updated_at, source
  FROM raw_sessions WHERE dir IN (SELECT dir FROM allowed);
CREATE TEMP VIEW events AS SELECT e.session_id, e.event_id, e.parent_id, e.seq, e.timestamp, e.role, e.kind, e.chars,
  COALESCE(e.text, d.text) AS text, e.dup_of IS NOT NULL AS duplicate, 0 AS truncated
  FROM raw_events e LEFT JOIN raw_events d ON d.id = e.dup_of WHERE e.dir IN (SELECT dir FROM allowed);
CREATE TEMP VIEW tool_calls AS SELECT session_id, event_id, call_id, tool_name, arguments
  FROM raw_tool_calls WHERE dir IN (SELECT dir FROM allowed);
CREATE TEMP VIEW tool_results AS SELECT session_id, event_id, call_id, tool_name, is_error, text
  FROM raw_tool_results WHERE dir IN (SELECT dir FROM allowed);
CREATE TEMP TABLE search_hits(session_id TEXT, event_id TEXT, rank REAL);
""")


def quote_terms(q):
    return " ".join('"%s"' % t.replace('"', '""') for t in q.split())


def fts_rows(db, q, where, params, limit, offset):
    sql = ("SELECT r.session_id, r.event_id, r.role, r.timestamp, bm25(event_fts) AS rank, "
           "substr(snippet(event_fts,0,'[',']',' … ',40),1,400) AS snippet FROM event_fts JOIN raw_events r ON r.id=event_fts.rowid "
           "WHERE event_fts MATCH ? AND r.dir IN (SELECT dir FROM allowed)" + where + " ORDER BY rank LIMIT ? OFFSET ?")
    for text in (q, quote_terms(q)):  # raw FTS syntax first, then literal terms (e.g. VAL-S-APP-001)
        try:
            return db.execute(sql, [text, *params, limit, offset]).fetchall()
        except sqlite3.OperationalError:
            continue
    raise ValueError("search_syntax")


def resolve(db, ref):
    rows = db.execute("SELECT session_id,kind,conversation,native_id,title,created_at,updated_at FROM sessions "
                      "WHERE session_id=? OR native_id=? OR session_id LIKE ?||'%' OR conversation=? OR conversation LIKE '%'||?||'%' ORDER BY created_at",
                      (ref, ref, ref, ref, ref)).fetchall()
    exact = [r for r in rows if r[0] == ref or r[3] == ref]
    return exact or rows


def fit(rows, extra, key="rows"):
    out = []
    for r in rows:
        if len(json.dumps({key: [*out, r], **extra}, ensure_ascii=True, default=str).encode()) > MAX_OUTPUT - 1024:
            return out, True
        out.append(r)
    return out, False


def run_query(req):
    resource.setrlimit(resource.RLIMIT_CPU, (25, 25))
    if sys.platform.startswith("linux"):
        resource.setrlimit(resource.RLIMIT_AS, (3 << 30, 3 << 30))
    args = req["input"]
    op = args.get("op")
    path = os.path.join(req["indexDir"], "index.sqlite")
    if op == "schema":
        return {"schemaVersion": SCHEMA_VERSION, "tables": PUBLIC, "functions": sorted(FUNCTIONS),
                "notes": ["events.text is the complete text; page long texts with op=read textOffset/maxChars",
                          "role: user|assistant|toolResult|thinking|custom_message|compaction|context_edit|custom|artifact|retrospective|forward|...",
                          "sessions.kind: session|archive; session_id is stable; native_id is the id seen in file names/URLs; conversation is the chat directory",
                          "identical long texts within a conversation are stored once (events.duplicate=1 still returns the full text)",
                          "search: FTS5 syntax (AND by default, prefix geo*, phrases in quotes); results fill search_hits for sql joins"]}
    if not os.path.exists(path):
        return {"indexReady": False, "rows": []}
    db = sqlite3.connect(path, timeout=30)
    try:
        db.execute("PRAGMA temp_store=MEMORY")
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA cache_size=-8192")
        db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 512 << 20)
        db.setlimit(sqlite3.SQLITE_LIMIT_SQL_LENGTH, 8192)
        db.setlimit(sqlite3.SQLITE_LIMIT_COLUMN, 64)
        db.setlimit(sqlite3.SQLITE_LIMIT_EXPR_DEPTH, 30)
        db.setlimit(sqlite3.SQLITE_LIMIT_COMPOUND_SELECT, 10)
        db.setlimit(sqlite3.SQLITE_LIMIT_VDBE_OP, 200000)
        db.setlimit(sqlite3.SQLITE_LIMIT_ATTACHED, 0)
        if db.execute("PRAGMA user_version").fetchone()[0] != SCHEMA_VERSION:
            return {"indexReady": False, "rows": []}
        prepare(db, req["allowed"])
        limit = min(int(args.get("limit") or 20), 100)
        offset = max(int(args.get("offset") or 0), 0)
        if op == "status":
            c = lambda t: db.execute("SELECT COUNT(*) FROM " + t).fetchone()[0]
            files = db.execute("SELECT kind,COUNT(*),COALESCE(SUM(size),0),COALESCE(SUM(CASE WHEN kind='session' THEN size-offset ELSE 0 END),0) FROM raw_files WHERE dir IN (SELECT dir FROM allowed) GROUP BY kind").fetchall()
            size = sum(os.path.getsize(path + s) for s in ("", "-wal") if os.path.exists(path + s))
            return {"engine": "sqlite-persistent-fts5", "sqliteVersion": sqlite3.sqlite_version, "indexBytes": size,
                    "conversations": len(req["allowed"]), "sessions": c("sessions"), "events": c("events"),
                    "toolCalls": c("tool_calls"), "toolResults": c("tool_results"),
                    "files": {k: {"count": n, "bytes": b, "pendingBytes": p} for k, n, b, p in files},
                    "newest": db.execute("SELECT MAX(updated_at) FROM sessions").fetchone()[0]}
        if op == "sessions":
            ref = args.get("sessionId")
            if ref:
                matches = resolve(db, str(ref))
                total = len(matches)
                rows = matches[offset:offset + limit]
            else:
                total = db.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]
                rows = db.execute("SELECT session_id,kind,conversation,native_id,title,created_at,updated_at FROM sessions ORDER BY updated_at DESC LIMIT ? OFFSET ?", (limit, offset)).fetchall()
            cols = ["session_id", "kind", "conversation", "native_id", "title", "created_at", "updated_at"]
            items = [dict(zip(cols, r)) for r in rows]
            items, cut = fit(items, {"total": total})
            return {"rows": items, "total": total, "truncated": cut, "nextOffset": offset + len(items) if offset + len(items) < total else None}
        if op == "search":
            q = args.get("search")
            if not isinstance(q, str) or not q.strip() or len(q) > 200:
                raise ValueError("search required")
            where, params = "", []
            if args.get("sessionId"):
                ids = [r[0] for r in resolve(db, str(args["sessionId"]))]
                where, params = " AND r.session_id IN (%s)" % ",".join("?" * len(ids)), ids
            found = fts_rows(db, q, where, params, limit + 1, offset)
            cols = ["session_id", "event_id", "role", "timestamp", "rank", "snippet"]
            items = [dict(zip(cols, r)) for r in found[:limit]]
            titles = dict(db.execute("SELECT session_id,title FROM sessions WHERE session_id IN (%s)" % ",".join("?" * len(items)), [i["session_id"] for i in items]).fetchall()) if items else {}
            for i in items:
                i["session_title"] = titles.get(i["session_id"])
            items, cut = fit(items, {})
            return {"rows": items, "truncated": cut, "nextOffset": offset + len(items) if cut or len(found) > limit else None}
        if op == "read":
            ref = args.get("sessionId")
            if not isinstance(ref, str) or not ref:
                raise ValueError("sessionId required")
            sess = resolve(db, ref)
            if not sess:
                return {"rows": [], "found": False}
            if len(sess) > 1:
                return {"rows": [], "ambiguous": [dict(zip(["session_id", "kind", "conversation", "native_id", "title", "created_at", "updated_at"], s)) for s in sess[:50]],
                        "hint": "sessionId matches several sessions; repeat with one session_id"}
            sid = sess[0][0]
            max_chars = min(int(args.get("maxChars") or 2000), 20000)
            toff = max(int(args.get("textOffset") or 0), 0)
            if args.get("eventId"):
                a = db.execute("SELECT seq FROM events WHERE session_id=? AND event_id=? LIMIT 1", (sid, args["eventId"])).fetchone()
                if not a:
                    return {"rows": [], "found": False}
                lo, hi, limit = a[0] - 3, a[0] + 3, 100
            else:
                lo, hi = int(args.get("fromSeq") or 0), None
            sql = ("SELECT session_id,event_id,parent_id,seq,timestamp,role,kind,chars,substr(text,?,?) AS text FROM events WHERE session_id=? AND seq>=?"
                   + (" AND seq<=?" if hi is not None else "") + " ORDER BY seq, event_id LIMIT ?")
            rows = db.execute(sql, [toff + 1, max_chars, sid, lo, *([hi] if hi is not None else []), limit + 1]).fetchall()
            cols = ["session_id", "event_id", "parent_id", "seq", "timestamp", "role", "kind", "chars", "text"]
            items = [dict(zip(cols, r)) for r in rows[:limit]]
            for i in items:
                i["textTruncated"] = (i["chars"] or 0) > toff + max_chars
            items, cut = fit(items, {})
            more = cut or len(rows) > limit
            return {"session": dict(zip(["session_id", "kind", "conversation", "native_id", "title", "created_at", "updated_at"], sess[0])), "rows": items,
                    "truncated": cut, "nextSeq": (items[-1]["seq"] + (0 if cut else 1)) if more and items else None,
                    "calls": [dict(zip(["event_id", "call_id", "tool_name", "arguments"], r[:4])) for r in
                              db.execute("SELECT event_id,call_id,tool_name,substr(arguments,1,%d) FROM tool_calls WHERE session_id=? AND event_id IN (%s)" % (max_chars, ",".join("?" * len(items))), [sid, *[i["event_id"] for i in items]]).fetchall()] if items and args.get("eventId") else []}
        if op != "sql":
            raise ValueError("Unknown operation")
        search = args.get("search")
        if search is not None:
            hits = fts_rows(db, search, "", [], 1000, 0)
            db.executemany("INSERT INTO search_hits VALUES(?,?,?)", [(h[0], h[1], h[4]) for h in hits])
        sql, params = args.get("sql"), args.get("params", [])
        if not isinstance(sql, str) or not sql.strip() or len(sql.encode()) > 8192:
            raise ValueError("sql required, at most 8192 bytes")
        if not isinstance(params, list) or len(params) > 100 or any(v is not None and (isinstance(v, (list, dict)) or not isinstance(v, (str, int, float))) for v in params):
            raise ValueError("Invalid scalar params")
        low = sql.lower()
        if any(name in low for name in ("raw_", "allowed", "event_fts", "sqlite_")):
            raise ValueError("only the documented tables are queryable")
        db.commit()
        db.execute("PRAGMA query_only=ON")
        public = set(PUBLIC)

        def authorize(action, a, b, database, source):
            if action == sqlite3.SQLITE_SELECT:
                return sqlite3.SQLITE_OK
            if action == sqlite3.SQLITE_READ:  # views expand to raw tables; raw names are blocked in the SQL text below
                return sqlite3.SQLITE_OK if a in public or a in RAW else sqlite3.SQLITE_DENY
            if action == sqlite3.SQLITE_FUNCTION and (b or "").lower() in FUNCTIONS:
                return sqlite3.SQLITE_OK
            return sqlite3.SQLITE_DENY

        db.set_authorizer(authorize)
        deadline = time.monotonic() + 10

        def progress():
            return int(time.monotonic() > deadline)

        db.set_progress_handler(progress, 1000)
        cur = db.execute(sql, params)
        if cur.description is None:
            raise ValueError("Read query required")
        names = [c[0] for c in cur.description]
        if len(set(names)) != len(names):
            raise ValueError("Use unique column aliases")
        rows, truncated = [], False
        for row in cur:
            item = dict(zip(names, row))
            if len(rows) >= 100 or len(json.dumps({"rows": [*rows, item]}, ensure_ascii=True, default=str).encode()) > MAX_OUTPUT - 1024:
                truncated = True
                break
            rows.append(item)
        return {"rows": rows, "truncated": truncated}
    finally:
        db.close()


def main():
    req = {}
    try:
        req = json.loads(sys.stdin.buffer.read())
        result = {"ok": True, **(run_index(req) if req["mode"] == "index" else run_query(req))}
    except (Exception, MemoryError) as exc:
        # No SQL text, paths or tracebacks in the reply.
        result = {"ok": False, "error": "query_rejected_or_budget_exceeded" if not isinstance(exc, ValueError) else str(exc)[:80]}
    try:
        encoded = json.dumps(result, ensure_ascii=True, allow_nan=False, default=str)
    except ValueError:
        encoded = '{"ok":false,"error":"query_rejected_or_budget_exceeded"}'
    if len(encoded.encode()) > MAX_OUTPUT * 2 and req.get("mode") != "index":
        encoded = '{"ok":false,"error":"response_budget_exceeded"}'
    print(encoded)


if __name__ == "__main__":
    main()
