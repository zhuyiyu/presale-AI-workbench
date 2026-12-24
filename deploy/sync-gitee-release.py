#!/usr/bin/env python3
"""Idempotently create/update a Gitee Release and mirror release assets from a local directory.

Required environment variables:
  GITEE_TOKEN       Gitee personal access token (repo/projects write access)
Optional environment variables:
  GITEE_OWNER       Gitee owner/org login (default: xian-yi)
  GITEE_REPO        Gitee repository name (default: presale-AI-workbench)
  GITEE_API_BASE    Gitee API base (default: https://gitee.com/api/v5)
"""

import argparse
import json
import os
import pathlib
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request


def api_request(method, url, token, data=None, timeout=60):
    headers = {
        "Authorization": f"token {token}",
        "Accept": "application/json",
        "User-Agent": "presale-ai-workbench-release-mirror/1.0",
    }
    body = None
    if data is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(data).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
        return resp.status, json.loads(raw) if raw.strip() else None


def wait_for_tag(base, owner, repo, tag, token, max_wait_s=90):
    url = f"{base}/repos/{urllib.parse.quote(owner)}/{urllib.parse.quote(repo)}/tags"
    deadline = time.time() + max_wait_s
    while True:
        status, tags = api_request("GET", url, token, timeout=30)
        if status == 200 and isinstance(tags, list):
            for t in tags:
                if t.get("name") == tag:
                    return t.get("commit", {}).get("sha") or tag
        if time.time() >= deadline:
            raise RuntimeError(f"Tag {tag!r} not found on Gitee {owner}/{repo} after {max_wait_s}s")
        print(f"Waiting for tag {tag} to appear on Gitee...", flush=True)
        time.sleep(5)


def ensure_release(base, owner, repo, tag, name, body, token, target_commitish):
    tag_url = (
        f"{base}/repos/{urllib.parse.quote(owner)}/{urllib.parse.quote(repo)}"
        f"/releases/tags/{urllib.parse.quote(tag)}"
    )
    existing = None
    try:
        _, existing = api_request("GET", tag_url, token, timeout=30)
    except urllib.error.HTTPError as e:
        if e.code != 404:
            detail = e.read().decode("utf-8", errors="replace")[:300]
            raise RuntimeError(f"GET release by tag failed HTTP {e.code}: {detail}") from e

    if existing and existing.get("id"):
        rid = existing["id"]
        patch_url = f"{base}/repos/{urllib.parse.quote(owner)}/{urllib.parse.quote(repo)}/releases/{rid}"
        _, updated = api_request(
            "PATCH",
            patch_url,
            token,
            data={"tag_name": tag, "name": name, "body": body, "prerelease": False},
            timeout=30,
        )
        print(f"Updated existing Gitee release id={rid} tag={tag}", flush=True)
        return updated or existing

    create_url = f"{base}/repos/{urllib.parse.quote(owner)}/{urllib.parse.quote(repo)}/releases"
    _, created = api_request(
        "POST",
        create_url,
        token,
        data={
            "tag_name": tag,
            "name": name,
            "body": body,
            "prerelease": False,
            "target_commitish": target_commitish,
        },
        timeout=30,
    )
    print(f"Created Gitee release id={created['id']} tag={tag}", flush=True)
    return created


def upload_asset(base, owner, repo, release_id, file_path, token):
    url = (
        f"{base}/repos/{urllib.parse.quote(owner)}/{urllib.parse.quote(repo)}"
        f"/releases/{release_id}/attach_files"
    )
    # Pass Authorization header via stdin config so token never appears in argv
    cfg = f'header = "Authorization: token {token}"\n'
    cmd = [
        "curl",
        "-sS",
        "-K", "-",
        "--retry", "3",
        "--retry-delay", "3",
        "--max-time", "300",
        "-w", "\n%{http_code}",
        "-X", "POST",
        "-F", f"file=@{file_path}",
        url,
    ]
    proc = subprocess.run(cmd, input=cfg, text=True, capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(f"curl upload failed for {file_path.name}: rc={proc.returncode} {proc.stderr.strip()[:300]}")
    lines = proc.stdout.rsplit("\n", 1)
    body = lines[0] if len(lines) == 2 else ""
    code = lines[-1].strip()
    if code not in ("200", "201"):
        raise RuntimeError(f"Upload {file_path.name} returned HTTP {code}: {body[:400]}")
    return json.loads(body) if body.strip() else {}


def main():
    parser = argparse.ArgumentParser(description="Sync release assets to Gitee Releases")
    parser.add_argument("--tag", required=True, help="Release tag (e.g. v0.3.1)")
    parser.add_argument("--dir", required=True, help="Directory containing release asset files")
    parser.add_argument("--body", default="", help="Release description markdown")
    parser.add_argument("--wait-tag", type=int, default=90, help="Seconds to wait for tag on Gitee")
    args = parser.parse_args()

    token = os.environ.get("GITEE_TOKEN", "").strip()
    if not token:
        print("GITEE_TOKEN is required", file=sys.stderr)
        sys.exit(1)

    owner = os.environ.get("GITEE_OWNER", "xian-yi").strip()
    repo = os.environ.get("GITEE_REPO", "presale-AI-workbench").strip()
    base = os.environ.get("GITEE_API_BASE", "https://gitee.com/api/v5").rstrip("/")

    asset_dir = pathlib.Path(args.dir)
    if not asset_dir.is_dir():
        print(f"Asset directory not found: {asset_dir}", file=sys.stderr)
        sys.exit(1)

    files = sorted(p for p in asset_dir.iterdir() if p.is_file())
    if not files:
        print(f"No files found in {asset_dir}", file=sys.stderr)
        sys.exit(1)

    target_sha = wait_for_tag(base, owner, repo, args.tag, token, max_wait_s=args.wait_tag)
    gh_url = f"https://github.com/zhuyiyu/presale-AI-workbench/releases/tag/{args.tag}"
    body = args.body.strip() or (
        f"自动镜像自 GitHub Release：{gh_url}\n\n"
        f"Docker 多架构镜像仍托管于 `ghcr.io/zhuyiyu/presale-ai-workbench:{args.tag}`。"
    )
    release = ensure_release(base, owner, repo, args.tag, args.tag, body, token, target_sha)
    rid = release["id"]

    list_url = (
        f"{base}/repos/{urllib.parse.quote(owner)}/{urllib.parse.quote(repo)}"
        f"/releases/{rid}/attach_files"
    )
    _, existing_assets = api_request("GET", list_url, token, timeout=30)
    by_name = {}
    for item in existing_assets or []:
        by_name.setdefault(item.get("name"), []).append(item)

    for f in files:
        for old in by_name.get(f.name, []):
            old_id = old.get("id")
            if old_id is not None:
                del_url = f"{list_url}/{old_id}"
                api_request("DELETE", del_url, token, timeout=30)
                print(f"Removed old attachment {f.name} (id={old_id})", flush=True)
        print(f"Uploading {f.name} ({f.stat().st_size} bytes)...", flush=True)
        upload_asset(base, owner, repo, rid, f, token)

    # Read-back verification
    _, final_assets = api_request("GET", list_url, token, timeout=30)
    final_names = {a.get("name"): a for a in (final_assets or [])}
    missing = [f.name for f in files if f.name not in final_names]
    if missing:
        raise RuntimeError(f"Post-upload verification failed, missing assets on Gitee: {missing}")

    print(json.dumps({
        "ok": True,
        "release_id": rid,
        "tag": args.tag,
        "url": f"https://gitee.com/{owner}/{repo}/releases/tag/{args.tag}",
        "assets": [
            {
                "name": f.name,
                "size": f.stat().st_size,
                "browser_download_url": final_names[f.name].get("browser_download_url"),
            }
            for f in files
        ],
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
