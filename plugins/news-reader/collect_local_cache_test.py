# fmt: off
import datetime as dt
import io
import json
import os
import pathlib
import sys
import tempfile
import threading
import unittest
from contextlib import contextmanager, redirect_stderr
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import collect as c
import collect_local as local

TZ = dt.timezone(dt.timedelta(hours=8))
PUBLIC_KEYS = {"id", "source", "category", "title", "url", "publishedAt", "excerpt", "body", "image", "channel", "heat", "tags", "summary", "titleZh"}


def ts(h, m=0, day=23):
    return int(dt.datetime(2026, 12, day, h, m, tzinfo=TZ).timestamp())


def make_row(source, n, at, body=None, excerpt=None):
    row = c.item(source, c.A if source == "A" else c.D, f"{source}-{n}", f"https://example.org/{source.lower()}/{n}", c.stamp(at - 100), excerpt if excerpt is not None else f"excerpt-{n}", body if body is not None else f"body-{n}")
    assert row is not None
    return row


def read_state(root):
    return json.loads((root / "sources.json").read_text(encoding="utf-8"))


def read_snap(feed):
    return json.loads((feed / "current.json").read_text(encoding="utf-8"))


@contextmanager
def env(root, feed, feeds, pull_fn, at, search=""):
    with patch.object(c, "root", root), patch.object(c, "feed", feed), patch.object(c, "feeds", feeds), \
         patch.object(c, "pull", side_effect=pull_fn) as pull, patch.object(local.time, "time", return_value=at), \
         patch.dict(os.environ, {"WB_SEARCH_URL": search}, clear=False):
        yield pull


def call(root, feed, feeds, pull_fn, at, tick=True, refresh=False, search=""):
    with env(root, feed, feeds, pull_fn, at, search):
        return local.run_local(tick=tick, refresh=refresh)


class LocalCacheSemanticsTest(unittest.TestCase):
    def test_non_slot_tick_then_first_double_failure_has_no_snapshot(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            feeds = [("A", c.A, 15, "https://a.example/feed"), ("B", c.D, 15, "https://b.example/feed")]
            calls = []
            def fake_pull(spec):
                calls.append(spec[0]); return spec[0], [], "timeout"
            with env(root, feed, feeds, fake_pull, ts(3, 0)) as pull:
                self.assertIsNone(local.run_local(tick=True)); pull.assert_not_called(); self.assertFalse((feed / "current.json").exists())
            with env(root, feed, feeds, fake_pull, ts(9, 0)):
                self.assertIsNone(local.run_local(tick=True)); self.assertFalse((feed / "current.json").exists()); self.assertEqual(calls, ["A", "B"])
            db = read_state(root)
            self.assertEqual(db["_collect_slot"], "2026-12-23 09:00")
            for name in ("A", "B"):
                self.assertEqual((db[name]["rows"], db[name]["ok"], db[name]["time"], db[name]["fail"], db[name]["error"]), ([], 0, ts(9, 0), 1, "timeout"))
            self.assertFalse((root / "pending").exists())

    def test_13_item_matrix_partial_all_fail_and_recovery(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            feeds = [("A", c.A, 15, "https://a.example/feed"), ("B", c.D, 15, "https://b.example/feed")]
            t1, t2, t3, t4 = ts(10, 0), ts(10, 30), ts(11, 0), ts(11, 30)
            a1 = [make_row("A", n, t1) for n in range(1, 6)]
            a1[0].update(titleZh="译a1", summary="摘要a1", tags=["标签"], image="a1.jpg", checked=t1 - 50, internal="secret", _internal="secret2")
            a1[1].update(titleZh="旧译a2", summary="旧摘要a2", tags=["旧"], image="a2.jpg", checked=t1 - 40)
            b1 = [make_row("B", n, t1) for n in range(1, 9)]
            current = {"A": (a1, ""), "B": (b1, "")}
            def fake_pull(spec):
                rows, err = current[spec[0]]; return spec[0], rows, err
            snap1 = call(root, feed, feeds, fake_pull, t1)
            self.assertEqual((snap1["updatedAt"], snap1["errors"], len(snap1["items"])), (c.stamp(t1), [], 13))
            self.assertEqual([x["id"] for x in snap1["items"]], [x["id"] for x in a1 + b1]); self.assertEqual(read_snap(feed), snap1)
            for item in snap1["items"]:
                self.assertTrue(set(item) <= PUBLIC_KEYS)
                for key in ("_src", "_internal", "internal", "checked"): self.assertNotIn(key, item)
            self.assertEqual((snap1["items"][0]["titleZh"], snap1["items"][0]["image"]), ("译a1", "a1.jpg"))
            db = read_state(root)
            for name in ("A", "B"): self.assertEqual((db[name]["ok"], db[name]["time"], db[name]["fail"], db[name]["error"]), (t1, t1, 0, ""))

            a2 = [make_row("A", 1, t2), make_row("A", 2, t2, body="body-2-changed"), make_row("A", 6, t2), make_row("A", 7, t2), make_row("A", 8, t2)]
            current["A"], current["B"] = (a2, ""), ([], "timeout")
            snap2 = call(root, feed, feeds, fake_pull, t2)
            self.assertEqual((snap2["updatedAt"], snap2["errors"], len(snap2["items"])), (c.stamp(t2), ["B"], 13))
            ids2 = [x["id"] for x in snap2["items"]]
            self.assertEqual(ids2, [x["id"] for x in a2 + b1]); self.assertNotIn(a1[2]["id"], ids2); self.assertEqual(read_snap(feed), snap2)
            db = read_state(root)
            self.assertEqual((db["A"]["ok"], db["A"]["time"], db["A"]["fail"], db["A"]["error"]), (t2, t2, 0, ""))
            self.assertEqual((db["B"]["ok"], db["B"]["time"], db["B"]["fail"], db["B"]["error"]), (t1, t2, 1, "timeout"))
            self.assertEqual([x["id"] for x in db["B"]["rows"]], [x["id"] for x in b1]); self.assertEqual([x["id"] for x in db["A"]["rows"]], [x["id"] for x in a2])
            kept, changed = db["A"]["rows"][0], db["A"]["rows"][1]
            self.assertEqual((kept["titleZh"], kept["summary"], kept["tags"], kept["image"], kept["checked"]), ("译a1", "摘要a1", ["标签"], "a1.jpg", t1 - 50))
            self.assertEqual((changed["titleZh"], changed["summary"], changed["tags"], changed["image"]), ("", "", [], "")); self.assertNotIn("checked", changed)

            current["A"], current["B"] = ([], "timeout"), ([], "parse")
            snap3 = call(root, feed, feeds, fake_pull, t3)
            self.assertEqual((snap3["items"], snap3["updatedAt"], snap3["errors"]), (snap2["items"], c.stamp(t2), ["A", "B"])); self.assertEqual(read_snap(feed), snap3)
            db = read_state(root)
            self.assertEqual((db["A"]["ok"], db["A"]["time"], db["A"]["fail"], db["A"]["error"]), (t2, t3, 1, "timeout"))
            self.assertEqual((db["B"]["ok"], db["B"]["time"], db["B"]["fail"], db["B"]["error"]), (t1, t3, 2, "parse"))
            self.assertEqual(([x["id"] for x in db["A"]["rows"]], [x["id"] for x in db["B"]["rows"]]), ([x["id"] for x in a2], [x["id"] for x in b1]))

            a4, b4 = [make_row("A", n, t4) for n in (20, 21)], [make_row("B", n, t4) for n in (20, 21)]
            current["A"], current["B"] = (a4, ""), (b4, "")
            snap4 = call(root, feed, feeds, fake_pull, t4)
            self.assertEqual((snap4["errors"], snap4["updatedAt"]), ([], c.stamp(t4)))
            self.assertEqual([x["id"] for x in snap4["items"]], [x["id"] for x in a4 + b4]); self.assertEqual(read_snap(feed), snap4)
            db = read_state(root)
            for name in ("A", "B"): self.assertEqual((db[name]["ok"], db[name]["time"], db[name]["fail"], db[name]["error"]), (t4, t4, 0, ""))
            self.assertNotIn(a2[0]["id"], [x["id"] for x in snap4["items"]])

    def test_all_invalid_rows_preserve_cache_and_unconfigured_search_is_skipped(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            feeds = [("A", c.A, 15, "https://a.example/feed"), ("主动搜索", c.A, 480, "")]
            t1, t2, t3 = ts(10, 0), ts(10, 30), ts(11, 0)
            a1, s1, a2 = make_row("A", 1, t1), c.item("主动搜索", c.A, "搜索历史", "https://example.org/search/1", c.stamp(t1 - 100), "搜索摘要", "搜索正文"), make_row("A", 2, t3)
            current = {"A": ([a1], ""), "主动搜索": ([s1], "")}
            def fake_pull(spec):
                rows, err = current[spec[0]]; return spec[0], rows, err
            snap1 = call(root, feed, feeds, fake_pull, t1, search="https://search.example.test/search")
            self.assertEqual(([x["id"] for x in snap1["items"]], snap1["errors"]), ([a1["id"], s1["id"]], []))
            current["A"] = ([{"id": "", "title": "无id", "url": "https://example.org/bad/1"}, {"id": "ok", "title": "  ", "url": "https://example.org/bad/2"}, {"id": "ok2", "title": "标题", "url": "javascript:alert(1)"}], "")
            current["主动搜索"] = ([], "")
            snap2 = call(root, feed, feeds, fake_pull, t2)
            self.assertEqual((snap2["errors"], snap2["items"], snap2["updatedAt"]), (["A"], snap1["items"], c.stamp(t1))); self.assertEqual(read_snap(feed), snap2)
            db = read_state(root)
            self.assertEqual((db["A"]["ok"], db["A"]["time"], db["A"]["fail"], db["A"]["error"]), (t1, t2, 1, "empty"))
            self.assertEqual([x["id"] for x in db["A"]["rows"]], [a1["id"]])
            self.assertEqual((db["主动搜索"]["ok"], db["主动搜索"]["time"], db["主动搜索"]["fail"]), (t1, t1, 0)); self.assertFalse(db["主动搜索"]["error"])
            current["A"] = ([a2, {"id": "", "title": "", "url": "bad"}], ""); current["主动搜索"] = ([], "")
            snap3 = call(root, feed, feeds, fake_pull, t3)
            self.assertEqual((snap3["errors"], snap3["updatedAt"], [x["id"] for x in snap3["items"]]), ([], c.stamp(t3), [a2["id"], s1["id"]]))
            db = read_state(root)
            self.assertEqual((db["A"]["ok"], db["A"]["time"], db["A"]["fail"], db["A"]["error"]), (t3, t3, 0, "")); self.assertEqual([x["id"] for x in db["A"]["rows"]], [a2["id"]])

    def test_unconfigured_search_only_does_not_create_empty_snapshot(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            feeds = [("主动搜索", c.A, 480, "")]
            with env(root, feed, feeds, lambda spec: ("主动搜索", [], ""), ts(10, 0)) as pull:
                self.assertIsNone(local.run_local(tick=True)); self.assertEqual(pull.call_count, 1); self.assertFalse((feed / "current.json").exists())
            db = read_state(root)
            self.assertEqual(db["_collect_slot"], "2026-12-23 10:00"); self.assertNotIn("主动搜索", db)

    def test_missing_or_incomplete_cache_all_fail_preserves_snapshot_and_corrupt_state_refuses(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            feeds = [("A", c.A, 15, "https://a.example/feed"), ("B", c.D, 15, "https://b.example/feed")]
            t1, t2, t3, t4 = ts(10, 0), ts(10, 30), ts(11, 0), ts(11, 30)
            a1, b1 = make_row("A", 1, t1), make_row("B", 1, t1)
            current = {"A": ([a1], ""), "B": ([b1], "")}
            def fake_pull(spec):
                rows, err = current[spec[0]]; return spec[0], rows, err
            call(root, feed, feeds, fake_pull, t1)
            snap_bytes, state_bytes = (feed / "current.json").read_bytes(), (root / "sources.json").read_bytes()
            (root / "sources.json").unlink(); current["A"], current["B"] = ([], "timeout"), ([], "timeout")
            self.assertIsNotNone(call(root, feed, feeds, fake_pull, t2)); self.assertEqual((feed / "current.json").read_bytes(), snap_bytes)
            db = read_state(root)
            for name in ("A", "B"): self.assertEqual((db[name]["ok"], db[name]["time"], db[name]["fail"], db[name]["error"]), (0, t2, 1, "timeout"))
            partial = json.loads(state_bytes); partial.pop("A"); (root / "sources.json").write_text(json.dumps(partial, ensure_ascii=False), encoding="utf-8")
            self.assertIsNotNone(call(root, feed, feeds, fake_pull, t3)); self.assertEqual((feed / "current.json").read_bytes(), snap_bytes)
            db = read_state(root)
            self.assertEqual((db["A"]["ok"], db["A"]["time"], db["A"]["fail"], db["A"]["error"]), (0, t3, 1, "timeout"))
            self.assertEqual((db["B"]["ok"], db["B"]["time"], db["B"]["fail"], db["B"]["error"]), (t1, t3, 1, "timeout")); self.assertEqual([x["id"] for x in db["B"]["rows"]], [b1["id"]])
            broken = b'{"A": '
            (root / "sources.json").write_bytes(broken)
            with env(root, feed, feeds, lambda spec: (_ for _ in ()).throw(AssertionError("must not pull corrupt state")), t4) as pull:
                with self.assertRaises(local.LocalCollectError): local.run_local(tick=True)
                pull.assert_not_called()
            self.assertEqual(((root / "sources.json").read_bytes(), (feed / "current.json").read_bytes(), sorted(p.name for p in feed.iterdir())), (broken, snap_bytes, ["current.json"]))

    def test_replace_failure_keeps_old_snapshot_and_pending_republishes_next_tick(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            feeds = [("A", c.A, 15, "https://a.example/feed"), ("B", c.D, 15, "https://b.example/feed")]
            t1, t2 = ts(10, 0), ts(10, 30)
            a1, b1, a2 = make_row("A", 1, t1), make_row("B", 1, t1), make_row("A", 2, t2)
            current = {"A": ([a1], ""), "B": ([b1], "")}
            def fake_pull(spec):
                rows, err = current[spec[0]]; return spec[0], rows, err
            call(root, feed, feeds, fake_pull, t1)
            old_bytes = (feed / "current.json").read_bytes(); current["A"], current["B"] = ([a2], ""), ([], "timeout")
            real_replace = os.replace
            def failing_replace(src, dst, *args, **kwargs):
                if pathlib.Path(dst).name == "current.json": raise OSError("simulated public replace failure")
                return real_replace(src, dst, *args, **kwargs)
            with env(root, feed, feeds, fake_pull, t2), patch.object(local.os, "replace", side_effect=failing_replace):  # noqa: SIM117
                with self.assertRaises(local.LocalCollectError): local.run_local(tick=True)
            self.assertEqual((feed / "current.json").read_bytes(), old_bytes); self.assertTrue((root / "pending").exists()); self.assertEqual(sorted(p.name for p in feed.iterdir()), ["current.json"])
            db = read_state(root)
            self.assertEqual((db["A"]["ok"], db["A"]["time"], db["A"]["fail"]), (t2, t2, 0))
            self.assertEqual((db["B"]["ok"], db["B"]["time"], db["B"]["fail"], db["B"]["error"]), (t1, t2, 1, "timeout")); self.assertEqual([x["id"] for x in db["A"]["rows"]], [a2["id"]])
            with env(root, feed, feeds, lambda spec: (_ for _ in ()).throw(AssertionError("same-slot pending must not pull")), t2) as pull:
                snap = local.run_local(tick=True); pull.assert_not_called()
            self.assertEqual((snap["updatedAt"], snap["errors"], [x["id"] for x in snap["items"]]), (c.stamp(t2), ["B"], [a2["id"], b1["id"]]))
            self.assertEqual(read_snap(feed), snap); self.assertFalse((root / "pending").exists()); self.assertEqual(sorted(p.name for p in feed.iterdir()), ["current.json"])

    def test_concurrent_refresh_serializes_and_readers_see_whole_snapshots(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            feeds = [("A", c.A, 15, "https://a.example/feed"), ("B", c.D, 15, "https://b.example/feed")]
            t1, t2 = ts(10, 0), ts(10, 30)
            batch1, batch2 = {"A": [make_row("A", 1, t1)], "B": [make_row("B", 1, t1)]}, {"A": [make_row("A", 2, t2)], "B": [make_row("B", 2, t2)]}
            ids1, ids2 = tuple(x["id"] for x in batch1["A"] + batch1["B"]), tuple(x["id"] for x in batch2["A"] + batch2["B"])
            calls, guard, first_started, release_first = [], threading.Lock(), threading.Event(), threading.Event()
            def fake_pull(spec):
                name = spec[0]
                with guard:
                    calls.append(name); n = len(calls)
                if n <= 2:
                    first_started.set(); release_first.wait(5); return name, batch1[name], ""
                return name, batch2[name], ""
            clocks, results, errors = {}, [], []
            def fake_time(): return clocks[threading.get_ident()]
            def worker(at):
                clocks[threading.get_ident()] = at
                try: results.append(local.run_local(refresh=True))
                except Exception as exc: errors.append(exc)  # noqa: BLE001
            seen, reader_errors, stop_reader = [], [], threading.Event()
            def reader():
                path = feed / "current.json"
                while not stop_reader.is_set():
                    try: raw = path.read_text(encoding="utf-8")
                    except FileNotFoundError: stop_reader.wait(0.001); continue
                    except Exception as exc: reader_errors.append(exc); break  # noqa: BLE001
                    try:
                        ids = tuple(x["id"] for x in json.loads(raw)["items"])
                        if ids not in (ids1, ids2): reader_errors.append(AssertionError(ids)); break
                        seen.append(ids)
                    except Exception as exc: reader_errors.append(exc); break  # noqa: BLE001
                    stop_reader.wait(0.001)
            with patch.object(c, "root", root), patch.object(c, "feed", feed), patch.object(c, "feeds", feeds), \
                 patch.object(c, "pull", side_effect=fake_pull), patch.object(local.time, "time", side_effect=fake_time):
                reader_thread = threading.Thread(target=reader); reader_thread.start()
                one, two = threading.Thread(target=worker, args=(t1,)), threading.Thread(target=worker, args=(t2,))
                one.start(); self.assertTrue(first_started.wait(5)); two.start(); release_first.wait(0.2)
                self.assertEqual(len(calls), 2); self.assertTrue(two.is_alive()); release_first.set(); one.join(10); two.join(10); stop_reader.set(); reader_thread.join(5)
            self.assertEqual((errors, reader_errors), ([], [])); self.assertFalse(one.is_alive() or two.is_alive())
            snap = read_snap(feed); self.assertEqual((snap["updatedAt"], tuple(x["id"] for x in snap["items"])), (c.stamp(t2), ids2))
            db = read_state(root)
            self.assertEqual(([x["id"] for x in db["A"]["rows"]], db["A"]["ok"], db["B"]["ok"]), ([batch2["A"][0]["id"]], t2, t2)); self.assertTrue(seen)

    def test_untrusted_and_regressed_time_refuse_overwrite(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            feeds = [("A", c.A, 15, "https://a.example/feed"), ("B", c.D, 15, "https://b.example/feed")]
            t1, earlier = ts(10, 0), ts(9, 0)
            a1, b1 = make_row("A", 1, t1), make_row("B", 1, t1)
            current = {"A": ([a1], ""), "B": ([b1], "")}
            def fake_pull(spec):
                rows, err = current[spec[0]]; return spec[0], rows, err
            call(root, feed, feeds, fake_pull, t1, refresh=True)
            snap_bytes, state_bytes = (feed / "current.json").read_bytes(), (root / "sources.json").read_bytes()
            current["A"], current["B"] = ([make_row("A", 2, earlier)], ""), ([make_row("B", 2, earlier)], "")
            with self.assertRaises(local.LocalCollectError) as ctx: call(root, feed, feeds, fake_pull, earlier, refresh=True)
            self.assertIn("regression", str(ctx.exception)); self.assertEqual(((feed / "current.json").read_bytes(), (root / "sources.json").read_bytes()), (snap_bytes, state_bytes))
            untrusted = json.loads(state_bytes); untrusted["A"]["ok"] = 0; untrusted["B"]["ok"] = 0
            (root / "sources.json").write_text(json.dumps(untrusted, ensure_ascii=False), encoding="utf-8"); current["A"], current["B"] = ([], "timeout"), ([], "timeout")
            with self.assertRaises(local.LocalCollectError) as ctx: call(root, feed, feeds, fake_pull, ts(10, 30), refresh=True)
            self.assertIn("untrusted", str(ctx.exception)); self.assertEqual((feed / "current.json").read_bytes(), snap_bytes)
            db = read_state(root)
            for name in ("A", "B"): self.assertEqual((db[name]["ok"], db[name]["time"], db[name]["fail"], db[name]["error"]), (0, ts(10, 30), 1, "timeout"))

    def test_configured_order_dedupe_and_metadata_or_removed_sources_excluded(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"; root.mkdir()
            feeds = [("A", c.A, 15, "https://a.example/feed"), ("B", c.D, 15, "https://b.example/feed")]; t1 = ts(10, 0)
            dup_a, dup_b = c.item("A", c.A, "A-dup", "https://example.org/dup", c.stamp(t1 - 100), "ex", "body A"), c.item("B", c.D, "B-dup", "https://example.org/dup", c.stamp(t1 - 100), "ex", "body B")
            a1, b1, removed = make_row("A", 1, t1), make_row("B", 1, t1), make_row("removed", 1, t1)
            c.save(root / "sources.json", {"removed": {"rows": [removed], "ok": t1 + 99999, "time": t1, "error": "timeout", "fail": 1}, "_meta": {"anything": True}})
            current = {"A": ([a1, dup_a], ""), "B": ([dup_b, b1], "")}
            def fake_pull(spec):
                rows, err = current[spec[0]]; return spec[0], rows, err
            snap = call(root, feed, feeds, fake_pull, t1, refresh=True)
            self.assertEqual(([x["id"] for x in snap["items"]], snap["items"][1]["source"], snap["items"][1]["title"], snap["errors"], snap["updatedAt"]), ([a1["id"], dup_b["id"], b1["id"]], "B", "B-dup", [], c.stamp(t1)))
            self.assertNotIn(removed["id"], [x["id"] for x in snap["items"]])

    def test_cli_exit_codes_and_messages(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "state" / "feed"
            feeds = [("A", c.A, 15, "https://a.example/feed"), ("B", c.D, 15, "https://b.example/feed")]
            a1, b1, a2 = make_row("A", 1, ts(10, 0)), make_row("B", 1, ts(10, 0)), make_row("A", 2, ts(10, 30))
            current = {"A": ([], "timeout"), "B": ([], "timeout")}
            def fake_pull(spec):
                rows, err = current[spec[0]]; return spec[0], rows, err
            def cli(at, argv):
                out = io.StringIO()
                with env(root, feed, feeds, fake_pull, at) as pull, redirect_stderr(out): code = local.main(argv)
                return code, out.getvalue(), pull
            code, err, pull = cli(ts(3, 0), ["--tick"]); self.assertEqual((code, err), (0, "")); pull.assert_not_called(); self.assertFalse((feed / "current.json").exists())
            code, err, _ = cli(ts(9, 0), ["--tick"]); self.assertEqual(code, 1); self.assertIn("all sources failed", err); self.assertIn("A", err); self.assertIn("B", err); self.assertFalse((feed / "current.json").exists())
            current["A"], current["B"] = ([a1], ""), ([], "timeout")
            code, err, _ = cli(ts(10, 0), ["--tick"]); self.assertEqual(code, 0); self.assertIn("partial", err); self.assertIn("B", err)
            snap = read_snap(feed); self.assertEqual((snap["errors"], [x["id"] for x in snap["items"]]), (["B"], [a1["id"]]))
            current["A"], current["B"] = ([], "timeout"), ([b1], "")
            code, err, _ = cli(ts(10, 30), ["--tick"]); self.assertEqual(code, 0); self.assertIn("partial", err); self.assertIn("A", err)
            snap = read_snap(feed); self.assertEqual((snap["errors"], snap["updatedAt"], [x["id"] for x in snap["items"]]), (["A"], c.stamp(ts(10, 30)), [a1["id"], b1["id"]]))
            current["A"], current["B"] = ([], "timeout"), ([], "timeout")
            code, err, _ = cli(ts(11, 0), ["--tick"]); self.assertEqual(code, 1); self.assertIn("all sources failed", err)
            now = read_snap(feed); self.assertEqual((now["items"], now["updatedAt"], now["errors"]), (snap["items"], snap["updatedAt"], ["A", "B"]))
            current["A"], current["B"] = ([a2], ""), ([b1], "")
            code, err, _ = cli(ts(3, 0, day=24), ["--refresh"]); self.assertEqual((code, err), (0, ""))
            now = read_snap(feed); self.assertEqual((now["updatedAt"], [x["id"] for x in now["items"]]), (c.stamp(ts(3, 0, day=24)), [a2["id"], b1["id"]]))


if __name__ == "__main__":
    unittest.main()
