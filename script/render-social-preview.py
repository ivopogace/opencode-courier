# /// script
# requires-python = ">=3.10"
# dependencies = ["pillow>=10.1"]
# ///
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image

source = Path(sys.argv[1] if len(sys.argv) > 1 else "docs/social-preview.html").resolve()
target = Path(sys.argv[2] if len(sys.argv) > 2 else "docs/social-preview.png")
chrome = os.environ.get("CHROME", "chromium")

with tempfile.TemporaryDirectory(dir=target.resolve().parent) as work:
    shot = Path(work) / "shot.png"
    run = subprocess.run(
        [chrome, "--headless", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",
         "--force-device-scale-factor=2", "--window-size=1280,640",
         f"--screenshot={shot}", source.as_uri()],
        capture_output=True, text=True,
    )
    if run.returncode != 0 or not shot.exists():
        raise SystemExit(f"{chrome} failed:\n{run.stderr}")
    image = Image.open(shot).convert("RGB")
    if image.size != (2560, 1280):
        raise SystemExit(f"the screenshot is {image.size[0]}x{image.size[1]}, not 2560x1280")
    image.quantize(256, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.FLOYDSTEINBERG).save(target, optimize=True)

size = target.stat().st_size
print(f"{target}: {size // 1024} KB")
if size >= 1_000_000:
    raise SystemExit("GitHub takes a social preview under 1 MB")
