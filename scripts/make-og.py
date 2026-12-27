#!/usr/bin/env python3
"""Generate the OG card (1200x630) for Baozi Downloader.

Produces a dark "ink & jade" card whose CTA gradient matches the BD logo
(cyan #49b9d1 -> emerald #50d5a1). Uses locally-available TTFs so it can be
re-run offline. Output is committed to public/og.png and referenced by the
og:image / twitter:image meta tags.

Usage:
    python3 scripts/make-og.py [out.png]

Fonts are looked up in FONT_DIRS; first match wins. The script is a dev tool
only — Netlify/CI never run it, and the committed PNG is what gets served.
"""
import os
import sys
from PIL import Image, ImageDraw, ImageFilter, ImageFont

W, H = 1200, 630

# Brand colors (ink & jade, from the BD logo).
BG_TOP = (11, 15, 15)
BG_BOT = (5, 7, 7)
INK_DARK = (8, 20, 20)        # dark text on the gradient
TEXT = (242, 246, 245)
MUTED = (159, 176, 172)
FAINT = (93, 107, 104)
GRAD_A = (73, 185, 209)      # cyan  #49b9d1
GRAD_B = (80, 213, 161)      # emerald #50d5a1

FONT_DIRS = [
    "/root/TrialFetch/app/src/main/res/font",
    "/usr/share/fonts",
]
FONT_CANDIDATES = {
    "display": ["baloo2_extrabold.ttf", "baloo2_bold.ttf", "SpaceGrotesk-Bold.ttf"],
    "sub":     ["quicksand_bold.ttf", "quicksand_semibold.ttf", "Inter-Bold.ttf"],
    "mono":    ["jetbrains_mono_bold.ttf", "JetBrainsMono-Bold.ttf"],
}


def find_font(kind):
    for d in FONT_DIRS:
        for name in FONT_CANDIDATES[kind]:
            p = os.path.join(d, name)
            if os.path.exists(p):
                return p
    return None


def h_gradient(size, a, b):
    """Horizontal gradient (cyan->emerald) matching the logo direction."""
    w, h = size
    img = Image.new("RGBA", (w, h))
    px = img.load()
    for x in range(w):
        t = x / max(1, w - 1)
        col = tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3))
        for y in range(h):
            px[x, y] = col + (255,)
    return img


def rounded_mask(size, radius):
    m = Image.new("L", size, 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, size[0] - 1, size[1] - 1], radius, fill=255)
    return m


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else "public/og.png"
    disp = find_font("display")
    sub = find_font("sub")
    mono = find_font("mono")
    if not disp:
        sys.exit("No display font found. Place TTFs under one of: " + ", ".join(FONT_DIRS))

    f_badge = ImageFont.truetype(disp, 92)
    f_title = ImageFont.truetype(disp, 96)
    f_v5 = ImageFont.truetype(disp, 34)
    f_sub = ImageFont.truetype(sub, 34) if sub else ImageFont.truetype(disp, 34)
    f_url = ImageFont.truetype(mono, 24) if mono else ImageFont.truetype(disp, 24)

    # --- background with a subtle vertical gradient + soft jade glow ---
    bg = Image.new("RGB", (W, H))
    px = bg.load()
    for y in range(H):
        t = y / (H - 1)
        row = tuple(int(BG_TOP[i] + (BG_BOT[i] - BG_TOP[i]) * t) for i in range(3))
        for x in range(W):
            px[x, y] = row
    glow = Image.new("RGB", (W, H), (0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse([700, -260, 1560, 600], fill=(20, 70, 74))
    glow = glow.filter(ImageFilter.GaussianBlur(180))
    bg = Image.blend(bg, glow, 0.55)

    dr = ImageDraw.Draw(bg)

    # --- BD gradient badge (rounded square) ---
    bx, by, bs = 84, 150, 170
    badge = h_gradient((bs, bs), GRAD_A, GRAD_B)
    bg.paste(badge, (bx, by), rounded_mask((bs, bs), 40))
    bd = ImageDraw.Draw(bg)
    # "BD" centered in the badge, dark ink
    bbox = bd.textbbox((0, 0), "BD", font=f_badge)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    bd.text((bx + (bs - tw) / 2 - bbox[0], by + (bs - th) / 2 - bbox[1]),
            "BD", font=f_badge, fill=INK_DARK)

    # --- title + V5 pill, right of the badge ---
    tx = bx + bs + 40
    ty = by + 6
    bd.text((tx, ty), "Baozi Downloader", font=f_title, fill=TEXT)
    tbox = bd.textbbox((tx, ty), "Baozi Downloader", font=f_title)
    pill_x = tbox[2] + 24
    pill_w = 84
    pill_h = 52
    pill_y = ty + 30
    pill = h_gradient((pill_w, pill_h), GRAD_A, GRAD_B)
    bg.paste(pill, (pill_x, pill_y), rounded_mask((pill_w, pill_h), pill_h // 2))
    bd2 = ImageDraw.Draw(bg)
    pb = bd2.textbbox((0, 0), "V5", font=f_v5)
    bd2.text((pill_x + (pill_w - (pb[2] - pb[0])) / 2 - pb[0],
              pill_y + (pill_h - (pb[3] - pb[1])) / 2 - pb[1]),
             "V5", font=f_v5, fill=INK_DARK)

    # --- subtitle, wrapped to two lines so it never overflows ---
    sub1 = "Unduh chapter Baozi & TWManga"
    sub2 = "tanpa watermark, langsung di browser."
    sub_y = ty + 130
    bd2.text((tx, sub_y), sub1, font=f_sub, fill=MUTED)
    bd2.text((tx, sub_y + 46), sub2, font=f_sub, fill=MUTED)

    # --- bottom: gradient accent line (URL-width) + mono URL ---
    url = "ba z i d o w n l o a d e r . m y . i d"
    ub = bd2.textbbox((0, 0), url, font=f_url)
    url_w = ub[2] - ub[0]
    bd2.text((tx, H - 96), url, font=f_url, fill=FAINT)
    line = h_gradient((url_w, 4), GRAD_A, GRAD_B)
    bg.paste(line, (tx, H - 122), rounded_mask((url_w, 4), 2))

    os.makedirs(os.path.dirname(out) or ".", exist_ok=True)
    bg.convert("RGB").save(out, "PNG")
    print("wrote", out, os.path.getsize(out), "bytes")


if __name__ == "__main__":
    main()
