"""Package once, then exercise the staged submission with the actual bytes."""
import json
import os
import stat
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from stage import digest, load_manifest, require, verify_notices, verify_zip

NOTICES = (
    ("Interpreter Chrome Extension — repository LICENSE", "LICENSE"),
    ("Interpreter Chrome Extension — repository NOTICE", "NOTICE"),
    ("Zustand 5.0.8 — bundled in background.js", "extension/node_modules/zustand/LICENSE"),
    ("PrismJS 1.29.0 — src/prism.min.js and src/prism-bash.min.js",
     "extension/vendor/prism-1.29.0/LICENSE"),
)


def assemble_notices(root):
    installed = json.loads((root / "extension/node_modules/zustand/package.json").read_bytes())
    require((installed.get("name"), installed.get("version")) == ("zustand", "5.0.8"),
            "Review the bundled Zustand version and notices")
    sections = []
    for title, relative in NOTICES:
        path = root / relative
        require(path.is_file() and not path.is_symlink(), f"Missing notice source: {relative}")
        data = path.read_bytes()
        require(data.strip(), f"Empty notice source: {relative}")
        sections.append(f"=== {title} ===\n\n".encode() + data)
    combined = b"\n\n".join(sections)
    verify_notices(combined)
    return combined


def package():
    from test_stage import dry_run

    source = Path("extension/dist-release")
    target = Path("extension.zip")
    manifest = load_manifest(Path("extension/manifest.json").read_bytes())
    require(not source.is_symlink() and source.is_dir(), "Missing production build")
    notices = assemble_notices(Path("."))
    for name in ("prism.min.js", "prism-bash.min.js"):
        staged = source / "src" / name
        vendored = Path("extension/vendor/prism-1.29.0") / name
        require(staged.is_file() and not staged.is_symlink() and vendored.is_file()
                and not vendored.is_symlink() and staged.read_bytes() == vendored.read_bytes(),
                "Staged PrismJS file does not match the licensed distribution")
    require(not (source / "LICENSE.txt").exists(), "Conflicting build notice")
    with ZipFile(target, "x", ZIP_DEFLATED) as archive:
        entry = ZipInfo("LICENSE.txt")
        entry.external_attr = (stat.S_IFREG | 0o644) << 16
        archive.writestr(entry, notices, compress_type=ZIP_DEFLATED)
        for path in sorted(source.rglob("*")):
            require(not path.is_symlink(), "Link in production build")
            if not path.is_dir():
                require(path.is_file(), "Unexpected build entry")
                archive.write(path, path.relative_to(source))

    checksum = digest(target.read_bytes())
    data = verify_zip(target, checksum, manifest)
    print(f"Verified LICENSE.txt SHA-256 {digest(notices)}")
    dry_run(data, manifest["version"])
    print(f"Verified extension.zip SHA-256 {checksum}")
    if "GITHUB_OUTPUT" in os.environ:
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            print(f"sha256={checksum}", file=output)


if __name__ == "__main__":
    package()
