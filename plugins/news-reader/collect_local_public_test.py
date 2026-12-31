# fmt: off
import io
import json
import os
import pathlib
import stat
import sys
import tempfile
import unittest
from contextlib import contextmanager, redirect_stderr
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import collect as c
import collect_local as local

TZ = None  # timezone timestamps are supplied explicitly below
PUBLIC_KEYS = {"id", "source", "category", "title", "url", "publishedAt", "excerpt", "body", "image", "channel", "heat", "tags", "summary", "titleZh"}


def ts(h, m=0, day=23):
    import datetime as dt
    return int(dt.datetime(2026, 12, day, h, m, tzinfo=dt.timezone(dt.timedelta(hours=8))).timestamp())


def mode(path):
    return stat.S_IMODE(os.stat(path, follow_symlinks=False).st_mode)


def info(path):
    st = os.stat(path, follow_symlinks=False)
    return (stat.S_IMODE(st.st_mode), st.st_uid, st.st_gid, st.st_ino)


def make_row(n, at):
    row = c.item("A", c.A, f"A-{n}", f"https://example.org/a/{n}", c.stamp(at - 100), f"excerpt-{n}", f"body-{n}")
    row["checked"] = at - 10
    row["_src"] = "https://img.example/a.jpg"
    row["image"] = "a.jpg"
    row["internal"] = "SYNTHETIC_KEY_MARKER"
    return row


@contextmanager
def env(root, feed, feeds, pull_fn, at, public="", search=""):
    with patch.object(c, "root", root), patch.object(c, "feed", feed), patch.object(c, "feeds", feeds), \
         patch.object(c, "pull", side_effect=pull_fn) as pull, patch.object(local.time, "time", return_value=at), \
         patch.dict(os.environ, {"WB_NEWS_PUBLIC_FEED": public, "WB_SEARCH_URL": search}, clear=False):
        yield pull


def private_fixture(base, at):
    root = base / "news-feed"; root.mkdir(); os.chmod(root, 0o700)
    feed = root / "feed"; feed.mkdir(); os.chmod(feed, 0o700)
    sync = root / "wb-sync"; sync.mkdir(); os.chmod(sync, 0o700)
    sync_file = sync / "sync.json"; sync_file.write_text('{"siyuan":{"token":"SYNTHETIC_KEY_MARKER"}}', encoding="utf-8"); os.chmod(sync_file, 0o600)
    old = feed / "current.json"
    old.write_text(json.dumps({"updatedAt": c.stamp(at - 100), "errors": [], "items": [{"id": "old", "title": "old", "_src": "SYNTHETIC_KEY_MARKER", "checked": 1}]}), encoding="utf-8")
    os.chmod(old, 0o600)
    return root, feed, sync, sync_file, old


FEEDS = [("A", c.A, 15, "https://a.example/feed")]


class LocalPublicFeedTest(unittest.TestCase):
    def test_default_private_stays_0700_0600_without_public_opt_in(self):
        with tempfile.TemporaryDirectory() as t:
            base = pathlib.Path(t); at = ts(10, 0)
            root, feed, sync, sync_file, old = private_fixture(base, at)
            old_info, sync_info, root_info, sync_file_info = info(old), info(sync), info(root), info(sync_file)
            row = make_row(1, at)
            with env(root, feed, FEEDS, lambda spec: (spec[0], [row], ""), at):
                snap = local.run_local(tick=True)
            self.assertEqual([x["id"] for x in snap["items"]], [row["id"]])
            self.assertEqual((mode(root), mode(feed), mode(feed / "current.json"), mode(root / "sources.json"), mode(root / "lock")), (0o700, 0o700, 0o600, 0o600, 0o600))
            self.assertEqual((info(root), info(sync), info(sync_file)), (root_info, sync_info, sync_file_info))
            self.assertNotEqual(info(feed / "current.json")[3], old_info[3])
            raw = (feed / "current.json").read_text(encoding="utf-8"); data = json.loads(raw)
            self.assertEqual(sorted(p.name for p in feed.iterdir()), ["current.json"])
            self.assertTrue(set(data["items"][0]) <= PUBLIC_KEYS)
            self.assertNotIn("SYNTHETIC_KEY_MARKER", raw); self.assertNotIn("_src", raw); self.assertNotIn("checked", raw)
            self.assertFalse((root / "pending").exists())

    def test_public_env_republishes_private_fixture_with_atomic_0644_inodes(self):
        with tempfile.TemporaryDirectory() as t:
            base = pathlib.Path(t); t1, t2 = ts(10, 0), ts(10, 30)
            root, feed, sync, sync_file, old = private_fixture(base, t1)
            old_fd = open(old, "rb")  # noqa: SIM115
            old_info, sync_info, root_info, sync_file_info = info(old), info(sync), info(root), info(sync_file)
            row1, row2 = make_row(1, t1), make_row(2, t2)
            current = {"row": row1}
            def fake_pull(spec):
                return spec[0], [current["row"]], ""
            events = []
            real_fchmod, real_replace = os.fchmod, os.replace
            def checking_fchmod(fd, wanted):
                events.append(("fchmod", wanted, stat.S_IMODE(os.fstat(fd).st_mode)))
                return real_fchmod(fd, wanted)
            def checking_replace(src, dst, *args, **kwargs):
                if pathlib.Path(dst).name == "current.json":
                    st = os.stat(src)
                    events.append(("replace", pathlib.Path(src).name, stat.S_IMODE(st.st_mode), pathlib.Path(src).parent == feed, mode(dst)))
                return real_replace(src, dst, *args, **kwargs)
            try:
                with env(root, feed, FEEDS, fake_pull, t1, public="1"), \
                     patch.object(local.os, "fchmod", side_effect=checking_fchmod), \
                     patch.object(local.os, "replace", side_effect=checking_replace):
                    snap1 = local.run_local(tick=True)
                self.assertEqual([x["id"] for x in snap1["items"]], [row1["id"]])
                self.assertEqual(events[0], ("fchmod", 0o644, 0o600))
                self.assertEqual(events[1][0], "replace")
                self.assertEqual(events[1][1].endswith(".json"), False)
                self.assertEqual(events[1][2:], (0o644, True, 0o600))
                new_info = info(feed / "current.json")
                self.assertNotEqual(new_info[3], old_info[3])
                self.assertEqual((mode(root), mode(feed), new_info[0], mode(root / "sources.json"), mode(root / "lock")), (0o700, 0o755, 0o644, 0o600, 0o600))
                old_st = os.fstat(old_fd.fileno())
                self.assertEqual((stat.S_IMODE(old_st.st_mode), old_st.st_ino), (0o600, old_info[3]))
                self.assertEqual((info(root), info(sync), info(sync_file)), (root_info, sync_info, sync_file_info))
                self.assertEqual(mode(sync), 0o700); self.assertEqual(mode(sync_file), 0o600)
                raw1 = (feed / "current.json").read_text(encoding="utf-8")
                self.assertNotIn("SYNTHETIC_KEY_MARKER", raw1); self.assertNotIn("_src", raw1); self.assertNotIn("checked", raw1)
                self.assertTrue(set(json.loads(raw1)["items"][0]) <= PUBLIC_KEYS)
                self.assertEqual(sorted(p.name for p in feed.iterdir()), ["current.json"]); self.assertFalse((root / "pending").exists())

                current["row"] = row2
                with env(root, feed, FEEDS, fake_pull, t2, public="1"):
                    snap2 = local.run_local(tick=True)
                self.assertEqual([x["id"] for x in snap2["items"]], [row2["id"]])
                new_info2 = info(feed / "current.json")
                self.assertNotEqual(new_info2[3], new_info[3])
                self.assertEqual((mode(feed), new_info2[0]), (0o755, 0o644))
                self.assertEqual((mode(root), mode(root / "sources.json"), mode(root / "lock"), mode(sync), mode(sync_file)), (0o700, 0o600, 0o600, 0o700, 0o600))
                self.assertEqual(sorted(p.name for p in feed.iterdir()), ["current.json"])
                raw2 = (feed / "current.json").read_text(encoding="utf-8")
                self.assertNotIn(row1["id"], raw2); self.assertNotIn("SYNTHETIC_KEY_MARKER", raw2)
                self.assertEqual(stat.S_IMODE(os.fstat(old_fd.fileno()).st_mode), 0o600)
            finally:
                old_fd.close()

    def test_public_new_directory_and_cli_flag(self):
        with tempfile.TemporaryDirectory() as t:
            base = pathlib.Path(t); at = ts(10, 0); row = make_row(1, at)
            root, feed = base / "news-feed", base / "news-feed" / "feed"
            out = io.StringIO()
            with env(root, feed, FEEDS, lambda spec: (spec[0], [row], ""), at), redirect_stderr(out):
                code = local.main(["--refresh", "--public-feed"])
            self.assertEqual((code, out.getvalue()), (0, ""))
            self.assertEqual((mode(root), mode(feed), mode(feed / "current.json"), mode(root / "sources.json"), mode(root / "lock")), (0o700, 0o755, 0o644, 0o600, 0o600))
            self.assertEqual(sorted(p.name for p in feed.iterdir()), ["current.json"])
            self.assertNotIn("SYNTHETIC_KEY_MARKER", (feed / "current.json").read_text(encoding="utf-8"))
            self.assertEqual(json.loads((feed / "current.json").read_text(encoding="utf-8"))["items"][0]["id"], row["id"])

            base2 = base / "private"; root2, feed2 = base2 / "news-feed", base2 / "news-feed" / "feed"
            out2 = io.StringIO()
            with env(root2, feed2, FEEDS, lambda spec: (spec[0], [row], ""), at), redirect_stderr(out2):
                code2 = local.main(["--refresh"])
            self.assertEqual((code2, out2.getvalue()), (0, ""))
            self.assertEqual((mode(root2), mode(feed2), mode(feed2 / "current.json"), mode(root2 / "sources.json")), (0o700, 0o700, 0o600, 0o600))

    def test_public_rejects_symlinks_mixed_files_and_private_subscriptions(self):
        with tempfile.TemporaryDirectory() as t:
            base = pathlib.Path(t); at = ts(10, 0); row = make_row(1, at)
            def pull_ok(spec):
                return spec[0], [row], ""
            # Symlinked feed directory.
            root = base / "symroot"; root.mkdir(); os.chmod(root, 0o700)
            target = base / "target"; target.mkdir(); os.chmod(target, 0o700)
            (root / "feed").symlink_to(target)
            with env(root, root / "feed", FEEDS, pull_ok, at, public="1") as pull:
                with self.assertRaises(local.LocalCollectError): local.run_local(refresh=True)
                pull.assert_not_called()
            self.assertTrue((root / "feed").is_symlink()); self.assertEqual(list(target.iterdir()), []); self.assertEqual(mode(root), 0o700)

            # Symlinked current.json inside an otherwise dedicated directory.
            root = base / "curroot"; root.mkdir(); os.chmod(root, 0o700)
            feed = root / "feed"; feed.mkdir(); os.chmod(feed, 0o700)
            ext = base / "external.json"; ext.write_text('{"secret":"SYNTHETIC_KEY_MARKER"}', encoding="utf-8"); os.chmod(ext, 0o600)
            (feed / "current.json").symlink_to(ext)
            ext_info = info(ext)
            with env(root, feed, FEEDS, pull_ok, at, public="1") as pull:
                with self.assertRaises(local.LocalCollectError): local.run_local(refresh=True)
                pull.assert_not_called()
            self.assertTrue((feed / "current.json").is_symlink()); self.assertEqual(info(ext), ext_info); self.assertEqual(mode(feed), 0o700)
            self.assertEqual(sorted(p.name for p in feed.iterdir()), ["current.json"])

            # Mixed private file next to the snapshot.
            root = base / "mixroot"; root.mkdir(); os.chmod(root, 0o700)
            feed = root / "feed"; feed.mkdir(); os.chmod(feed, 0o700)
            old = feed / "current.json"; old.write_text('{"updatedAt":"2026-12-23T01:00:00+00:00","errors":[],"items":[]}', encoding="utf-8"); os.chmod(old, 0o600)
            secret = feed / "sync.json"; secret.write_text('{"token":"SYNTHETIC_KEY_MARKER"}', encoding="utf-8"); os.chmod(secret, 0o600)
            old_bytes, entries_before = old.read_bytes(), sorted(p.name for p in feed.iterdir())
            with env(root, feed, FEEDS, pull_ok, at, public="1") as pull:
                with self.assertRaises(local.LocalCollectError): local.run_local(refresh=True)
                pull.assert_not_called()
            self.assertEqual((old.read_bytes(), sorted(p.name for p in feed.iterdir()), mode(feed), mode(old)), (old_bytes, entries_before, 0o700, 0o600))
            self.assertIn("SYNTHETIC_KEY_MARKER", secret.read_text(encoding="utf-8"))

            # Private search subscription disables the public feed before any pull.
            root = base / "subroot"; root.mkdir(); os.chmod(root, 0o700)
            feed = root / "feed"; feed.mkdir(); os.chmod(feed, 0o700)
            search = "https://private.example.test/search?token=SYNTHETIC_KEY_MARKER"
            with env(root, feed, [("主动搜索", c.A, 480, "")], pull_ok, at, public="1", search=search) as pull:
                with self.assertRaises(local.LocalCollectError) as ctx:
                    local.run_local(refresh=True)
                pull.assert_not_called()
            self.assertNotIn("SYNTHETIC_KEY_MARKER", str(ctx.exception)); self.assertNotIn("private.example", str(ctx.exception))
            self.assertEqual(mode(feed), 0o700); self.assertEqual(list(feed.iterdir()), []); self.assertFalse((root / "sources.json").exists())

    def test_public_replace_failure_keeps_private_old_snapshot_and_retries(self):
        with tempfile.TemporaryDirectory() as t:
            base = pathlib.Path(t); at = ts(10, 0); row = make_row(1, at)
            root, feed, sync, sync_file, old = private_fixture(base, at)
            old_fd = open(old, "rb"); old_bytes, old_info = old.read_bytes(), info(old)  # noqa: SIM115
            real_replace = os.replace
            def failing_replace(src, dst, *args, **kwargs):
                if pathlib.Path(dst).name == "current.json": raise OSError("simulated public replace failure")
                return real_replace(src, dst, *args, **kwargs)
            try:
                with env(root, feed, FEEDS, lambda spec: (spec[0], [row], ""), at, public="1"), patch.object(local.os, "replace", side_effect=failing_replace), self.assertRaises(local.LocalCollectError):
                    local.run_local(tick=True)
                self.assertEqual((old.read_bytes(), mode(old), info(old)), (old_bytes, 0o600, old_info))
                self.assertEqual((mode(root), mode(feed), sorted(p.name for p in feed.iterdir()), mode(root / "pending"), mode(root / "sources.json")), (0o700, 0o700, ["current.json"], 0o600, 0o600))
                self.assertEqual(stat.S_IMODE(os.fstat(old_fd.fileno()).st_mode), 0o600)

                with env(root, feed, FEEDS, lambda spec: (_ for _ in ()).throw(AssertionError("same-slot pending must not pull")), at, public="1") as pull:
                    snap = local.run_local(tick=True)
                    pull.assert_not_called()
                self.assertEqual([x["id"] for x in snap["items"]], [row["id"]])
                new_info = info(feed / "current.json")
                self.assertNotEqual(new_info[3], old_info[3])
                self.assertEqual((mode(feed), new_info[0], mode(root), mode(root / "sources.json"), mode(sync), mode(sync_file)), (0o755, 0o644, 0o700, 0o600, 0o700, 0o600))
                self.assertEqual((sorted(p.name for p in feed.iterdir()), (root / "pending").exists()), (["current.json"], False))
                raw = (feed / "current.json").read_text(encoding="utf-8")
                self.assertNotIn("SYNTHETIC_KEY_MARKER", raw); self.assertNotIn("_src", raw); self.assertNotIn("checked", raw)
                self.assertEqual(stat.S_IMODE(os.fstat(old_fd.fileno()).st_mode), 0o600)
            finally:
                old_fd.close()


if __name__ == "__main__":
    unittest.main()
