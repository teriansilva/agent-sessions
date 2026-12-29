"""compose.py <capture dir>: README and tour stills from `capture.mjs`'s PNGs (needs Pillow).

README: `docs/screenshots/*.webp`, 1440x900. Tour: `web/public/onboarding/*.webp`, 1280x720, the top
16:9 of the page; `phone.webp` sets the two phone captures side by side."""

import sys
from pathlib import Path

from PIL import Image

SRC = Path(sys.argv[1])
REPO = Path(__file__).resolve().parents[3]
README = ["dashboard", "hq", "sessions", "missions", "files", "map", "library"]
TOUR = {"home": "home", "hq": "hq-tour"}
TOUR |= {n: n for n in ("sessions", "missions", "library", "files", "map")}


def load(name: str) -> Image.Image:
    return Image.open(SRC / f"{name}.png").convert("RGB")


def save(im: Image.Image, path: Path) -> None:
    im.save(path, "WEBP", quality=82, method=6)
    print(f"{path.relative_to(REPO)} {im.width}x{im.height} {path.stat().st_size // 1024} KiB")


for name in README:
    save(load(name).resize((1440, 900), Image.LANCZOS), REPO / "docs/screenshots" / f"{name}.webp")
out = REPO / "web/public/onboarding"
for name, shot in TOUR.items():
    im = load(shot)
    top = im.crop((0, 0, im.width, im.width * 9 // 16))
    save(top.resize((1280, 720), Image.LANCZOS), out / f"{name}.webp")
canvas = Image.new("RGB", (1280, 720), (13, 14, 16))
for x, name in ((306, "phone-home"), (670, "phone-session")):
    im = load(name)
    canvas.paste(im.resize((304, 304 * im.height // im.width), Image.LANCZOS), (x, 31))
save(canvas, out / "phone.webp")
