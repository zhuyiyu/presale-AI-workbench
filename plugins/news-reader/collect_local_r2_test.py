# fmt: off
import datetime as dt
import json
import os
import pathlib
import sys
import tempfile
import unittest
from contextlib import contextmanager
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import collect as c
import collect_local as local

TZ = dt.timezone(dt.timedelta(hours=8))


def ts(h, m=0, day=23):
    return int(dt.datetime(2026, 12, day, h, m, tzinfo=TZ).timestamp())


def make_row(name, n, at):
    row = c.item(name, c.A, f"{name}-{n}", f"https://example.org/{name.lower()}/{n}", c.stamp(at - 100), f"ex-{n}", f"body-{n}")
    assert row is not None
    return row


@contextmanager
def env(root, feed, feeds, pull_fn, at):
    with patch.object(c, "root", root), patch.object(c, "feed", feed), patch.object(c, "feeds", feeds), \
         patch.object(c, "pull", side_effect=pull_fn) as pull, patch.object(local.time, "time", return_value=at), \
         patch.dict(os.environ, {"WB_SEARCH_URL": "", "WB_NEWS_PUBLIC_FEED": ""}, clear=False):
        yield pull


def call(root, feed, feeds, pull_fn, at, tick=True, refresh=False):
    with env(root, feed, feeds, pull_fn, at):
        return local.run_local(tick=tick, refresh=refresh)


def replace_failer():
    real_replace = os.replace
    def failing_replace(src, dst, *args, **kwargs):
        if pathlib.Path(dst).name == "current.json":
            raise OSError("simulated public replace failure")
        return real_replace(src, dst, *args, **kwargs)
    return patch.object(local.os, "replace", side_effect=failing_replace)


FEEDS = [("A", c.A, 15, "https://a.example/feed"), ("B", c.D, 15, "https://b.example/feed")]


class LocalR2PendingTest(unittest.TestCase):
    def test_pending_republishes_across_slot_and_preserves_files_on_failure(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            feeds = [("A", c.A, 15, "https://a.example/feed")]
            t9, t10, t11 = ts(9), ts(10), ts(11)
            a9, a10, a11 = make_row("A", 9, t9), make_row("A", 10, t10), make_row("A", 11, t11)
            current = {"row": a9}
            def fake_pull(spec):
                return spec[0], [current["row"]], ""
            call(root, feed, feeds, fake_pull, t9)
            old_bytes = (feed / "current.json").read_bytes()
            current["row"] = a10
            with env(root, feed, feeds, fake_pull, t10), replace_failer(), self.assertRaises(local.LocalCollectError):
                local.run_local(tick=True)
            db = json.loads((root / "sources.json").read_text(encoding="utf-8"))
            self.assertEqual(db["A"]["rows"][0]["id"], a10["id"])
            self.assertTrue((root / "pending").exists())
            self.assertEqual((feed / "current.json").read_bytes(), old_bytes)
            state_bytes = (root / "sources.json").read_bytes()
            current["row"] = a11
            with env(root, feed, feeds, lambda spec: (_ for _ in ()).throw(AssertionError("pending must not pull")), t11) as pull, replace_failer():
                with self.assertRaises(local.LocalCollectError): local.run_local(tick=True)
                pull.assert_not_called()
            self.assertEqual(((feed / "current.json").read_bytes(), (root / "sources.json").read_bytes(), (root / "pending").exists()), (old_bytes, state_bytes, True))
            with env(root, feed, feeds, lambda spec: (_ for _ in ()).throw(AssertionError("pending must republish saved batch")), t11) as pull:
                snap = local.run_local(tick=True); pull.assert_not_called()
            self.assertEqual(([x["id"] for x in snap["items"]], snap["updatedAt"]), ([a10["id"]], c.stamp(t10)))
            self.assertFalse((root / "pending").exists()); self.assertEqual(sorted(p.name for p in feed.iterdir()), ["current.json"])
            snap2 = call(root, feed, feeds, fake_pull, t11)
            self.assertEqual([x["id"] for x in snap2["items"]], [a11["id"]])

    def test_manual_refresh_republishes_pending_before_pulling(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            feeds = [("A", c.A, 15, "https://a.example/feed")]
            t9, t10 = ts(9), ts(10)
            a9, a10, a11 = make_row("A", 9, t9), make_row("A", 10, t10), make_row("A", 11, t10)
            current = {"row": a9}
            def fake_pull(spec):
                return spec[0], [current["row"]], ""
            call(root, feed, feeds, fake_pull, t9, refresh=True)
            current["row"] = a10
            with env(root, feed, feeds, fake_pull, t10), replace_failer(), self.assertRaises(local.LocalCollectError):
                local.run_local(refresh=True)
            self.assertTrue((root / "pending").exists())
            current["row"] = a11
            with env(root, feed, feeds, fake_pull, t10) as pull:
                snap = local.run_local(refresh=True); pull.assert_not_called()
            self.assertEqual([x["id"] for x in snap["items"]], [a10["id"]])
            self.assertFalse((root / "pending").exists())
            snap2 = call(root, feed, feeds, fake_pull, t10, refresh=True)
            self.assertEqual([x["id"] for x in snap2["items"]], [a11["id"]])


class LocalR2CacheTest(unittest.TestCase):
    def seed_six(self, root, feed, t1):
        current = {"A": ([make_row("A", n, t1) for n in (1, 2, 3)], ""), "B": ([make_row("B", n, t1) for n in (1, 2, 3)], "")}
        def fake_pull(spec):
            rows, err = current[spec[0]]; return spec[0], rows, err
        snap = call(root, feed, FEEDS, fake_pull, t1, refresh=True)
        self.assertEqual(len(snap["items"]), 6)
        return snap, current, fake_pull

    def test_corrupted_cache_row_refuses_shrink(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            t1, t2 = ts(10), ts(10, 30)
            _, current, fake_pull = self.seed_six(root, feed, t1)
            snap_bytes = (feed / "current.json").read_bytes()
            bad = json.loads((root / "sources.json").read_text(encoding="utf-8")); bad["B"]["rows"][1] = {}
            bad_bytes = json.dumps(bad, ensure_ascii=False).encode(); (root / "sources.json").write_bytes(bad_bytes)
            current["A"], current["B"] = ([], "timeout"), ([], "timeout")
            with self.assertRaises(local.LocalCollectError) as ctx:
                call(root, feed, FEEDS, fake_pull, t2, refresh=True)
            self.assertIn("corrupt", str(ctx.exception))
            self.assertEqual((feed / "current.json").read_bytes(), snap_bytes)
            self.assertEqual((root / "sources.json").read_bytes(), bad_bytes)
            self.assertEqual(len(json.loads((feed / "current.json").read_text(encoding="utf-8"))["items"]), 6)

    def test_deleted_failed_source_cache_refuses_shrink(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            t1, t2 = ts(10), ts(10, 30)
            _, current, fake_pull = self.seed_six(root, feed, t1)
            snap_bytes = (feed / "current.json").read_bytes()
            db = json.loads((root / "sources.json").read_text(encoding="utf-8")); db.pop("B")
            (root / "sources.json").write_text(json.dumps(db, ensure_ascii=False), encoding="utf-8")
            current["A"], current["B"] = ([make_row("A", 10, t2)], ""), ([], "timeout")
            with self.assertRaises(local.LocalCollectError) as ctx:
                call(root, feed, FEEDS, fake_pull, t2, refresh=True)
            self.assertIn("cache", str(ctx.exception))
            self.assertEqual((feed / "current.json").read_bytes(), snap_bytes)
            self.assertEqual(len(json.loads((feed / "current.json").read_text(encoding="utf-8"))["items"]), 6)

    def test_new_source_without_history_can_fail_without_blocking_publish(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            t1 = ts(10); a1 = make_row("A", 1, t1)
            current = {"A": ([a1], ""), "B": ([], "timeout")}
            def fake_pull(spec):
                rows, err = current[spec[0]]; return spec[0], rows, err
            snap = call(root, feed, FEEDS, fake_pull, t1, refresh=True)
            self.assertEqual(([x["id"] for x in snap["items"]], snap["errors"]), ([a1["id"]], ["B"]))


class LocalR2ClockTest(unittest.TestCase):
    def test_untrusted_clock_cache_time_and_regression_leave_bytes_unchanged(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            t1, t2 = ts(10), ts(10, 30)
            a1, b1 = make_row("A", 1, t1), make_row("B", 1, t1)
            current = {"A": ([a1], ""), "B": ([b1], "")}
            def fake_pull(spec):
                rows, err = current[spec[0]]; return spec[0], rows, err
            call(root, feed, FEEDS, fake_pull, t1, refresh=True)
            snap_bytes, state_bytes = (feed / "current.json").read_bytes(), (root / "sources.json").read_bytes()
            current["A"], current["B"] = ([make_row("A", 2, t1)], ""), ([], "timeout")
            with env(root, feed, FEEDS, fake_pull, 0) as pull:
                with self.assertRaises(local.LocalCollectError) as ctx: local.run_local(refresh=True)
                pull.assert_not_called()
            self.assertIn("untrusted", str(ctx.exception))
            self.assertEqual(((feed / "current.json").read_bytes(), (root / "sources.json").read_bytes()), (snap_bytes, state_bytes))

            tampered = json.loads(state_bytes); tampered["A"]["time"] = 0
            tampered_bytes = json.dumps(tampered, ensure_ascii=False).encode(); (root / "sources.json").write_bytes(tampered_bytes)
            current["A"], current["B"] = ([], "timeout"), ([], "timeout")
            with env(root, feed, FEEDS, fake_pull, t2) as pull:
                with self.assertRaises(local.LocalCollectError) as ctx: local.run_local(refresh=True)
                pull.assert_not_called()
            self.assertIn("untrusted", str(ctx.exception))
            self.assertEqual(((feed / "current.json").read_bytes(), (root / "sources.json").read_bytes()), (snap_bytes, tampered_bytes))

            (root / "sources.json").write_bytes(state_bytes)
            with env(root, feed, FEEDS, fake_pull, ts(9)) as pull:
                with self.assertRaises(local.LocalCollectError) as ctx: local.run_local(refresh=True)
                pull.assert_not_called()
            self.assertIn("regression", str(ctx.exception))
            self.assertEqual(((feed / "current.json").read_bytes(), (root / "sources.json").read_bytes()), (snap_bytes, state_bytes))

    def test_epoch_one_never_publishes_1970_timestamp(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            with env(root, feed, FEEDS, lambda spec: (_ for _ in ()).throw(AssertionError("must not pull")), 1) as pull:
                with self.assertRaises(local.LocalCollectError) as ctx: local.run_local(refresh=True)
                pull.assert_not_called()
            self.assertIn("untrusted", str(ctx.exception))
            self.assertFalse((feed / "current.json").exists())
            self.assertFalse((root / "sources.json").exists())


if __name__ == "__main__":
    unittest.main()
