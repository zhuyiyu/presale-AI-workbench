"""Local-only news collector: reuses collect.py parsing/validation without SSH or remote delivery.
Run: WB_NEWS_STATE_DIR=./news-feed python3 plugins/news-reader/collect_local.py --refresh
"""

import datetime as dt
import hashlib
import json
import math
import os
import stat
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import collect as c
import file_lock

_IMPORT_C_NOW = c.now
PENDING_VERSION = 1
MIN_TRUSTED_TS = 1577836800  # 2020-01-01T00:00:00Z
MAX_TRUSTED_TS = 4102444800  # 2100-01-01T00:00:00Z
CONTENT_FIELDS = ("title", "url", "excerpt", "body")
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


def _owned_by_current_user(st):
    geteuid = getattr(os, "geteuid", None)
    if geteuid is None:
        return True
    return st.st_uid == geteuid()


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
        if not _owned_by_current_user(st):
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
    if not _owned_by_current_user(st):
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
        if not _owned_by_current_user(est):
            raise LocalCollectError("public feed snapshot is not owned by collector")


def _is_unconfigured_search(spec):
    return spec[0] == "主动搜索" and not os.environ.get("WB_SEARCH_URL", "").strip()


def _positive_ok(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0


def _trusted_ts(value):
    if not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value):
        return False
    if value < MIN_TRUSTED_TS or value >= MAX_TRUSTED_TS:
        return False
    try:
        c.stamp(value)
    except Exception:  # noqa: BLE001
        return False
    return True


def _json_bytes(data):
    return json.dumps(data, ensure_ascii=False).encode("utf-8")


def _sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def _file_digest(path):
    return {"exists": True, "sha256": _sha256_bytes(path.read_bytes())} if path.exists() else {"exists": False, "sha256": None}


def _atomic_write_bytes(path, data, mode=0o600, prefix=".tmp."):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=prefix, suffix=".tmp", dir=str(path.parent))
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
            if mode != 0o600:
                fchmod = getattr(os, "fchmod", None)
                if fchmod is not None:
                    fchmod(handle.fileno(), mode)
                else:
                    os.chmod(tmp, mode)
        os.replace(tmp, path)
    except Exception:
        try:
            tmp.unlink()
        except FileNotFoundError:
            pass
        raise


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
    items = snap.get("items")
    if items is not None and not isinstance(items, list):
        raise LocalCollectError("corrupted public snapshot; refusing to overwrite")
    return snap


def _parse_iso(value):
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = dt.datetime.fromisoformat(value.strip().replace("Z", "+00:00"))  # noqa: FURB162
    except Exception:  # noqa: BLE001
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)  # noqa: UP017
    return parsed.timestamp()


def _validate_preflight(now, db, existing, feeds, public=False):
    if not _trusted_ts(now):
        raise LocalCollectError("untrusted system clock; refusing to run")
    if public and isinstance(db.get("主动搜索"), dict) and db["主动搜索"].get("rows"):
        raise LocalCollectError("public feed refused: historical private search data present")
    if existing is not None:
        old_ts = _parse_iso(existing.get("updatedAt"))
        if old_ts is None or not _trusted_ts(old_ts):
            raise LocalCollectError("untrusted snapshot timestamp; refusing to overwrite")
        if now < old_ts:
            raise LocalCollectError("time regression; refusing to overwrite snapshot")
        if any(not isinstance(x, dict) or not isinstance(x.get("id"), str) or not x["id"].strip() for x in existing.get("items", [])):
            raise LocalCollectError("corrupted public snapshot; refusing to overwrite")
    for spec in feeds:
        name = spec[0]
        if name not in db:
            continue
        state = db[name]
        if not isinstance(state, dict):
            raise LocalCollectError("corrupted private state; refusing to overwrite")
        raw_rows = state.get("rows", [])
        if not isinstance(raw_rows, list) or any(not _valid_row(r) for r in raw_rows):
            raise LocalCollectError("corrupted private state row; refusing to overwrite")
        fail = state.get("fail", 0)
        if not isinstance(fail, int) or isinstance(fail, bool) or fail < 0:
            raise LocalCollectError("corrupted private state; refusing to overwrite")
        ok, attempt = state.get("ok", 0), state.get("time", 0)
        if any(not isinstance(v, (int, float)) or isinstance(v, bool) or not math.isfinite(v) or v < 0 for v in (ok, attempt)):
            raise LocalCollectError("untrusted cache timestamp; refusing to overwrite snapshot")
        if ok > 0:
            if not _trusted_ts(ok) or not _trusted_ts(attempt) or ok > attempt:
                raise LocalCollectError("untrusted cache timestamp; refusing to overwrite snapshot")
            if now < ok:
                raise LocalCollectError("time regression; refusing to overwrite snapshot")
        if (raw_rows or attempt > 0) and (not _trusted_ts(attempt) or attempt > now):
            raise LocalCollectError("untrusted cache timestamp; refusing to overwrite snapshot")


def _same_public_content(old_item, new_item):
    return all(old_item.get(f) == new_item.get(f) for f in CONTENT_FIELDS if f in old_item)


def _old_public_contributions(existing, old_db, feeds):
    feed_names = {spec[0] for spec in feeds}
    contrib = {spec[0]: {} for spec in feeds}
    unattributed = {}
    if existing is None:
        return contrib, unattributed
    pub_map = old_db.get("_published_sources")
    id_to_pub_src = {}
    if isinstance(pub_map, dict):
        for src, ids in pub_map.items():
            if src in feed_names and isinstance(ids, list):
                for rid in ids:
                    if isinstance(rid, str):
                        id_to_pub_src[rid] = src
    cache_owners = {}
    for spec in feeds:
        name = spec[0]
        state = old_db.get(name)
        if isinstance(state, dict) and isinstance(state.get("rows"), list):
            for row in state["rows"]:
                if _valid_row(row):
                    cache_owners[row["id"]] = name
    search_names = [spec[0] for spec in feeds if spec[0] == "主动搜索"]
    for item in existing.get("items", []):
        rid = item["id"]
        src = item.get("source")
        if isinstance(src, str) and src in feed_names:
            contrib[src][rid] = item
        elif rid in id_to_pub_src:
            contrib[id_to_pub_src[rid]][rid] = item
        elif item.get("channel") == "搜索" and len(search_names) == 1:
            # Legacy snapshots lack _published_sources and search rows carry the
            # site domain as source (collect.py:167), so rebuild ownership from
            # the channel marker against the configured search source.
            contrib[search_names[0]][rid] = item
        elif item.get("channel") == "搜索":
            unattributed[rid] = item
        elif isinstance(src, str) and src.strip():
            continue
        elif rid in cache_owners:
            contrib[cache_owners[rid]][rid] = item
        else:
            unattributed[rid] = item
    return contrib, unattributed


def _source_oks(db, feeds):
    oks = {}
    for spec in feeds:
        name = spec[0]
        state = db.get(name)
        if isinstance(state, dict) and _positive_ok(state.get("ok")):
            oks[name] = state["ok"]
    return oks


def _aggregate(db, feeds):
    all_pairs = []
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
            ok = state.get("ok", 0)
            if _trusted_ts(ok):
                oks.append(ok)
            else:
                untrusted = True
            for row in rows:
                all_pairs.append((name, row))
    dedup = {}
    owners = {}
    for name, row in all_pairs:
        rid = row["id"]
        dedup[rid] = row
        owners[rid] = name
    contrib_ids = {}
    contrib_oks = []
    contrib_untrusted = False
    for rid, owner in owners.items():
        contrib_ids.setdefault(owner, []).append(rid)
    for owner in contrib_ids:
        ok = db[owner].get("ok", 0)
        if _trusted_ts(ok):
            contrib_oks.append(ok)
        else:
            contrib_untrusted = True
    return list(dedup.values()), errors, contrib_oks, untrusted or contrib_untrusted, contrib_ids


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
    except Exception as exc:  # noqa: BLE001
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
    if ok != 0 and not _trusted_ts(ok):
        raise LocalCollectError(
            "untrusted cache timestamp; refusing to overwrite snapshot"
        )
    return {"rows": rows, "error": err, "time": now, "ok": ok, "fail": fail + 1}


def _write_public_snapshot(path, data, public=False):
    _write_snapshot_bytes(path, _json_bytes(data), public=public)


def _write_snapshot_bytes(path, data_bytes, public=False):
    if not path.parent.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        os.chmod(path.parent, 0o700)
    mode = 0o644 if public else 0o600
    _atomic_write_bytes(path, data_bytes, mode=mode, prefix=".current.")


def _fresh_now():
    try:
        if c.now != _IMPORT_C_NOW:
            return int(c.now)
    except Exception:  # noqa: BLE001, S110
        pass
    return int(time.time())


def _save_state(path, db):
    _save_state_bytes(path, _json_bytes(db))


def _save_state_bytes(path, data_bytes):
    try:
        _atomic_write_bytes(path, data_bytes, mode=0o600, prefix=".sources.")
    except Exception as exc:
        raise LocalCollectError("private state save failed") from exc


def _feeds_signature(feeds):
    return [list(spec) for spec in feeds]


def _valid_digest_desc(desc):
    return (
        isinstance(desc, dict) and isinstance(desc.get("exists"), bool)
        and ((desc["exists"] and isinstance(desc.get("sha256"), str) and bool(desc["sha256"]))
             or (not desc["exists"] and desc.get("sha256") is None))
    )


def _build_pending_record(
    feeds, public, now, status, errors, prev_state, prev_snap,
    target_state, target_snap, contrib_ids, first_failures,
):
    target_state_bytes = _json_bytes(target_state)
    target_snap_bytes = _json_bytes(target_snap)
    rec = {
        "version": PENDING_VERSION, "feeds": _feeds_signature(feeds), "public": bool(public),
        "searchConfigured": bool(os.environ.get("WB_SEARCH_URL", "").strip()),
        "createdAt": now, "status": status, "errors": list(errors),
        "prevState": prev_state, "prevSnapshot": prev_snap,
        "targetStateSha256": _sha256_bytes(target_state_bytes),
        "targetSnapshotSha256": _sha256_bytes(target_snap_bytes),
        "sourceContrib": contrib_ids, "firstFailures": list(first_failures),
        "targetState": target_state, "targetSnapshot": target_snap,
    }
    return rec, target_state_bytes, target_snap_bytes


def _validate_pending_record(rec, now, feeds, public):
    if not isinstance(rec, dict) or rec.get("version") != PENDING_VERSION:
        raise LocalCollectError("corrupted pending record; refusing to overwrite")
    if rec.get("feeds") != _feeds_signature(feeds):
        raise LocalCollectError("pending config mismatch; refusing to overwrite")
    if not isinstance(rec.get("public"), bool) or rec["public"] != bool(public):
        raise LocalCollectError("pending mode mismatch; refusing to overwrite")
    if not isinstance(rec.get("searchConfigured"), bool):
        raise LocalCollectError("corrupted pending record; refusing to overwrite")
    if public and rec["searchConfigured"]:
        raise LocalCollectError("public feed refused: private search in pending record")
    created = rec.get("createdAt")
    if not _trusted_ts(created):
        raise LocalCollectError("untrusted pending timestamp; refusing to overwrite")
    if now < created:
        raise LocalCollectError("time regression; refusing to overwrite snapshot")
    status, errors = rec.get("status"), rec.get("errors")
    if status not in ("ok", "partial", "failed") or not isinstance(errors, list) or any(not isinstance(e, str) for e in errors):
        raise LocalCollectError("corrupted pending record; refusing to overwrite")
    if not _valid_digest_desc(rec.get("prevState")) or not _valid_digest_desc(rec.get("prevSnapshot")):
        raise LocalCollectError("corrupted pending record; refusing to overwrite")
    target_state, target_snap = rec.get("targetState"), rec.get("targetSnapshot")
    if not isinstance(target_state, dict) or not isinstance(target_snap, dict):
        raise LocalCollectError("corrupted pending record; refusing to overwrite")
    _validate_preflight(now, target_state, target_snap, feeds, public=public)
    items = target_snap.get("items")
    if not isinstance(items, list) or not items or target_snap.get("errors") != errors:
        raise LocalCollectError("corrupted pending record; refusing to overwrite")
    for item in items:
        if not _valid_row(item) or not (set(item) <= PUBLIC_FIELDS):
            raise LocalCollectError("corrupted pending record; refusing to overwrite")
        if public and item.get("source") == "主动搜索":
            raise LocalCollectError("public feed refused: historical private search data present")
    snap_ts = _parse_iso(target_snap.get("updatedAt"))
    if snap_ts is None or not _trusted_ts(snap_ts) or snap_ts > created:
        raise LocalCollectError("untrusted pending timestamp; refusing to overwrite")
    contrib = rec.get("sourceContrib")
    if not isinstance(contrib, dict) or not contrib or not isinstance(rec.get("firstFailures"), list):
        raise LocalCollectError("corrupted pending record; refusing to overwrite")
    if public and "主动搜索" in contrib:
        raise LocalCollectError("public feed refused: historical private search data present")
    feed_names = {spec[0] for spec in feeds}
    contrib_oks = []
    for src, ids in contrib.items():
        if src not in feed_names or not isinstance(ids, list) or not ids:
            raise LocalCollectError("corrupted pending record; refusing to overwrite")
        st = target_state.get(src)
        if not isinstance(st, dict) or not _trusted_ts(st.get("ok", 0)):
            raise LocalCollectError("untrusted pending timestamp; refusing to overwrite")
        contrib_oks.append(st["ok"])
    if snap_ts != max(contrib_oks):
        raise LocalCollectError("untrusted pending timestamp; refusing to overwrite")
    target_state_bytes, target_snap_bytes = _json_bytes(target_state), _json_bytes(target_snap)
    if _sha256_bytes(target_state_bytes) != rec.get("targetStateSha256") or _sha256_bytes(target_snap_bytes) != rec.get("targetSnapshotSha256"):
        raise LocalCollectError("corrupted pending record; refusing to overwrite")
    return target_state_bytes, target_snap_bytes


def _convert_legacy_pending(now, state_path, snap_path, pending_path, feeds, public):
    old_db, existing = _load_state(state_path), _load_snapshot(snap_path)
    _validate_preflight(now, old_db, existing, feeds, public=public)
    rows, errors, oks, untrusted, contrib_ids = _aggregate(old_db, feeds)
    if not rows or untrusted or not oks:
        raise LocalCollectError("corrupted or ambiguous legacy pending marker; refusing to overwrite")
    items = [{k: v for k, v in row.items() if k in PUBLIC_FIELDS} for row in rows]
    old_contrib, unattributed = _old_public_contributions(existing, old_db, feeds)
    cand_by_id = {item["id"]: item for item in items}
    for spec in feeds:
        name, state = spec[0], old_db.get(spec[0])
        if isinstance(state, dict) and not state.get("error") and _trusted_ts(state.get("ok", 0)):
            continue
        for rid, old_item in old_contrib.get(name, {}).items():
            if rid not in cand_by_id or not _same_public_content(old_item, cand_by_id[rid]):
                raise LocalCollectError("corrupted or ambiguous legacy pending marker; refusing to overwrite")
    if unattributed and errors:
        raise LocalCollectError("corrupted or ambiguous legacy pending marker; refusing to overwrite")
    updated_ts = max(oks)
    old_ts = _parse_iso(existing.get("updatedAt")) if existing is not None else None
    if old_ts is not None and updated_ts < old_ts:
        raise LocalCollectError("time regression; refusing to overwrite snapshot")
    if not _trusted_ts(updated_ts) or updated_ts > now:
        raise LocalCollectError("untrusted cache timestamp; refusing to overwrite snapshot")
    if public and "主动搜索" in contrib_ids:
        raise LocalCollectError("public feed refused: historical private search data present")
    target_snap = {"updatedAt": c.stamp(updated_ts), "errors": errors, "items": items}
    rec, _, _ = _build_pending_record(
        feeds, public, now, _status(errors, feeds), errors, _file_digest(state_path),
        _file_digest(snap_path), old_db, target_snap, contrib_ids, [n for n in errors if not old_contrib.get(n)],
    )
    try:
        _atomic_write_bytes(pending_path, _json_bytes(rec), mode=0o600, prefix=".pending.")
    except Exception as exc:
        raise LocalCollectError("pending record write failed") from exc
    return rec


def _finalize_publish(snap_path, pending_path, snap_bytes, public, write_snap=True):
    if write_snap:
        try:
            _write_snapshot_bytes(snap_path, snap_bytes, public=public)
        except Exception as exc:
            raise LocalCollectError("snapshot publish failed") from exc
    if public:
        try:
            os.chmod(c.feed, 0o755)
        except Exception as exc:
            raise LocalCollectError("public feed permission update failed") from exc
    try:
        pending_path.unlink(missing_ok=True)
    except Exception as exc:
        raise LocalCollectError("pending cleanup failed") from exc


def _recover_pending(pending_path, state_path, snap_path, now, feeds, public):
    if pending_path.is_symlink():
        raise LocalCollectError("pending record must not be a symlink")
    try:
        raw = pending_path.read_bytes()
    except Exception as exc:
        raise LocalCollectError("corrupted pending record; refusing to overwrite") from exc
    if raw == b"":
        rec = _convert_legacy_pending(now, state_path, snap_path, pending_path, feeds, public)
    else:
        try:
            rec = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise LocalCollectError("corrupted pending record; refusing to overwrite") from exc
    target_state_bytes, target_snap_bytes = _validate_pending_record(rec, now, feeds, public)
    cur_state = _file_digest(state_path)
    cur_snap = _file_digest(snap_path)
    state_is_target = cur_state["exists"] and cur_state["sha256"] == rec["targetStateSha256"]
    snap_is_target = cur_snap["exists"] and cur_snap["sha256"] == rec["targetSnapshotSha256"]
    state_is_prev = cur_state == rec["prevState"]
    snap_is_prev = cur_snap == rec["prevSnapshot"]
    if state_is_target and snap_is_target:
        _finalize_publish(snap_path, pending_path, target_snap_bytes, public, write_snap=False)
    elif state_is_target and snap_is_prev:
        _finalize_publish(snap_path, pending_path, target_snap_bytes, public, write_snap=True)
    elif state_is_prev and snap_is_prev:
        _save_state_bytes(state_path, target_state_bytes)
        _finalize_publish(snap_path, pending_path, target_snap_bytes, public, write_snap=True)
    else:
        raise LocalCollectError("unexpected state during pending recovery; refusing to overwrite")
    return rec["targetSnapshot"], {"status": rec["status"], "errors": list(rec["errors"])}


def _run_locked(refresh=False, tick=False, public=False):
    now = _fresh_now()
    if not _trusted_ts(now):
        raise LocalCollectError("untrusted system clock; refusing to run")
    state_path = c.root / "sources.json"
    pending = c.root / "pending"
    snap_path = c.feed / "current.json"
    feeds = list(c.feeds)
    if pending.exists() or pending.is_symlink():
        return _recover_pending(pending, state_path, snap_path, now, feeds, public)

    prev_state = _file_digest(state_path)
    prev_snap = _file_digest(snap_path)
    old_db = _load_state(state_path)
    existing = _load_snapshot(snap_path)
    _validate_preflight(now, old_db, existing, feeds, public=public)
    slot = c.collection_slot(now)
    due = bool(tick) and bool(slot) and old_db.get("_collect_slot") != slot
    manual = bool(refresh)
    do_pull = manual or due

    if not do_pull:
        return existing, {"status": "noop", "errors": []}

    old_contrib, unattributed = _old_public_contributions(existing, old_db, feeds)
    db = dict(old_db)
    if due:
        db["_collect_slot"] = slot
    prior_oks = _source_oks(db, feeds)
    previous_max_ok = max(prior_oks.values(), default=0)
    new_success = []
    new_failed = []
    skipped = []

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
                skipped.append(name)
                continue
            if err:
                db[name] = _merge_failure(db, name, now, err)
                new_failed.append(name)
            else:
                db[name] = _merge_success(db, name, now, rows)
                new_success.append(name)

    rows, errors, oks, untrusted, contrib_ids = _aggregate(db, feeds)
    status = _status(errors, feeds)
    attempt_all_failed = bool(do_pull) and not new_success and bool(new_failed)

    if not rows:
        if do_pull:
            _save_state(state_path, db)
        return existing, {"status": status, "errors": errors}

    if untrusted:
        if attempt_all_failed and all(isinstance(old_db.get(s[0]), dict) and old_db[s[0]].get("rows") and old_db[s[0]].get("ok", 0) == 0 for s in feeds if not _is_unconfigured_search(s)):
            _save_state(state_path, db)
        raise LocalCollectError("untrusted cache timestamp; refusing to overwrite snapshot")

    items = [{k: v for k, v in row.items() if k in PUBLIC_FIELDS} for row in rows]
    cand_by_id = {item["id"]: item for item in items}
    preserved_sources = [name for name in new_failed + skipped]
    missing_only_absent, coverage_failed = True, False
    for name in preserved_sources:
        expected = old_contrib.get(name, {})
        if not expected:
            continue
        had_entry = name in old_db
        kept_rows = db.get(name, {}).get("rows", []) if isinstance(db.get(name), dict) else []
        kept_by_id = {r["id"]: r for r in kept_rows if _valid_row(r)}
        for rid, old_item in expected.items():
            cand, kept = cand_by_id.get(rid), kept_by_id.get(rid)
            if cand is None or kept is None or not _same_public_content(old_item, cand) or not _same_public_content(old_item, kept):
                coverage_failed = True
                if had_entry:
                    missing_only_absent = False
    if unattributed and preserved_sources:
        for rid, old_item in unattributed.items():
            if rid not in cand_by_id or not _same_public_content(old_item, cand_by_id[rid]):
                coverage_failed, missing_only_absent = True, False

    if coverage_failed:
        if attempt_all_failed and missing_only_absent:
            _save_state(state_path, db)
            return existing, {"status": "failed", "errors": errors}
        raise LocalCollectError("incomplete cache coverage; refusing to overwrite snapshot")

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
    if not _trusted_ts(updated_ts) or updated_ts > now:
        raise LocalCollectError(
            "untrusted cache timestamp; refusing to overwrite snapshot"
        )
    if public and "主动搜索" in contrib_ids:
        raise LocalCollectError(
            "public feed refused: historical private search data present"
        )

    updated_at = c.stamp(updated_ts)
    snap = {"updatedAt": updated_at, "errors": errors, "items": items}
    db["_published_sources"] = contrib_ids
    first_failures = [n for n in new_failed if not old_contrib.get(n) and not prior_oks.get(n)]
    pending_rec, target_state_bytes, target_snap_bytes = _build_pending_record(
        feeds, public, now, status, errors, prev_state, prev_snap,
        db, snap, contrib_ids, first_failures,
    )

    try:
        _atomic_write_bytes(pending, _json_bytes(pending_rec), mode=0o600, prefix=".pending.")
    except Exception as exc:
        raise LocalCollectError("pending record write failed") from exc
    _save_state_bytes(state_path, target_state_bytes)
    _finalize_publish(snap_path, pending, target_snap_bytes, public, write_snap=True)
    return snap, {"status": status, "errors": errors}


def _run_local(refresh=False, tick=False, public_feed=None):
    public = _public_enabled(public_feed)
    if public:
        _validate_public_target(list(c.feeds))
    if not c.root.exists():
        c.root.mkdir(parents=True, exist_ok=True)
        os.chmod(c.root, 0o700)
    lock_path = c.root / "lock"
    lock_fd = os.open(lock_path, os.O_CREAT | os.O_WRONLY, 0o600)
    with os.fdopen(lock_fd, "w", encoding="utf-8") as lock:
        file_lock.acquire_exclusive(lock, blocking=True)
        try:
            if public:
                _validate_public_target(list(c.feeds))
            return _run_locked(refresh=refresh, tick=tick, public=public)
        finally:
            file_lock.release(lock)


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
