#!/usr/bin/env python3
"""One-shot, bounded, in-memory SQL worker. stdin/stdout JSON; no session paths."""
import json
import sqlite3
import sys
import time

MAX_INPUT = 24 * 1024 * 1024
MAX_OUTPUT = 24576
TABLES = {
    "sessions": {"session_id": "TEXT", "title": "TEXT", "updated_at": "TEXT", "source_revision": "TEXT"},
    "events": {"session_id": "TEXT", "event_id": "TEXT", "parent_id": "TEXT", "seq": "INTEGER", "timestamp": "TEXT", "role": "TEXT", "text": "TEXT", "truncated": "INTEGER"},
    "tool_calls": {"session_id": "TEXT", "event_id": "TEXT", "call_id": "TEXT", "tool_name": "TEXT", "arguments": "TEXT"},
    "tool_results": {"session_id": "TEXT", "event_id": "TEXT", "call_id": "TEXT", "tool_name": "TEXT", "is_error": "INTEGER", "text": "TEXT"},
}
FUNCTIONS = {"count", "sum", "avg", "min", "max", "total", "lower", "upper", "length", "substr", "coalesce", "nullif", "like", "glob", "round", "abs"}


def run(request):
    # Per-process budgets, in addition to parent wallclock/stdio limits.
    import resource
    resource.setrlimit(resource.RLIMIT_CPU, (4, 4))
    resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
    snapshot, args = request["snapshot"], request["input"]
    db = sqlite3.connect(":memory:")
    try:
        db.execute("PRAGMA temp_store=MEMORY")
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA cache_size=-8192")
        db.execute("PRAGMA hard_heap_limit=67108864")
        db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 65536)
        db.setlimit(sqlite3.SQLITE_LIMIT_SQL_LENGTH, 8192)
        db.setlimit(sqlite3.SQLITE_LIMIT_COLUMN, 64)
        db.setlimit(sqlite3.SQLITE_LIMIT_EXPR_DEPTH, 30)
        db.setlimit(sqlite3.SQLITE_LIMIT_COMPOUND_SELECT, 10)
        db.setlimit(sqlite3.SQLITE_LIMIT_VDBE_OP, 100000)
        db.setlimit(sqlite3.SQLITE_LIMIT_ATTACHED, 0)
        for name, columns in TABLES.items():
            db.execute("CREATE TABLE " + name + " (" + ",".join(k + " " + v for k, v in columns.items()) + ")")
            rows = snapshot[name]
            if len(rows) > 20000:
                raise ValueError("Too many input rows")
            db.executemany("INSERT INTO " + name + " VALUES (" + ",".join("?" for _ in columns) + ")",
                           [tuple(row.get(k) for k in columns) for row in rows])
        db.execute("CREATE INDEX event_ref ON events(session_id,event_id)")
        db.execute("CREATE INDEX event_order ON events(session_id,seq)")
        db.execute("CREATE VIRTUAL TABLE event_fts USING fts5(session_id UNINDEXED, event_id UNINDEXED, text)")
        db.execute("INSERT INTO event_fts SELECT session_id,event_id,text FROM events")
        db.execute("CREATE TABLE search_hits(session_id TEXT,event_id TEXT)")
        op = args.get("op")
        if op == "schema":
            return {"schemaVersion": 1, "tables": {**TABLES, "search_hits": {"session_id": "TEXT", "event_id": "TEXT"}}, "functions": sorted(FUNCTIONS)}
        if op == "status":
            return {"engine": "sqlite-memory", "sqliteVersion": sqlite3.sqlite_version, "persistentIndexBytes": 0,
                    "sessions": len(snapshot["sessions"]), "events": len(snapshot["events"])}
        search = args.get("search")
        if search is not None:
            if not isinstance(search, str) or not search.strip() or len(search) > 200:
                raise ValueError("search must be 1..200 characters")
            hits = db.execute("SELECT session_id,event_id FROM event_fts WHERE event_fts MATCH ? LIMIT 201", (search,)).fetchall()
            db.executemany("INSERT INTO search_hits VALUES (?,?)", hits[:200])
        else:
            hits = []
        db.commit()
        sql, params = args.get("sql"), args.get("params", [])
        if op == "search":
            if search is None:
                raise ValueError("search required")
            sql = "SELECT e.* FROM events e JOIN search_hits h USING(session_id,event_id) ORDER BY e.timestamp DESC,e.seq LIMIT 50"
            params = []
        elif op == "read":
            sid, eid = args.get("sessionId"), args.get("eventId")
            if not isinstance(sid, str) or not isinstance(eid, str):
                raise ValueError("sessionId and eventId required")
            sql = "SELECT e.* FROM events e JOIN events anchor ON anchor.session_id=e.session_id WHERE anchor.session_id=? AND anchor.event_id=? AND e.seq BETWEEN anchor.seq-3 AND anchor.seq+3 ORDER BY e.seq"
            params = [sid, eid]
        elif op != "sql":
            raise ValueError("Unknown operation")
        if not isinstance(sql, str) or not sql.strip() or len(sql.encode()) > 8192:
            raise ValueError("sql required, at most 8192 bytes")
        if not isinstance(params, list) or len(params) > 100 or any(v is not None and (isinstance(v, (list, dict)) or not isinstance(v, (str, int, float))) for v in params):
            raise ValueError("Invalid scalar params")
        db.execute("PRAGMA query_only=ON")

        def authorize(action, a, b, database, source):
            if action == sqlite3.SQLITE_SELECT:
                return sqlite3.SQLITE_OK
            if action == sqlite3.SQLITE_READ and database in ("main", None) and a in (*TABLES, "search_hits"):
                return sqlite3.SQLITE_OK
            if action == sqlite3.SQLITE_FUNCTION and (b or "").lower() in FUNCTIONS:
                return sqlite3.SQLITE_OK
            return sqlite3.SQLITE_DENY

        db.set_authorizer(authorize)
        deadline, steps = time.monotonic() + 2, 0

        def progress():
            nonlocal steps
            steps += 1000
            return int(steps > 2000000 or time.monotonic() > deadline)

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
            if len(rows) >= 50 or len(json.dumps({"rows": [*rows, item]}, ensure_ascii=True, allow_nan=False).encode()) > MAX_OUTPUT - 2048:
                truncated = True
                break
            rows.append(item)
        return {"rows": rows, "truncated": truncated, "searchCandidatesTruncated": len(hits) > 200}
    finally:
        db.close()


def main():
    try:
        import resource
        # macOS does not reliably support address-space limits; SQLite heap/input
        # caps and the parent deadline still apply there. Linux enforces 384 MiB.
        if sys.platform.startswith("linux"):
            resource.setrlimit(resource.RLIMIT_AS, (384 * 1024 * 1024, 384 * 1024 * 1024))
        raw = sys.stdin.buffer.read(MAX_INPUT + 1)
        if len(raw) > MAX_INPUT:
            raise ValueError("Input limit exceeded")
        result = {"ok": True, **run(json.loads(raw))}
    except (Exception, MemoryError):
        # Do not echo SQL text, arbitrary data, paths or interpreter tracebacks.
        result = {"ok": False, "error": "query_rejected_or_budget_exceeded"}
    encoded = json.dumps(result, ensure_ascii=True, allow_nan=False)
    if len(encoded.encode()) > MAX_OUTPUT:
        encoded = '{"ok":false,"error":"response_budget_exceeded"}'
    print(encoded)


if __name__ == "__main__":
    main()
