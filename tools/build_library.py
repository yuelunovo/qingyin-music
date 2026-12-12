"""构建「发现页热门推荐」快照。
注意：这不是完整曲库，只是断网时的少量热门歌推荐。
所有歌曲（含小众）一律通过在线搜索获取，不按热度区别对待。
搜索过的词会按搜索结果缓存，下次离线也能搜到、能听。
"""
import json
import re
import urllib.parse
import urllib.request
from datetime import datetime, timezone

OUT = "../data/library.json"
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36"
REFERER = "https://y.qq.com/"
CHARTS = [(26, "热歌榜"), (27, "新歌榜"), (28, "飙升榜"), (3, "欧美榜"), (4, "日本榜")]
LIMIT_PER_CHART = 60


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Referer": REFERER})
    raw = urllib.request.urlopen(req, timeout=15).read().decode("utf-8", "replace").strip()
    if raw and raw[0] not in "{[":
        m = re.match(r"^[\w.$]+\((.*)\)\s*;?$", raw, re.S)
        if m:
            raw = m.group(1)
    return json.loads(raw)


def clean(s):
    return re.sub(r"<[^>]+>", "", s or "").strip()


def to_track(d, tag):
    mid = d.get("songmid") or ""
    singer = d.get("singer") or ""
    if isinstance(singer, list):
        artist = " / ".join(clean(x.get("name", "")) for x in singer if x.get("name"))
    else:
        artist = clean(singer)
    name = clean(d.get("songname") or d.get("title") or "")
    if not mid or not name:
        return None
    return {"id": mid, "n": name, "a": artist, "al": clean(d.get("albumname") or ""),
            "d": int(d.get("interval") or 0), "s": "tencent", "t": [tag]}


tracks = {}
charts = []
for topid, name in CHARTS:
    try:
        data = get("https://c.y.qq.com/v8/fcg-bin/fcg_v8_toplist_cp.fcg?topid=%d&format=json" % topid)
        items = (data.get("songlist") or [])[:LIMIT_PER_CHART]
        count = 0
        for item in items:
            t = to_track(item.get("data") or {}, name)
            if t and t["id"] not in tracks:
                tracks[t["id"]] = t
                count += 1
        charts.append({"id": topid, "name": name, "count": count})
        print(name, count)
    except Exception as e:
        print("failed", name, e)

payload = {
    "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
    "purpose": "热门推荐快照，非完整曲库；搜索一律走在线接口",
    "charts": charts,
    "tracks": list(tracks.values()),
}
with open(OUT, "w", encoding="utf-8") as f:
    json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
print("wrote", len(tracks), "tracks ->", OUT)
