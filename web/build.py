#!/usr/bin/env python3
"""AstroHopper 배포본에 GoTo 패널을 붙여 site/ 폴더를 만듭니다.

사용법: python3 build.py            (최신 AstroHopper를 내려받음)
        python3 build.py 파일.html   (이미 받은 astrohopper.html 사용)
"""
import pathlib
import sys
import time
import urllib.request

URL = "https://raw.githubusercontent.com/artyom-beilis/artyom-beilis.github.io/master/astrohopper.html"
SW = """const C='portagoto-%d';
self.addEventListener('install',e=>e.waitUntil(caches.open(C).then(c=>c.addAll(['./','./index.html'])).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(n=>n.startsWith('portagoto')&&n!==C).map(n=>caches.delete(n)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>e.respondWith(caches.match(e.request,{ignoreSearch:true}).then(r=>r||fetch(e.request))));
"""


def main():
    here = pathlib.Path(__file__).resolve().parent
    if len(sys.argv) > 1:
        html = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
    else:
        html = urllib.request.urlopen(URL, timeout=60).read().decode("utf-8")
    for name in ("function selectAlign(", "var allstars", "global_target_index", "function getSolarSystemObject("):
        if name not in html:
            sys.exit(f"AstroHopper 구조가 바뀌었습니다: '{name}' 없음")
    head, sep, tail = html.rpartition("</body>")
    if not sep:
        sys.exit("</body>를 찾지 못했습니다")
    head = head.replace('<link rel="manifest" href="manifest.json">', "")
    bridge = "\n".join((here / n).read_text(encoding="utf-8") for n in ("goto-core.js", "portagoto-bridge.js"))
    out = here / "site"
    out.mkdir(exist_ok=True)
    (out / "index.html").write_text(f"{head}<script>\n{bridge}</script>\n{sep}{tail}", encoding="utf-8")
    (out / "sw.js").write_text(SW % int(time.time()), encoding="utf-8")
    print("완성:", out / "index.html")


if __name__ == "__main__":
    main()
