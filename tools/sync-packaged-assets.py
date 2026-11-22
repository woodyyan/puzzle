import argparse
import hashlib
import io
import json
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
CLIENT = ROOT / "wechat-client"
MAP_FILE = CLIENT / "generated" / "packaged-assets.js"
HEIGHT = 600
QUALITY = 72
MAIN_LIMIT = 2 * 1024 * 1024
TOTAL_LIMIT = 20 * 1024 * 1024


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def image_bytes(source, height, quality):
    with Image.open(source) as image:
        original = image.size
        rgb = image.convert("RGB")
        rgb.thumbnail((2000, height), Image.Resampling.LANCZOS)
        data = io.BytesIO()
        rgb.save(data, "JPEG", quality=quality, optimize=True, subsampling=2)
        return data.getvalue(), rgb.size, original


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    source = (ROOT / "manifest.json").read_bytes()
    manifest = json.loads(source)
    mapping = {
        "schemaVersion": 1,
        "sourceHash": sha256(source),
        "transform": {"format": "jpeg", "maxHeight": HEIGHT, "quality": QUALITY, "subsampling": 2, "crop": False},
        "assets": {},
        "covers": {},
        "packages": {},
    }
    outputs = {}
    package_sizes = {}
    for theme in manifest["themes"]:
        tid = theme["id"]
        if not tid or not all(char.isalnum() or char in "_-" for char in tid):
            raise ValueError("Invalid theme identifier")
        package_root = "stories/" + tid
        pages = ["pages/" + kind + "/index" for kind in ("chapter", "game", "reader")]
        mapping["packages"][tid] = {"root": package_root, "pages": pages}
        size = 0
        for index, page in enumerate(theme["pages"]):
            asset = page["img"]
            data, dimensions, original = image_bytes(ROOT / asset, HEIGHT, QUALITY)
            relative = package_root + "/images/p" + str(index + 1).zfill(2) + ".jpg"
            outputs[CLIENT / relative] = data
            size += len(data)
            if asset in mapping["assets"]:
                raise ValueError("An image belongs to multiple theme packages: " + asset)
            mapping["assets"][asset] = {
                "path": relative,
                "themeId": tid,
                "bytes": len(data),
                "hash": sha256(data),
                "sourceHash": sha256((ROOT / asset).read_bytes()),
                "width": dimensions[0], "height": dimensions[1],
                "sourceWidth": original[0], "sourceHeight": original[1],
            }
        cover, _, _ = image_bytes(ROOT / theme["cover"], 180, 70)
        cover_path = "assets/covers/" + tid + ".jpg"
        outputs[CLIENT / cover_path] = cover
        mapping["covers"][tid] = cover_path
        for kind in ("chapter", "game", "reader"):
            base = CLIENT / package_root / "pages" / kind / "index"
            text = "// Generated theme entry; keep page logic in utils.\nconst createPage = require('../../../../utils/" + kind + "-page');\nPage(createPage(" + json.dumps(tid) + "));\n"
            outputs[base.with_suffix(".js")] = text.encode()
            outputs[base.with_suffix(".wxml")] = ('<include src="../../../../pages/' + kind + '/index.wxml" />\n').encode()
            outputs[base.with_suffix(".wxss")] = ('@import "../../../../pages/' + kind + '/index.wxss";\n').encode()
            outputs[base.with_suffix(".json")] = (CLIENT / "pages" / kind / "index.json").read_bytes()
            size += sum(len(outputs[base.with_suffix(suffix)]) for suffix in (".js", ".wxml", ".wxss", ".json"))
        if size > MAIN_LIMIT:
            raise ValueError("Theme package exceeds 2 MiB: " + tid)
        package_sizes[tid] = size
    mapping["packageBytes"] = package_sizes
    mapping["contentVersion"] = sha256(json.dumps(mapping, sort_keys=True).encode())[:16]
    outputs[MAP_FILE] = ("// Generated from manifest.json and original WebP; do not edit.\nmodule.exports = " + json.dumps(mapping, ensure_ascii=False, indent=2) + ";\n").encode()
    app_path = CLIENT / "app.json"
    app = json.loads(app_path.read_text())
    app["subPackages"] = [dict(root=item["root"], name=tid, pages=item["pages"]) for tid, item in mapping["packages"].items()]
    app["lazyCodeLoading"] = "requiredComponents"
    outputs[app_path] = (json.dumps(app, ensure_ascii=False, indent=2) + "\n").encode()
    # Before changing anything, compute the final package budget including existing main files.
    generated_paths = set(outputs)
    main_bytes = 0
    for file in CLIENT.rglob("*"):
        if not file.is_file() or file in generated_paths:
            continue
        relative = file.relative_to(CLIENT)
        if relative.parts[0] in ("tests", "stories") or file.name.startswith("."):
            continue
        main_bytes += file.stat().st_size
    main_bytes += sum(len(data) for file, data in outputs.items() if file.relative_to(CLIENT).parts[0] != "stories")
    total_bytes = main_bytes + sum(package_sizes.values())
    if main_bytes > MAIN_LIMIT or total_bytes > TOTAL_LIMIT:
        raise ValueError("Package budget exceeded: main=" + str(main_bytes) + ", total=" + str(total_bytes))
    differences = []
    for file, data in outputs.items():
        if not file.exists() or file.read_bytes() != data:
            differences.append(file)
            if not args.check:
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(data)
    if args.check and differences:
        raise ValueError("Packaged image/page outputs differ: " + ", ".join(str(file.relative_to(CLIENT)) for file in differences[:8]))
    print("Bundled resources " + ("check passed" if args.check else "generated") + ": " + str(len(mapping["assets"])) + " images, " + str(len(package_sizes)) + " theme packages; main=" + str(main_bytes) + " bytes, total=" + str(total_bytes) + " bytes. Originals unchanged.")


if __name__ == "__main__":
    main()
