"""Local-only news collector: reuses collect.py parsing/validation without SSH or remote delivery.
Run: WB_NEWS_STATE_DIR=./news-feed python3 plugins/news-reader/collect_local.py --refresh
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import collect as c


def run_local(refresh=False, tick=False):
    now = c.now
    c.root.mkdir(parents=True, exist_ok=True)
    c.feed.mkdir(parents=True, exist_ok=True)
    path = c.root / "sources.json"
    db = c.load(path)
    db = db if isinstance(db, dict) else {}
    slot = c.collection_slot()
    feeds = list(c.feeds)
    if refresh or (tick and slot and db.get("_collect_slot") != slot):
        if tick:
            db["_collect_slot"] = slot
        with c.cf.ThreadPoolExecutor(6) as pool:
            results = list(pool.map(c.pull, feeds))
        for name, rows, err in results:
            rows = [r for r in rows if isinstance(r, dict) and c.link(r.get("url"))]
            db[name] = dict(rows=rows, error=err, time=now, ok=now if rows else 0)
        c.save(path, db)
    rows = [
        r
        for v in db.values()
        if isinstance(v, dict)
        for r in v.get("rows", [])
        if isinstance(r, dict) and r.get("id")
    ]
    rows = list({r["id"]: r for r in rows}.values())
    errors = [n for n, *_ in feeds if db.get(n, {}).get("error")]
    oks = [v.get("ok", 0) for v in db.values() if isinstance(v, dict)]
    items = [
        {k: v for k, v in r.items() if not k.startswith("_") and k != "checked"}
        for r in rows
    ]
    updated = c.stamp(max(oks)) if oks else c.stamp(now)
    snap = {"updatedAt": updated, "errors": errors, "items": items}
    c.save(c.feed / "current.json", snap)
    c.save(path, db)
    return snap


def main(argv=None):
    args = sys.argv[1:] if argv is None else list(argv)
    if "--refresh" in args:
        run_local(refresh=True)
    elif "--tick" in args:
        run_local(tick=True)
    else:
        print("usage: collect_local.py --refresh | --tick", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
