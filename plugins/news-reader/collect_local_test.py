import json, pathlib, tempfile, unittest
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
                saved = json.loads((feed / "current.json").read_text())
                self.assertEqual(saved["items"], snap["items"])
                run.assert_not_called()
            with patch.dict(c.os.environ, {"WB_NEWS_DELIVERY": "disabled"}):
                with self.assertRaises(RuntimeError):
                    c.publish()


if __name__ == "__main__":
    unittest.main()
