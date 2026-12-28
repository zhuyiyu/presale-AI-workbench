"""Local-only news collector: reuses collect.py parsing/validation without SSH or remote delivery.
Run: WB_NEWS_STATE_DIR=./news-feed python3 plugins/news-reader/collect_local.py --refresh
"""

import datetime as dt
import fcntl
import json
import os
import stat
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import collect as c

_IMPORT_C_NOW = c.now
INHERIT_FIELDS = ("titleZh", "summary", "tags", "image", "checked")
PUBLIC_FIELDS = {
    "id",
    "source",
    "category",
    "title",
    "url",
    "publishedAt",
    "excerpt",
    "body",
    "image",
    "channel",
    "heat",
    "tags",
    "summary",
    "titleZh",
}


class LocalCollectError(RuntimeError):
    """Sanitized local collection/state/publish error."""


def _public_enabled(override=None):
    if override is not None:
        return bool(override)
    return os.environ.get("WB_NEWS_PUBLIC_FEED", "").strip().lower() in (
        "1",
        "true",
        "yes",
        "on",
    )


def _validate_public_target(feeds):
    if os.environ.get("WB_SEARCH_URL", "").strip():
        raise LocalCollectError(
            "public feed refused when private search subscription is configured"
        )
    expected_feed = c.root / "feed"
    if os.path.abspath(os.fspath(c.feed)) != os.path.abspath(os.fspath(expected_feed)):
        raise LocalCollectError(
            "public feed must be the dedicated feed directory under the state root"
        )
    if c.root.exists() or c.root.is_symlink():
        if c.root.is_symlink():
            raise LocalCollectError("public feed refused: state root is a symlink")
        st = os.lstat(c.root)
        if not stat.S_ISDIR(st.st_mode):
            raise LocalCollectError(
                "public feed refused: state root is not a directory"
            )
        if st.st_uid != os.geteuid():
            raise LocalCollectError(
                "public feed refused: state root is not owned by collector"
            )
        for name in ("sources.json", "lock", "pending"):
            if (c.root / name).is_symlink():
                raise LocalCollectError(
                    "public feed refused: private state file is a symlink"
                )
    feed = c.feed
    if feed.is_symlink():
        raise LocalCollectError("public feed directory must not be a symlink")
    if not feed.exists():
        return
    st = os.lstat(feed)
    if not stat.S_ISDIR(st.st_mode):
        raise LocalCollectError("public feed path is not a directory")
    if st.st_uid != os.geteuid():
        raise LocalCollectError("public feed directory is not owned by collector")
    try:
        entries = list(feed.iterdir())
    except OSError as exc:
        raise LocalCollectError("public feed directory is not readable") from exc
    for entry in entries:
        if entry.name != "current.json":
            raise LocalCollectError(
                "public feed directory contains mixed or private files"
            )
        if entry.is_symlink():
            raise LocalCollectError("public feed snapshot must not be a symlink")
        est = os.lstat(entry)
        if not stat.S_ISREG(est.st_mode):
            raise LocalCollectError("public feed snapshot is not a regular file")
        if est.st_uid != os.geteuid():
            raise LocalCollectError("public feed snapshot is not owned by collector")


def _is_unconfigured_search(spec):
    return spec[0] == "主动搜索" and not os.environ.get("WB_SEARCH_URL", "").strip()


def _positive_ok(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0


def _valid_row(row):
    if not isinstance(row, dict):
        return False
    rid = row.get("id")
    if not isinstance(rid, str) or not rid.strip():
        return False
    title = row.get("title")
    if not isinstance(title, str) or not title.strip():
        return False
    return bool(c.link(row.get("url")))


def _error_category(err):
    if isinstance(err, BaseException):
        return type(err).__name__
    text = " ".join(str(err).split())[:80]
    return text or "error"


def _load_state(path):
    if not path.exists():
        return {}
    try:
        db = c.load(path)
    except Exception as exc:
        raise LocalCollectError(
            "corrupted private state; refusing to overwrite"
        ) from exc
    if not isinstance(db, dict):
        raise LocalCollectError("corrupted private state; refusing to overwrite")
    for key, value in db.items():
        if isinstance(key, str) and key.startswith("_"):
            continue
        if not isinstance(value, dict):
            raise LocalCollectError("corrupted private state; refusing to overwrite")
        if "rows" in value and not isinstance(value["rows"], list):
            raise LocalCollectError("corrupted private state; refusing to overwrite")
    return db


def _load_snapshot(path):
    if not path.exists():
        return None
    try:
        snap = c.load(path)
    except Exception as exc:
        raise LocalCollectError(
            "corrupted public snapshot; refusing to overwrite"
        ) from exc
    if not isinstance(snap, dict):
        raise LocalCollectError("corrupted public snapshot; refusing to overwrite")
    return snap


def _parse_iso(value):
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = dt.datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except Exception:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    return parsed.timestamp()


def _source_oks(db, feeds):
    oks = {}
    for spec in feeds:
        name = spec[0]
        state = db.get(name)
        if isinstance(state, dict) and _positive_ok(state.get("ok")):
            oks[name] = state["ok"]
    return oks


def _aggregate(db, feeds):
    all_rows = []
    errors = []
    oks = []
    untrusted = False
    for spec in feeds:
        name = spec[0]
        state = db.get(name)
        if not isinstance(state, dict):
            continue
        raw_rows = state.get("rows", [])
        rows = (
            [r for r in raw_rows if _valid_row(r)] if isinstance(raw_rows, list) else []
        )
        if state.get("error") and not _is_unconfigured_search(spec):
            errors.append(name)
        if rows:
            all_rows.extend(rows)
            ok = state.get("ok", 0)
            if _positive_ok(ok):
                oks.append(ok)
            else:
                untrusted = True
    dedup = {}
    for row in all_rows:
        dedup[row["id"]] = row
    return list(dedup.values()), errors, oks, untrusted


def _cache_complete(db, feeds):
    for spec in feeds:
        if _is_unconfigured_search(spec):
            continue
        state = db.get(spec[0])
        if not isinstance(state, dict):
            return False
        rows = state.get("rows", [])
        valid = [r for r in rows if _valid_row(r)] if isinstance(rows, list) else []
        if not valid or not _positive_ok(state.get("ok")):
            return False
    return True


def _status(errors, feeds):
    if not errors:
        return "ok"
    active = [spec[0] for spec in feeds if not _is_unconfigured_search(spec)]
    failed = [name for name in active if name in errors]
    if active and len(failed) >= len(active):
        return "failed"
    return "partial"


def _safe_pull(spec):
    name = spec[0]
    try:
        result = c.pull(spec)
        if not isinstance(result, (tuple, list)) or len(result) < 3:
            return name, [], "invalid_result"
        rows, err = result[1], result[2]
    except Exception as exc:
        return name, [], _error_category(exc)
    if err:
        return name, [], _error_category(err)
    if rows is None:
        rows = []
    if not isinstance(rows, list):
        return name, [], "invalid_rows"
    valid = [dict(row) for row in rows if _valid_row(row)]
    if valid:
        return name, valid, ""
    if not rows and _is_unconfigured_search(spec):
        return name, [], None
    return name, [], "empty"


def _merge_success(db, name, now, rows):
    last = db.get(name) if isinstance(db.get(name), dict) else {}
    cache = {}
    previous_rows = last.get("rows", [])
    if isinstance(previous_rows, list):
        for old in previous_rows:
            if _valid_row(old):
                cache[old["id"]] = old
    merged = []
    for row in rows:
        item = dict(row)
        old = cache.get(item["id"])
        if (
            old
            and old.get("title") == item.get("title")
            and old.get("body") == item.get("body")
            and old.get("excerpt") == item.get("excerpt")
        ):
            for key in INHERIT_FIELDS:
                if key in old:
                    item[key] = old[key]
        merged.append(item)
    return {"rows": merged, "error": "", "time": now, "ok": now, "fail": 0}


def _merge_failure(db, name, now, err):
    last = db.get(name) if isinstance(db.get(name), dict) else {}
    rows = last.get("rows", [])
    if not isinstance(rows, list):
        rows = []
    fail = last.get("fail", 0)
    if not isinstance(fail, int) or isinstance(fail, bool) or fail < 0:
        fail = 0
    ok = last.get("ok", 0)
    if not _positive_ok(ok):
        ok = 0
    return {"rows": rows, "error": err, "time": now, "ok": ok, "fail": fail + 1}


def _write_public_snapshot(path, data, public=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(
        prefix=".current.", suffix=".tmp", dir=str(path.parent)
    )
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(data, handle, ensure_ascii=False)
            handle.flush()
            os.fsync(handle.fileno())
            if public:
                os.fchmod(handle.fileno(), 0o644)
        os.replace(tmp, path)
    except Exception:
        try:
            tmp.unlink()
        except FileNotFoundError:
            pass
        raise


def _fresh_now():
    try:
        if c.now != _IMPORT_C_NOW:
            return int(c.now)
    except Exception:
        pass
    return int(time.time())


def _save_state(path, db):
    try:
        c.save(path, db)
    except Exception as exc:
        raise LocalCollectError("private state save failed") from exc


def _run_locked(refresh=False, tick=False, public=False):
    now = _fresh_now()
    state_path = c.root / "sources.json"
    pending = c.root / "pending"
    snap_path = c.feed / "current.json"
    db = _load_state(state_path)
    feeds = list(c.feeds)
    slot = c.collection_slot(now)
    due = bool(tick) and bool(slot) and db.get("_collect_slot") != slot
    manual = bool(refresh)
    pending_exists = pending.exists()
    do_pull = manual or due

    if not do_pull and not pending_exists:
        existing = None
        if snap_path.exists():
            try:
                existing = _load_snapshot(snap_path)
            except LocalCollectError:
                existing = None
        return existing, {"status": "noop", "errors": []}

    if due:
        db["_collect_slot"] = slot
    prior_oks = _source_oks(db, feeds)
    previous_max_ok = max(prior_oks.values(), default=0)
    new_success = []
    new_failed = []

    if do_pull:
        with c.cf.ThreadPoolExecutor(6) as pool:
            results = list(pool.map(_safe_pull, feeds))
        for spec, (name, rows, err) in zip(feeds, results):
            if err is None:
                state = db.get(name)
                if isinstance(state, dict) and state.get("error"):
                    state = dict(state)
                    state["error"] = ""
                    db[name] = state
                continue
            if err:
                db[name] = _merge_failure(db, name, now, err)
                new_failed.append(name)
            else:
                db[name] = _merge_success(db, name, now, rows)
                new_success.append(name)

    existing = _load_snapshot(snap_path)
    rows, errors, oks, untrusted = _aggregate(db, feeds)
    status = _status(errors, feeds)
    attempt_all_failed = bool(do_pull) and not new_success and bool(new_failed)

    if not rows:
        if do_pull:
            _save_state(state_path, db)
        result_status = status if do_pull else ("failed" if pending_exists else "ok")
        return existing, {"status": result_status, "errors": errors}

    if untrusted:
        if do_pull:
            _save_state(state_path, db)
        raise LocalCollectError(
            "untrusted cache timestamp; refusing to overwrite snapshot"
        )

    complete = _cache_complete(db, feeds)
    if attempt_all_failed and not complete:
        if do_pull:
            _save_state(state_path, db)
        return existing, {"status": "failed", "errors": errors}

    updated_ts = max(oks)
    current_oks = _source_oks(db, feeds)
    for name, old_ok in prior_oks.items():
        if current_oks.get(name, 0) < old_ok:
            raise LocalCollectError("time regression; refusing to overwrite snapshot")
    if updated_ts < previous_max_ok:
        raise LocalCollectError("time regression; refusing to overwrite snapshot")
    if existing is not None:
        old_ts = _parse_iso(existing.get("updatedAt"))
        if old_ts is not None and updated_ts < old_ts:
            raise LocalCollectError("time regression; refusing to overwrite snapshot")

    updated_at = c.stamp(updated_ts)
    items = [{k: v for k, v in row.items() if k in PUBLIC_FIELDS} for row in rows]
    snap = {"updatedAt": updated_at, "errors": errors, "items": items}

    c.feed.mkdir(parents=True, exist_ok=True)
    pending.touch(exist_ok=True)
    _save_state(state_path, db)
    try:
        _write_public_snapshot(snap_path, snap, public=public)
    except Exception as exc:
        raise LocalCollectError("snapshot publish failed") from exc
    if public:
        try:
            os.chmod(c.feed, 0o755)
        except Exception as exc:
            raise LocalCollectError("public feed permission update failed") from exc
    pending.unlink(missing_ok=True)
    return snap, {"status": status, "errors": errors}


def _run_local(refresh=False, tick=False, public_feed=None):
    public = _public_enabled(public_feed)
    if public:
        _validate_public_target(list(c.feeds))
    c.root.mkdir(parents=True, exist_ok=True)
    lock_path = c.root / "lock"
    with lock_path.open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            if public:
                _validate_public_target(list(c.feeds))
            return _run_locked(refresh=refresh, tick=tick, public=public)
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


def run_local(refresh=False, tick=False, public_feed=None):
    snap, _ = _run_local(refresh=refresh, tick=tick, public_feed=public_feed)
    return snap


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    if "--refresh" in args:
        refresh, tick = True, False
    elif "--tick" in args:
        refresh, tick = False, True
    else:
        print(
            "usage: collect_local.py --refresh | --tick [--public-feed]",
            file=sys.stderr,
        )
        return 2
    public_feed = True if "--public-feed" in args else None
    try:
        _, outcome = _run_local(refresh=refresh, tick=tick, public_feed=public_feed)
    except LocalCollectError as exc:
        print(f"collect_local: {exc}", file=sys.stderr)
        return 1
    status = outcome.get("status")
    errors = outcome.get("errors", [])
    if status == "failed":
        names = ", ".join(errors) if errors else "no data"
        print(f"collect_local: all sources failed: {names}", file=sys.stderr)
        return 1
    if status == "partial":
        print(f"collect_local: partial failure: {', '.join(errors)}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
