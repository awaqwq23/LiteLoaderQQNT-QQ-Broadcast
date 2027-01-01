"""Build a private Windows migration kit from a verified client package and the upstream loader ZIP."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
import hashlib
import json
import os
import subprocess
import sys
import tempfile


def sha(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


kit = Path(sys.argv[1]).resolve()
plugins = Path(os.environ["APPDATA"]) / "LiteLoaderQQNT" / "plugins"
client = kit / "QQ-9.9.36.53644-x64.zip"
loader = kit / "LiteLoaderQQNT-1.4.1.zip"
# Private same-version file backup or the original WinGet package. Never archive a running client.
if client.exists():
    if sha(client) != "e6dece9beb9014fefe6758f453bc8216930355187ea4826568b141061c30fc3b":
        raise ValueError("Unexpected client backup")
else:
    client = kit / "QQ9.9.38.55173_x64.exe"
    if sha(client) != "210da461038eed54d757084d74cc9bee4a2f04ca4fbecab91d332b0b3b627e45":
        raise ValueError("Unexpected QQ installer")
if sha(loader) != "3b2d9b7214bdfef16d5007b1f277a9f70688785ba11fc03ef091aa8214cdc343":
    raise ValueError("Unexpected LiteLoader archive")

names = ["ipc_interceptor", "qq_broadcast", "qq_voice", "qq_group_categories",
         "qq_select_to_here", "qq_merged_chat_close", "qr_code", "list-viewer", "lite_tools"]
bundle = kit / "Plugins.zip"
allowed = {".js", ".cjs", ".mjs", ".css", ".svg", ".png", ".html", ".wasm"}
with ZipFile(bundle, "w", ZIP_DEFLATED) as archive:
    for name in names:
        root = plugins / name
        manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8-sig"))
        if manifest["slug"] != name.replace("lite_tools", "lite-tools"):
            raise ValueError(name)
        for file in sorted(root.rglob("*")):
            local = file.relative_to(root)
            if not file.is_file() or any(part.startswith(".") for part in local.parts):
                continue
            if file.resolve() != file.absolute() or not file.resolve().is_relative_to(plugins.resolve()):
                raise ValueError("Unexpected filesystem link")
            if file.suffix not in allowed and file.name not in {"manifest.json", "package.json", "LICENSE"}:
                if not (name == "qq_voice" and local.as_posix() == "bin/ffmpeg.exe"):
                    continue
            archive.write(file, file.relative_to(plugins).as_posix())
        for entry in manifest["injects"].values():
            archive.getinfo(name + "/" + Path(entry).as_posix())
        print(name, manifest["version"])
    for entry in ("bin/ffmpeg.exe", "node_modules/silk-wasm/lib/index.cjs", "node_modules/silk-wasm/lib/silk.wasm"):
        archive.getinfo("qq_voice/" + entry)

compiler = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
with tempfile.TemporaryDirectory() as temp:
    generated = Path(temp) / "Package.cs"
    fields = {"Client": client, "Loader": loader, "Plugins": bundle}
    generated.write_text("static class Package {\n" + "".join(
        f'public const string {key}="{file.name}", {key}Hash="{sha(file)}";\n'
        for key, file in fields.items()) +
        'public static readonly string[] Names = {' + ','.join(map(json.dumps, names)) + '};\n}',
        encoding="utf-8-sig")
    subprocess.run([str(compiler), "/nologo", "/optimize+", "/target:winexe", "/platform:x64",
                    "/codepage:65001", "/r:System.IO.Compression.FileSystem.dll",
                    "/out:" + str(kit / "开始迁移.exe"), str(Path(__file__).with_name("Migration.cs")), str(generated)],
                   check=True)
