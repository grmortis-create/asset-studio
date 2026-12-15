"""Collect public post metadata and rank a comparable sample."""
import argparse
import csv
import json
import re
import statistics
import subprocess
import sys
from collections import defaultdict
from datetime import datetime, timezone
from urllib.parse import urlsplit, urlunsplit

FIELDS = ("platform", "creator", "url", "title", "published", "views",
          "likes", "comments", "shares", "views_per_day", "breakout_multiple",
          "baseline_posts", "observed_utc", "thumbnail", "duration", "niche", "subtitle", "sample_band", "fit", "rights", "notes", "metric_source")


def url_key(url):
    parsed = urlsplit(url)
    return urlunsplit((parsed.scheme, parsed.netloc.lower(), parsed.path.rstrip("/"), "", ""))


def platform(url):
    host = urlsplit(url).hostname or ""
    return next((name.split(".")[0] for name in ("tiktok.com", "instagram.com")
                 if host == name or host.endswith("." + name)), "")


def collect(url, limit):
    network = platform(url)
    if not network or urlsplit(url).scheme != "https":
        raise ValueError("expected an HTTPS TikTok or Instagram URL")
    proc = subprocess.run(
        ["yt-dlp", "--ignore-config", "--skip-download", "--dump-json",
         "--no-warnings", "--socket-timeout", "10", "--retries", "0",
         "--extractor-retries", "0", "--playlist-end", str(limit), "--", url],
        capture_output=True, encoding="utf-8", errors="replace", timeout=max(30, 12 * limit),
    )
    if proc.returncode:
        print(f"{url}: {proc.stderr.strip() or 'collection incomplete'}", file=sys.stderr)
    for line in proc.stdout.splitlines():
        item = json.loads(line)
        date = item.get("upload_date") or ""
        if re.fullmatch(r"[0-9]{8}", date):
            date = f"{date[:4]}-{date[4:6]}-{date[6:]}"
        elif isinstance(item.get("timestamp"), (float, int)):
            date = datetime.fromtimestamp(item["timestamp"], timezone.utc).date().isoformat()
        yield {
            "url": item.get("webpage_url") or url,
            "platform": network,
            "creator": item.get("uploader_id") or item.get("channel_id") or item.get("uploader"),
            "title": item.get("title"), "published": date, "thumbnail": item.get("thumbnail"),
            "duration": item.get("duration"),
            **{plural: item.get(singular + "_count") for plural, singular in
               (("views", "view"), ("likes", "like"), ("comments", "comment"), ("shares", "repost"))},
        }


def number(value):
    try:
        count = int(value)
        return count if count >= 0 else None
    except (TypeError, ValueError):
        return None


def rank(rows, now):
    unique = {}
    for row in rows:
        key = url_key((row.get("url") or "").strip())
        if key and (key not in unique or number(row.get("views")) is not None):
            row["url"] = key
            unique[key] = row
    baselines = defaultdict(list)
    for row in unique.values():
        row["platform"] = (row.get("platform") or platform(row["url"])).lower()
        row["observed_utc"] = row.get("observed_utc") or now.isoformat(timespec="seconds")
        row["views_per_day"] = row["breakout_multiple"] = None
        row["baseline_posts"] = 0
        row["sample_band"] = ""
        try:
            observed = datetime.fromisoformat(row["observed_utc"].replace("Z", "+00:00")).date()
            age = (observed - datetime.fromisoformat(row.get("published") or "").date()).days
        except ValueError:
            continue
        views = number(row.get("views"))
        if age >= 0 and views is not None:
            row["views_per_day"] = views / max(age, 1)
            row["sample_band"] = "Recent" if age <= 45 else "Archive"
            creator = (row.get("creator") or "").strip().lower().lstrip("@")
            if creator:
                baselines[(row["platform"], creator, row["sample_band"])].append(row)
    for group in baselines.values():
        for row in group:
            baseline = [other["views_per_day"] for other in group if other is not row]
            row["baseline_posts"] = len(baseline)
            median = statistics.median(baseline) if len(baseline) >= 5 else 0
            if median > 0:
                row["breakout_multiple"] = round(row["views_per_day"] / median, 2)
    result = sorted(unique.values(), key=lambda row: (
        row["platform"], row["sample_band"] != "Recent", -(row["breakout_multiple"] or 0),
        -(row["views_per_day"] if row["views_per_day"] is not None else -1), row["url"],
    ))
    for row in result:
        if row["views_per_day"] is not None:
            row["views_per_day"] = round(row["views_per_day"], 2)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("urls", nargs="*")
    parser.add_argument("--input", type=str, help="CSV of manually observed or exported metadata")
    parser.add_argument("--per-profile", type=int, default=12, choices=range(1, 31), metavar="1–30")
    parser.add_argument("--output", required=True, help="ranked CSV path")
    args = parser.parse_args()
    if not args.urls and not args.input:
        parser.error("provide public URLs or --input")
    rows = []
    if args.input:
        with open(args.input, encoding="utf-8-sig", newline="") as stream:
            reader = csv.DictReader(stream)
            if "url" not in (reader.fieldnames or []):
                parser.error("input CSV needs a url column")
            rows.extend(reader)
    for url in args.urls:
        try:
            rows.extend(collect(url, args.per_profile))
        except (ValueError, OSError, subprocess.TimeoutExpired) as exc:
            print(f"{url}: {exc}", file=sys.stderr)
    if not rows:
        print("No posts collected. Supply working links or an authorized CSV export.", file=sys.stderr)
        return 1
    ranked = rank(rows, datetime.now(timezone.utc))
    with open(args.output, "w", encoding="utf-8-sig", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=FIELDS, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(ranked)
    print(f"Wrote {len(ranked)} posts to {args.output}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
