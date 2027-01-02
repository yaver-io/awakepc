#!/usr/bin/env python3
"""Draws the AwakePC mark into every app icon. Run from the repository root: python3 brand/make_icons.py
Needs Pillow; the .icns files need macOS. Change the mark or the colours here, never in a single icon."""
import base64, io, subprocess, tempfile
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

GROUND = (184, 67, 26, 255)  # #b8431a, the site's rust
MARK = (246, 242, 234, 255)  # #f6f2ea, the site's cream
ON_LIGHT = (184, 67, 26, 255)  # #b8431a, the mark without a tile on a light page
CLEAR = (0, 0, 0, 0)
NAME = "AwakePC"
# The mark on a 100 x 100 field: a PC screen with the sun coming up. The sun is cut out of the
# screen, so the ground shows through. Rays disappear on tiny icons.
SCREEN = (8, 12, 92, 72, 11)
STAND = (31, 80, 69, 88, 4)
SUN = (50, 58, 17)
SUN_TINY = (50, 58, 22)
RAYS = [((50, 24), (50, 31)), ((29.5, 32.5), (34.5, 37.5)), ((70.5, 32.5), (65.5, 37.5))]
RAY = 4.5
BODY = "M19 12H81A11 11 0 0 1 92 23V61A11 11 0 0 1 81 72H19A11 11 0 0 1 8 61V23A11 11 0 0 1 19 12Z"
FOOT = "M35 80H65A4 4 0 0 1 65 88H35A4 4 0 0 1 35 80Z"


def ray_path(a, b):
    """One ray as a closed outline, so the same path works in SVG and in Android vectors."""
    (x1, y1), (x2, y2), r = a, b, RAY / 2
    n = ((x2 - x1) ** 2 + (y2 - y1) ** 2) ** 0.5
    px, py = -(y2 - y1) / n * r, (x2 - x1) / n * r
    f = lambda v: f"{v:.2f}".rstrip("0").rstrip(".")
    return (f"M{f(x1 + px)} {f(y1 + py)}A{r} {r} 0 0 1 {f(x1 - px)} {f(y1 - py)}"
            f"L{f(x2 - px)} {f(y2 - py)}A{r} {r} 0 0 1 {f(x2 + px)} {f(y2 + py)}Z")


CUT = "M33 58A17 17 0 0 1 67 58Z" + "".join(ray_path(a, b) for a, b in RAYS)
MARK_PATH = BODY + CUT + FOOT  # fill rule: even-odd
SVG_MARK = f'<path fill-rule="evenodd" d="{MARK_PATH}"/>'
FONT = Path("brand/Inter-Bold.ttf")


def mask(px, rays=True):
    """The mark as a px x px alpha mask."""
    k = 4 if px <= 1024 else 2
    m = Image.new("L", (round(px * k),) * 2, 0)
    d, s = ImageDraw.Draw(m), px * k / 100
    box = lambda r: tuple(v * s for v in r[:4])
    d.rounded_rectangle(box(SCREEN), radius=SCREEN[4] * s, fill=255)
    d.rounded_rectangle(box(STAND), radius=STAND[4] * s, fill=255)
    x, y, r = SUN if rays else SUN_TINY
    d.pieslice(((x - r) * s, (y - r) * s, (x + r) * s, (y + r) * s), 180, 360, fill=0)
    if rays:
        for a, b in RAYS:
            d.line([(a[0] * s, a[1] * s), (b[0] * s, b[1] * s)], fill=0, width=round(RAY * s) + 1)
            for cx, cy in (a, b):
                e = RAY / 2
                d.ellipse(((cx - e) * s, (cy - e) * s, (cx + e) * s, (cy + e) * s), fill=0)
    return m.resize((round(px),) * 2, Image.LANCZOS)


def draw(size, ground=GROUND, height=0.5, color=MARK, corner=0.0):
    """height: how much of the short side the mark fills; it is 76 of its 100 field high."""
    w, h = size
    im = Image.new("RGBA", size, CLEAR)
    if ground != CLEAR:
        k = 4 if max(size) <= 1024 else 2
        g = Image.new("L", (w * k, h * k), 0)
        ImageDraw.Draw(g).rounded_rectangle((0, 0, w * k - 1, h * k - 1), radius=corner * w * k, fill=255)
        im.paste(Image.new("RGBA", size, ground), (0, 0), g.resize(size, Image.LANCZOS))
    px = min(w, h) * height / 0.76
    m = mask(px, rays=px >= 36)
    top = Image.new("RGBA", size, CLEAR)
    top.paste(Image.new("RGBA", m.size, color), (round((w - m.width) / 2), round((h - m.height) / 2)), m)
    im.alpha_composite(top)
    return im


def lockup(height, color):
    """Mark and name side by side, on nothing."""
    font = ImageFont.truetype(str(FONT), round(height * 0.74))
    if hasattr(font, "set_variation_by_axes"):
        try:
            font.set_variation_by_name("Bold")
        except (OSError, ValueError):
            pass  # a static bold file
    gap, step = round(height * 0.16), -0.03 * font.size
    width = round(sum(font.getlength(c) + step for c in NAME) - step)
    im = Image.new("RGBA", (height + gap + width + 4, height), CLEAR)
    ink = Image.new("L", im.size, 0)
    ink.paste(mask(height), (0, 0))
    d, x = ImageDraw.Draw(ink), height + gap
    for c in NAME:
        d.text((x, height * 0.76), c, font=font, fill=255, anchor="ls")
        x += font.getlength(c) + step
    im.paste(Image.new("RGBA", im.size, color), (0, 0), ink)
    return im


def save(path, image, mode="RGBA"):
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    image.convert(mode).save(path)


def banner(path, size, word):
    im = Image.new("RGBA", size, GROUND)
    w = word.copy()
    w.thumbnail((int(size[0] * 0.55), int(size[1] * 0.5)), Image.LANCZOS)
    im.alpha_composite(w, ((size[0] - w.width) // 2, (size[1] - w.height) // 2))
    save(path, im, "RGB")


def main():
    # iOS, watchOS and the website's home-screen icon: square, no transparency.
    save("mobile/assets/icon.png", draw((1024, 1024)), "RGB")
    save("watch/YaverWatch/Assets.xcassets/AppIcon.appiconset/AppIcon-1024.png", draw((1024, 1024), height=0.44), "RGB")
    save("web/public/apple-touch-icon.png", draw((180, 180)), "RGB")
    save("yaver-store-assets/oauth-logo/yaver-oauth-appicon.png", draw((512, 512)), "RGB")
    # Android cuts its own shape: gray mark, blue ground set in app.json.
    save("mobile/assets/adaptive-icon.png", draw((1024, 1024), CLEAR, 0.38))
    save("mobile/assets/splash-logo.png", draw((1024, 1024), CLEAR, 0.5))
    # Rounded tiles.
    for path, n in {"web/public/icon-192.png": 192, "web/public/icon-512.png": 512, "desktop/app/assets/icon.png": 512,
                    "desktop/installer/assets/icon.png": 512, "electron/assets/icon.png": 512,
                    "electron/store/assets/store-logo-1080.png": 1080, "electron/store/assets/store-logo-300.png": 300,
                    "yaver-store-assets/oauth-logo/yaver-logo-1024.png": 1024, "yaver-store-assets/oauth-logo/yaver-logo-512.png": 512,
                    "xbox/YaverXbox/Assets/Square150x150Logo.png": 150, "xbox/YaverXbox/Assets/Square44x44Logo.png": 44,
                    "xbox/YaverXbox/Assets/StoreLogo.png": 50}.items():
        save(path, draw((n, n), corner=0.225))
    small = [draw((n, n), height=0.62 if n < 48 else 0.5, corner=0.2) for n in (16, 32, 48, 64, 128, 256)]
    for path in ("desktop/app/assets/icon.ico", "desktop/installer/assets/icon.ico", "electron/assets/icon.ico", "web/public/favicon.ico"):
        some = small[:3] if "favicon" in path else small
        some[-1].save(path, sizes=[i.size for i in some], append_images=some[:-1])
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp) / "i.iconset"
        folder.mkdir()
        for n in (16, 32, 128, 256, 512):
            for k in (1, 2):
                # macOS leaves air around the tile.
                full, tile = n * k, round(n * k * 0.82)
                im = Image.new("RGBA", (full, full), CLEAR)
                im.alpha_composite(draw((tile, tile), corner=0.225), ((full - tile) // 2,) * 2)
                im.save(folder / f"icon_{n}x{n}{'@2x' if k == 2 else ''}.png")
        for path in ("desktop/app/assets/icon.icns", "desktop/installer/assets/icon.icns", "electron/assets/icon.icns"):
            subprocess.run(["iconutil", "-c", "icns", str(folder), "-o", path], check=True)
    # Layered icons: blue behind, mark in front.
    tv = "tvos/YaverTV/Assets.xcassets/App Icon & Top Shelf Image.brandassets/"
    for stack, name, size in (("App Icon - App Store", "", (1280, 768)), ("App Icon", "_1x", (400, 240)), ("App Icon", "_2x", (800, 480))):
        base = f"{tv}{stack}.imagestack/"
        save(f"{base}Back.imagestacklayer/Content.imageset/back{name}.png", Image.new("RGBA", size, GROUND), "RGB")
        save(f"{base}Front.imagestacklayer/Content.imageset/front{name}.png", draw(size, CLEAR, 0.5))
    vision = "visionos/YaverVision/Assets.xcassets/AppIcon.solidimagestack/"
    save(vision + "Back.solidimagestacklayer/Content.imageset/back.png", Image.new("RGBA", (1024, 1024), GROUND), "RGB")
    save(vision + "Middle.solidimagestacklayer/Content.imageset/middle.png", Image.new("RGBA", (1024, 1024), CLEAR))
    save(vision + "Front.solidimagestacklayer/Content.imageset/front.png", draw((1024, 1024), CLEAR, 0.44))
    # Launch screen of the TV app: the mark alone, as large as AwakeOpening draws it (320 points).
    launch = "tvos/YaverTV/Assets.xcassets/LaunchMark.imageset/"
    for k in (1, 2):
        save(f"{launch}mark@{k}x.png", draw((320 * k, 320 * k), CLEAR, 0.76))
    # Microsoft Store package: electron-builder reads these names from assets/appx.
    for name, size, height in (("StoreLogo", (50, 50), 0.62), ("Square44x44Logo", (44, 44), 0.62), ("Square150x150Logo", (150, 150), 0.5),
                               ("SmallTile", (71, 71), 0.56), ("LargeTile", (310, 310), 0.5)):
        save(f"electron/assets/appx/{name}.png", draw(size, height=height), "RGB")
    for n in (16, 24, 32, 48, 256):
        save(f"electron/assets/appx/Square44x44Logo.targetsize-{n}_altform-unplated.png", draw((n, n), height=0.62 if n < 48 else 0.5, corner=0.2))
    word = lockup(480, MARK)
    word = word.crop(word.getbbox())
    for w, h in ((2320, 720), (4640, 1440)):
        banner(f"{tv}Top Shelf Image Wide.imageset/topshelf_{w}x{h}.png", (w, h), word)
    for w, h in ((1920, 720), (3840, 1440)):
        banner(f"{tv}Top Shelf Image.imageset/topshelf_{w}x{h}.png", (w, h), word)
    for app in ("androidtv", "mobile/android"):
        banner(f"{app}/app/src/main/res/drawable-xhdpi/tv_banner.png", (320, 180), word)
    banner("xbox/YaverXbox/Assets/SplashScreen.png", (620, 300), word)
    banner("xbox/YaverXbox/Assets/Wide310x150Logo.png", (310, 150), word)
    banner("electron/assets/appx/Wide310x150Logo.png", (310, 150), word)
    banner("electron/assets/appx/SplashScreen.png", (620, 300), word)
    # File names keep the old product name: other files and build settings point at them.
    for shade, color in (("light", MARK), ("dark", ON_LIGHT)):
        lock = lockup(480, color)
        save(f"mobile/assets/branding/yaver-login-wordmark-{shade}.png", lock)
        buf = io.BytesIO()
        lock.save(buf, "PNG")
        w, h = lock.size
        Path(f"mobile/assets/branding/yaver-login-wordmark-{shade}.svg").write_text(
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}"><title>{NAME}</title>'
            f'<image width="{w}" height="{h}" href="data:image/png;base64,{base64.b64encode(buf.getvalue()).decode()}"/></svg>\n')
    tile = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="115" fill="#b8431a"/><g fill="#f6f2ea" transform="translate(87.6 87.6) scale(3.368)">{SVG_MARK}</g></svg>\n'
    Path("yaver-store-assets/oauth-logo/yaver-logo.svg").write_text(tile)
    Path("web/public/logo.svg").write_text(tile)
    vector = '''<?xml version="1.0" encoding="utf-8"?>
<!-- The AwakePC mark, from brand/make_icons.py -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <group android:scaleX="0.56" android:scaleY="0.56" android:translateX="26" android:translateY="26">
        <path android:fillColor="#F6F2EA" android:fillType="evenOdd" android:pathData="MARK_PATH" />
    </group>
</vector>
'''.replace("MARK_PATH", MARK_PATH)
    for app in ("androidtv", "wear"):
        Path(f"{app}/app/src/main/res/drawable/ic_launcher_foreground.xml").write_text(vector)


if __name__ == "__main__":
    main()
