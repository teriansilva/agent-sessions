"""Lays the rendered panels (render.cjs) out into one board PNG per entry in boards.json."""
import json, os, sys
from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
PANELS = os.environ.get("PANEL_DIR", "/tmp/wl-panels")
FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"
BOLD = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
GAP, PAD, LABEL, HEAD = 24, 32, 30, 84
BG, INK, DIM = (22, 23, 27), (232, 233, 236), (167, 171, 179)

def fold(im, cols):
    """A tall phone page folded into side-by-side columns (read top-to-bottom, left-to-right)."""
    if cols < 2:
        return im
    step = -(-im.height // cols)
    out = Image.new("RGB", (im.width * cols + 16 * (cols - 1), step), BG)
    d = ImageDraw.Draw(out)
    for c in range(cols):
        out.paste(im.crop((0, c * step, im.width, min(im.height, (c + 1) * step))), (c * (im.width + 16), 0))
        if c:
            x = c * (im.width + 16) - 9
            for yy in range(0, step, 10):
                d.line((x, yy, x, yy + 5), fill=(90, 94, 102))
    return out

def main(want):
    for b in json.load(open(os.path.join(HERE, "boards.json"))):
        if want and b["id"] not in want:
            continue
        n, rows = 0, []
        for row in b["rows"]:
            cells = []
            for p in row:
                im = Image.open(os.path.join(PANELS, f"{b['id']}-{n}.png")).convert("RGB")
                cells.append((p, fold(im, p.get("split", 1))))
                n += 1
            rows.append(cells)
        width = max(sum(im.width for _, im in r) + GAP * (len(r) - 1) for r in rows) + 2 * PAD
        height = HEAD + sum(LABEL + max(im.height for _, im in r) for r in rows) + GAP * (len(rows) - 1) + PAD
        board = Image.new("RGB", (width, height), BG)
        d = ImageDraw.Draw(board)
        d.text((PAD, 22), b["title"], font=ImageFont.truetype(BOLD, 22), fill=INK)
        d.text((PAD, 54), b["sub"], font=ImageFont.truetype(FONT, 14), fill=DIM)
        y = HEAD
        small = ImageFont.truetype(FONT, 13)
        for r in rows:
            x = PAD
            for p, im in r:
                d.text((x, y + 6), p["label"], font=small, fill=DIM)
                board.paste(im, (x, y + LABEL))
                x += im.width + GAP
            y += LABEL + max(im.height for _, im in r) + GAP
        out = os.path.join(HERE, b["id"] + ".png")
        board.save(out, optimize=True)
        print(out, board.size, os.path.getsize(out) // 1024, "KB")

if __name__ == "__main__":
    main(sys.argv[1:])
