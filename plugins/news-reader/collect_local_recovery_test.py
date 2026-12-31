# fmt: off
import datetime as dt
import json
import os
import pathlib
import stat
import sys
import tempfile
import unittest
from contextlib import contextmanager
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import collect as c
import collect_local as local

TZ = dt.timezone(dt.timedelta(hours=8))
FEEDS = [("A", c.A, 15, "https://a.example/feed"), ("B", c.D, 15, "https://b.example/feed")]


def ts(h, m=0, day=23, s=0):
    return int(dt.datetime(2026, 12, day, h, m, s, tzinfo=TZ).timestamp())

def row(name, n, at, title=None, body=None, url=None):
    r = c.item(name, c.A if name == "A" else c.D, title or f"{name}-{n}", url or f"https://example.org/{name.lower()}/{n}", c.stamp(at - 100), f"ex-{n}", body or f"body-{n}")
    assert r is not None; return r

def search_row(n, at):
    r = c.item("example.org", c.A, f"搜索-{n}", f"https://example.org/s/{n}", c.stamp(at - 100), f"ex-{n}", f"body-{n}", ch="搜索")
    assert r is not None; return r

def files_state(root, feed):
    return tuple((p.exists(), p.read_bytes() if p.exists() else None) for p in (root / "sources.json", feed / "current.json", root / "pending"))

@contextmanager
def env(root, feed, feeds, pull_fn, at, public="", search=""):
    with patch.object(c, "root", root), patch.object(c, "feed", feed), patch.object(c, "feeds", feeds), \
         patch.object(c, "pull", side_effect=pull_fn) as pull, patch.object(local.time, "time", return_value=at), \
         patch.dict(os.environ, {"WB_SEARCH_URL": search, "WB_NEWS_PUBLIC_FEED": public}, clear=False):
        yield pull

def fail_replace(target_name):
    real = os.replace
    def wrapped(src, dst, *args, **kwargs):
        if pathlib.Path(dst).name == target_name: raise OSError(f"injected replace failure on {target_name}")
        return real(src, dst, *args, **kwargs)
    return patch.object(local.os, "replace", side_effect=wrapped)

def no_pull(spec):
    raise AssertionError(f"unexpected pull: {spec[0]}")

class LocalRecoveryTest(unittest.TestCase):
    def seed_six(self, root, feed, at, feeds=FEEDS):
        a, b = [row("A", n, at) for n in (1, 2, 3)], [row("B", n, at) for n in (1, 2, 3)]
        cur = {"A": (a, ""), "B": (b, "")}
        with env(root, feed, feeds, lambda s: (s[0], *cur[s[0]]), at): snap = local.run_local(tick=True)
        self.assertEqual(len(snap["items"]), 6); return a, b, cur

    def test_first_partial_publish_failure_recovery_cross_slot_and_manual(self):
        t10, t11 = ts(10), ts(11)
        for mode in ("cross_slot", "manual"):
            with self.subTest(mode=mode), tempfile.TemporaryDirectory() as t:
                root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
                a10, a11, b11 = row("A", 10, t10), row("A", 11, t11), row("B", 11, t11)
                cur = {"A": ([a10], ""), "B": ([], "timeout")}
                with env(root, feed, FEEDS, lambda s: (s[0], *cur[s[0]]), t10), fail_replace("current.json"):  # noqa: B023, SIM117
                    with self.assertRaises(local.LocalCollectError): local.run_local(tick=True)
                self.assertEqual(((root / "sources.json").exists(), (root / "pending").exists(), (feed / "current.json").exists()), (True, True, False))
                st_bytes = (root / "sources.json").read_bytes()
                with env(root, feed, FEEDS, no_pull, t11) as pull:
                    snap = local.run_local(tick=(mode == "cross_slot"), refresh=(mode == "manual")); pull.assert_not_called()
                self.assertEqual(([x["id"] for x in snap["items"]], snap["errors"], snap["updatedAt"]), ([a10["id"]], ["B"], c.stamp(t10)))
                self.assertEqual(((root / "sources.json").read_bytes(), (root / "pending").exists()), (st_bytes, False))
                cur["A"], cur["B"] = ([a11], ""), ([b11], "")
                with env(root, feed, FEEDS, lambda s: (s[0], *cur[s[0]]), t11) as pull:  # noqa: B023
                    snap2 = local.run_local(tick=(mode == "cross_slot"), refresh=(mode == "manual")); self.assertEqual(pull.call_count, 2)
                self.assertEqual(([x["id"] for x in snap2["items"]], snap2["errors"], snap2["updatedAt"]), ([a11["id"], b11["id"]], [], c.stamp(t11)))

    def test_existing_six_partial_replace_failure_all_entry_modes(self):
        t9, t10, t11, t3 = ts(9), ts(10), ts(11), ts(3, day=24)
        cases = [("same_slot", t10, True, False), ("cross_slot", t11, True, False), ("non_slot", t3, True, False), ("manual", t11, False, True)]
        for name, rec_ts, tick, refresh in cases:
            with self.subTest(case=name), tempfile.TemporaryDirectory() as t:
                root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
                _, b9, cur = self.seed_six(root, feed, t9)
                old_snap, a10 = (feed / "current.json").read_bytes(), row("A", 10, t10)
                cur["A"], cur["B"] = ([a10], ""), ([], "timeout")
                with env(root, feed, FEEDS, lambda s: (s[0], *cur[s[0]]), t10), fail_replace("current.json"):  # noqa: B023, SIM117
                    with self.assertRaises(local.LocalCollectError): local.run_local(tick=True)
                self.assertEqual((feed / "current.json").read_bytes(), old_snap)
                before_retry = files_state(root, feed)
                with env(root, feed, FEEDS, no_pull, rec_ts) as pull, fail_replace("current.json"):
                    with self.assertRaises(local.LocalCollectError): local.run_local(tick=tick, refresh=refresh)
                    pull.assert_not_called()
                self.assertEqual(files_state(root, feed), before_retry)
                with env(root, feed, FEEDS, no_pull, rec_ts) as pull:
                    snap = local.run_local(tick=tick, refresh=refresh); pull.assert_not_called()
                self.assertEqual(([x["id"] for x in snap["items"]], snap["errors"], snap["updatedAt"], (root / "pending").exists()), ([a10["id"]] + [x["id"] for x in b9], ["B"], c.stamp(t10), False))
                a11, b11 = row("A", 11, t11), row("B", 11, t11)
                cur["A"], cur["B"] = ([a11], ""), ([b11], "")
                with env(root, feed, FEEDS, lambda s: (s[0], *cur[s[0]]), max(t11, rec_ts)) as pull:  # noqa: B023
                    snap2 = local.run_local(refresh=True); self.assertEqual(pull.call_count, 2)
                self.assertEqual(([x["id"] for x in snap2["items"]], snap2["errors"]), ([a11["id"], b11["id"]], []))

    def test_historical_coverage_adversarial_matrix_and_positives(self):
        t9, t10 = ts(9), ts(10)
        def mutate_cases(b9):
            b99 = row("B", 99, t9)
            return [("empty_obj", lambda db: db["B"]["rows"].__setitem__(1, {}), True),
                    ("del_row", lambda db: db["B"]["rows"].pop(1), True),
                    ("pop_source", lambda db: db.pop("B"), False),
                    ("dup_row", lambda db: db["B"]["rows"].__setitem__(1, dict(b9[0])), True),
                    ("swap_id", lambda db: db["B"]["rows"].__setitem__(2, b99), True)]
        for label, mut, raises_on_double in mutate_cases([row("B", n, t9) for n in (1, 2, 3)]):
            for mode in ("double_fail", "a_ok_b_fail"):
                with self.subTest(case=label, mode=mode), tempfile.TemporaryDirectory() as t:
                    root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
                    _, b9, cur = self.seed_six(root, feed, t9)
                    db = json.loads((root / "sources.json").read_text(encoding="utf-8")); mut(db)
                    (root / "sources.json").write_text(json.dumps(db, ensure_ascii=False), encoding="utf-8")
                    before = files_state(root, feed)
                    cur["A"], cur["B"] = (([], "timeout") if mode == "double_fail" else ([row("A", 10, t10)], "")), ([], "timeout")
                    with env(root, feed, FEEDS, lambda s: (s[0], *cur[s[0]]), t10):  # noqa: B023
                        if mode == "a_ok_b_fail" or raises_on_double:
                            with self.assertRaises(local.LocalCollectError): local.run_local(refresh=True)
                            self.assertEqual(files_state(root, feed), before)
                        else:
                            snap = local.run_local(refresh=True)
                            self.assertEqual(((feed / "current.json").read_bytes(), (root / "pending").exists(), len(snap["items"])), (before[1][1], False, 6))

        rev_feeds = [FEEDS[1], FEEDS[0]]
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            _, b9, cur = self.seed_six(root, feed, t9, feeds=rev_feeds)
            before = files_state(root, feed)
            conflict = dict(b9[0], source="A", title="FORGED", body="FORGED")
            cur["A"], cur["B"] = ([conflict], ""), ([], "timeout")
            with env(root, feed, rev_feeds, lambda s: (s[0], *cur[s[0]]), t10):  # noqa: SIM117
                with self.assertRaises(local.LocalCollectError): local.run_local(refresh=True)
            self.assertEqual(files_state(root, feed), before)
            same, a10 = dict(b9[0], source="A"), row("A", 10, t10)
            cur["A"], cur["B"] = ([same, a10], ""), ([], "timeout")
            with env(root, feed, rev_feeds, lambda s: (s[0], *cur[s[0]]), t10): snap = local.run_local(refresh=True)
            self.assertEqual(([x["id"] for x in snap["items"]], snap["errors"]), ([b9[0]["id"], b9[1]["id"], b9[2]["id"], a10["id"]], ["B"]))

    def test_clock_and_legacy_zero_ok_boundaries(self):
        t10, t11 = ts(10), ts(11)
        for bad_now in (0, 1, 4102444800):
            with self.subTest(empty_bad_now=bad_now), tempfile.TemporaryDirectory() as t:
                root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
                with env(root, feed, FEEDS, no_pull, bad_now) as pull:
                    with self.assertRaises(local.LocalCollectError): local.run_local(refresh=True)
                    pull.assert_not_called()
                self.assertFalse((root / "sources.json").exists() or (feed / "current.json").exists())

        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            _, _, cur = self.seed_six(root, feed, t10)
            base_state, base_snap = (root / "sources.json").read_bytes(), (feed / "current.json").read_bytes()
            cur["A"], cur["B"] = ([row("A", 99, t11)], ""), ([], "timeout")
            for bad_now in (0, 1, t10 - 1, 4102444800):
                with env(root, feed, FEEDS, no_pull, bad_now) as pull:
                    with self.assertRaises(local.LocalCollectError): local.run_local(refresh=True)
                    pull.assert_not_called()
                self.assertEqual(((root / "sources.json").read_bytes(), (feed / "current.json").read_bytes()), (base_state, base_snap))
            for field, val in (("time", 0), ("ok", 1), ("ok", 4102444800), ("ok", t10 + 60), ("time", t11 + 60)):
                db = json.loads(base_state); db["B"][field] = val
                tampered = json.dumps(db, ensure_ascii=False).encode(); (root / "sources.json").write_bytes(tampered)
                with env(root, feed, FEEDS, no_pull, t11) as pull:
                    with self.assertRaises(local.LocalCollectError): local.run_local(refresh=True)
                    pull.assert_not_called()
                self.assertEqual(((root / "sources.json").read_bytes(), (feed / "current.json").read_bytes()), (tampered, base_snap))
            db = json.loads(base_state); db["B"]["ok"] = 0
            zero_b = json.dumps(db, ensure_ascii=False).encode(); (root / "sources.json").write_bytes(zero_b)
            with env(root, feed, FEEDS, lambda s: (s[0], *cur[s[0]]), t11):  # noqa: SIM117
                with self.assertRaises(local.LocalCollectError): local.run_local(refresh=True)
            self.assertEqual(((root / "sources.json").read_bytes(), (feed / "current.json").read_bytes(), (root / "pending").exists()), (zero_b, base_snap, False))

    def test_interruption_points_corrupt_pending_and_legacy_marker(self):
        t9, t10, t11 = ts(9), ts(10), ts(11)
        real_unlink = pathlib.Path.unlink
        def fail_unlink(self_p, *a, **kw):
            if self_p.name == "pending": raise OSError("injected unlink failure")
            return real_unlink(self_p, *a, **kw)
        for stage in ("pending", "sources.json", "current.json", "unlink"):
            with self.subTest(stage=stage), tempfile.TemporaryDirectory() as t:
                root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
                self.seed_six(root, feed, t9)
                old_state, old_snap = (root / "sources.json").read_bytes(), (feed / "current.json").read_bytes()
                a10, b10 = row("A", 10, t10), row("B", 10, t10)
                cur = {"A": ([a10], ""), "B": ([b10], "")}
                fault = patch.object(pathlib.Path, "unlink", fail_unlink) if stage == "unlink" else fail_replace(stage)
                with env(root, feed, FEEDS, lambda s: (s[0], *cur[s[0]]), t10), fault:  # noqa: B023, SIM117
                    with self.assertRaises(local.LocalCollectError): local.run_local(tick=True)
                if stage == "pending":
                    self.assertEqual(((root / "pending").exists(), (root / "sources.json").read_bytes(), (feed / "current.json").read_bytes()), (False, old_state, old_snap))
                    continue
                self.assertTrue((root / "pending").exists())
                if stage == "sources.json": self.assertEqual(((root / "sources.json").read_bytes(), (feed / "current.json").read_bytes()), (old_state, old_snap))
                elif stage == "current.json": self.assertTrue((root / "sources.json").read_bytes() != old_state and (feed / "current.json").read_bytes() == old_snap)
                else: ino_st, ino_sn = os.stat(root / "sources.json").st_ino, os.stat(feed / "current.json").st_ino
                with env(root, feed, FEEDS, no_pull, t11) as pull:
                    snap = local.run_local(tick=True); pull.assert_not_called()
                self.assertEqual(([x["id"] for x in snap["items"]], snap["updatedAt"], (root / "pending").exists()), ([a10["id"], b10["id"]], c.stamp(t10), False))
                if stage == "unlink": self.assertEqual((os.stat(root / "sources.json").st_ino, os.stat(feed / "current.json").st_ino), (ino_st, ino_sn))

        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            _, _, cur = self.seed_six(root, feed, t9)
            cur["A"], cur["B"] = ([row("A", 10, t10)], ""), ([row("B", 10, t10)], "")
            with env(root, feed, FEEDS, lambda s: (s[0], *cur[s[0]]), t10), fail_replace("current.json"):  # noqa: SIM117
                with self.assertRaises(local.LocalCollectError): local.run_local(tick=True)
            before_mode = files_state(root, feed)
            with env(root, feed, FEEDS, no_pull, t11, public="1") as pull:
                with self.assertRaises(local.LocalCollectError): local.run_local(tick=True)
                pull.assert_not_called()
            with env(root, feed, [FEEDS[0]], no_pull, t11) as pull:
                with self.assertRaises(local.LocalCollectError): local.run_local(tick=True)
                pull.assert_not_called()
            self.assertEqual(files_state(root, feed), before_mode)
            (root / "pending").write_bytes(b"{bad")
            before = files_state(root, feed)
            with env(root, feed, FEEDS, no_pull, t10) as pull:
                with self.assertRaises(local.LocalCollectError): local.run_local(refresh=True)
                pull.assert_not_called()
            self.assertEqual(files_state(root, feed), before)
            (root / "pending").write_bytes(b"")
            with env(root, feed, FEEDS, no_pull, t10) as pull:
                snap = local.run_local(tick=True); pull.assert_not_called()
            self.assertEqual((len(snap["items"]), (root / "pending").exists()), (2, False))

    def test_historical_private_search_and_mode_switch_refused_in_public_mode(self):
        t9, t10 = ts(9), ts(10)
        feeds = [FEEDS[0], ("主动搜索", c.A, 480, "")]
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            a9, s9 = row("A", 9, t9), row("主动搜索", 1, t9)
            cur = {"A": ([a9], ""), "主动搜索": ([s9], "")}
            with env(root, feed, feeds, lambda s: (s[0], *cur[s[0]]), t9, search="https://private.example/search"):
                snap = local.run_local(refresh=True)
            self.assertEqual([x["id"] for x in snap["items"]], [a9["id"], s9["id"]])
            before = files_state(root, feed)
            with env(root, feed, feeds, no_pull, t10, public="1", search="") as pull:
                with self.assertRaises(local.LocalCollectError): local.run_local(refresh=True)
                pull.assert_not_called()
            self.assertEqual((files_state(root, feed), stat.S_IMODE(os.stat(feed).st_mode)), (before, 0o700))

    def test_legacy_search_cache_kept_when_search_skipped_and_refuses_on_shrink(self):
        t10, t11 = ts(10), ts(11)
        feeds = [FEEDS[0], ("主动搜索", c.A, 480, "")]
        def legacy_state(rows_map):
            return {name: {"rows": rows, "error": "", "time": t10, "ok": t10, "fail": 0} for name, rows in rows_map.items()}
        legacy_rows = {"A": [row("A", n, t10) for n in (1, 2, 3)], "主动搜索": [search_row(n, t10) for n in (1, 2, 3)]}
        legacy_snap = {"updatedAt": c.stamp(t10), "errors": [], "items": [
            {k: v for k, v in r.items() if k in local.PUBLIC_FIELDS} for r in legacy_rows["A"] + legacy_rows["主动搜索"]
        ]}
        def write_legacy(dir_root, dir_feed, rows_map):
            dir_root.mkdir(); dir_feed.mkdir()
            (dir_root / "sources.json").write_text(json.dumps(legacy_state(rows_map), ensure_ascii=False), encoding="utf-8")
            (dir_feed / "current.json").write_text(json.dumps(legacy_snap, ensure_ascii=False), encoding="utf-8")
        def fake_pull(spec):
            return spec[0], (legacy_rows["A"] if spec[0] == "A" else []), ""
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            write_legacy(root, feed, legacy_rows)
            with env(root, feed, feeds, fake_pull, t11, search="") as pull:
                snap = local.run_local(tick=True)
            self.assertEqual(pull.call_count, 2)
            self.assertEqual((snap["errors"], [x["id"] for x in snap["items"]]), ([], [x["id"] for x in legacy_snap["items"]]))
            db = json.loads((root / "sources.json").read_text(encoding="utf-8"))
            self.assertEqual([x["id"] for x in db["主动搜索"]["rows"]], [x["id"] for x in legacy_rows["主动搜索"]])
            self.assertEqual(db["_published_sources"]["主动搜索"], [x["id"] for x in legacy_rows["主动搜索"]])

        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            write_legacy(root, feed, {"A": legacy_rows["A"], "主动搜索": [search_row(1, t10), search_row(1, t10), search_row(3, t10)]})
            before = files_state(root, feed)
            with env(root, feed, feeds, fake_pull, t11, search=""):  # noqa: SIM117
                with self.assertRaises(local.LocalCollectError) as ctx:
                    local.run_local(tick=True)
            self.assertIn("coverage", str(ctx.exception))
            self.assertEqual(files_state(root, feed), before)

        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            write_legacy(root, feed, {"A": legacy_rows["A"]})
            before = files_state(root, feed)
            with env(root, feed, feeds, fake_pull, t11, search=""):  # noqa: SIM117
                with self.assertRaises(local.LocalCollectError) as ctx:
                    local.run_local(tick=True)
            self.assertIn("coverage", str(ctx.exception))
            self.assertEqual(files_state(root, feed), before)


if __name__ == "__main__":
    unittest.main()
