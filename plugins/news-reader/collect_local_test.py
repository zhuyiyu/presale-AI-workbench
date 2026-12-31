import contextlib
import io
import json
import pathlib
import tempfile
import unittest
from unittest.mock import patch

import collect as c
import collect_local as local

RSS = (
    b'<?xml version="1.0"?><rss version="2.0"><channel><item>'
    b"<title>\xe6\x9c\xac\xe5\x9c\xb0\xe6\x96\xb0\xe9\x97\xbb</title>"
    b"<link>https://example.org/news/1</link>"
    b"<description>&lt;p&gt;\xe6\xad\xa3\xe6\x96\x87&lt;script&gt;x&lt;/script&gt;&lt;/p&gt;</description>"
    b"<pubDate>Mon, 28 Dec 2026 01:00:00 GMT</pubDate></item></channel></rss>"
)


@contextlib.contextmanager
def simulated_cp1252_locale():
    real_text_encoding = io.text_encoding

    def fake_text_encoding(encoding=None):
        return "cp1252" if encoding in (None, "locale") else real_text_encoding(encoding)

    with patch.object(io, "text_encoding", fake_text_encoding), patch("locale.getpreferredencoding", return_value="cp1252"):
        yield


class LocalCollectorTest(unittest.TestCase):
    def test_local_collect_without_delivery(self):
        with tempfile.TemporaryDirectory() as t:
            root, feed = pathlib.Path(t) / "state", pathlib.Path(t) / "feed"
            root.mkdir()
            feed.mkdir()
            with (
                patch.object(c, "root", root),
                patch.object(c, "feed", feed),
                patch.object(c, "feeds", [("local", c.A, 15, "https://e.org/feed")]),
                patch.object(c, "fetch", return_value=RSS),
                patch.object(
                    c.subprocess, "run", side_effect=AssertionError("no ssh")
                ) as run,
            ):
                snap = local.run_local(refresh=True)
                self.assertEqual(snap["errors"], [])
                self.assertEqual(snap["items"][0]["title"], "本地新闻")
                self.assertEqual(snap["items"][0]["url"], "https://example.org/news/1")
                self.assertEqual(snap["items"][0]["category"], c.A)
                self.assertNotIn("<script>", snap["items"][0]["body"])
                saved = json.loads((feed / "current.json").read_text(encoding="utf-8"))
                self.assertEqual(saved["items"], snap["items"])
                run.assert_not_called()
            with patch.dict(c.os.environ, {"WB_NEWS_DELIVERY": "disabled"}), self.assertRaises(RuntimeError):
                c.publish()

    def test_public_repeated_refresh_and_pending_recovery_under_cp1252_locale(self):
        with tempfile.TemporaryDirectory() as t:
            root = pathlib.Path(t) / "news-feed"
            feed = root / "feed"
            feeds = [("A", c.A, 15, "https://a.example/feed")]
            current = {"n": 1, "title": "公开新闻一·货币"}

            def fake_pull(spec):
                row = c.item(spec[0], c.A, current["title"], f"https://example.org/public/{current['n']}", c.stamp(c.now), "摘要", "正文")
                return spec[0], [row], ""

            real_replace = c.os.replace

            def fail_snapshot_replace(src, dst):
                if pathlib.Path(dst).name == "current.json":
                    raise OSError("simulated replace failure")
                return real_replace(src, dst)

            with (
                patch.object(c, "root", root),
                patch.object(c, "feed", feed),
                patch.object(c, "feeds", feeds),
                patch.object(c, "pull", side_effect=fake_pull),
                patch.dict(c.os.environ, {"WB_SEARCH_URL": "", "WB_NEWS_PUBLIC_FEED": "1"}),
                simulated_cp1252_locale(),
            ):
                snap1 = local.run_local(refresh=True, public_feed=True)
                self.assertEqual([i["title"] for i in snap1["items"]], ["公开新闻一·货币"])
                self.assertEqual(c.load(root / "sources.json")["A"]["rows"][0]["title"], "公开新闻一·货币")
                current.update(n=2, title="公开新闻二·货币")
                snap2 = local.run_local(refresh=True, public_feed=True)
                self.assertEqual([i["title"] for i in snap2["items"]], ["公开新闻二·货币"])
                self.assertEqual(json.loads((root / "sources.json").read_text(encoding="utf-8"))["A"]["rows"][0]["title"], "公开新闻二·货币")
                with patch.object(c.os, "replace", side_effect=fail_snapshot_replace), self.assertRaises(local.LocalCollectError):
                    local.run_local(refresh=True, public_feed=True)
                pending = root / "pending"
                self.assertTrue(pending.exists())
                json.loads(pending.read_text(encoding="utf-8"))
                recovered = local.run_local(refresh=True, public_feed=True)
                self.assertTrue(recovered["items"])
                self.assertFalse(pending.exists())
                self.assertEqual(json.loads((feed / "current.json").read_text(encoding="utf-8"))["items"], recovered["items"])


if __name__ == "__main__":
    unittest.main()
