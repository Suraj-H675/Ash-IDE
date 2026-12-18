"""Prepare a private, verified Node header tree for the Foundation host install."""

import ast
import ctypes
import hashlib
import os
import re
import shutil
import stat
import sys
import tarfile
import tempfile
from pathlib import Path

VERSION = "24.22.1"
PREFIX = f"node-v{VERSION}"
# https://nodejs.org/download/release/v24.22.1/SHASUMS256.txt
ARCHIVE_SHA256 = "322e0a27db9088093ab8347bdc8c7e0aaa21dc9ed548390bf06b394494c09267"
MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
MAX_TREE_BYTES = 128 * 1024 * 1024
MAX_MEMBER_COUNT = 10000
# Exact node-gyp 12.3.0 package.json cache format.
INSTALL_VERSION = 11


def require(condition, message):
    if not condition:
        raise ValueError(message)


def validate_headers(tree):
    include = tree / PREFIX / "include" / "node"
    for name in ("node.h", "node_api.h", "node_version.h", "common.gypi", "config.gypi"):
        member = include / name
        require(member.is_file() and member.stat().st_size > 0, f"missing or empty {name}")

    version_source = (include / "node_version.h").read_text(encoding="utf-8")
    for kind, value in zip(("MAJOR", "MINOR", "PATCH"), VERSION.split("."), strict=True):
        matches = re.findall(rf"(?m)^\s*#define[ \t]+NODE_{kind}_VERSION[ \t]+([0-9]+)\b", version_source)
        require(matches == [value], f"wrong or ambiguous Node {kind.lower()} version")

    for name in ("common.gypi", "config.gypi"):
        parsed = ast.literal_eval((include / name).read_text(encoding="utf-8"))
        require(type(parsed) is dict and parsed, f"invalid {name} structure")


def prepare(archive, destination, expected_sha):
    require(destination.parent.is_dir(), "header workspace is not a directory")
    parent_mode = destination.parent.stat()
    require(
        destination.parent.resolve(strict=True) == destination.parent
        and parent_mode.st_uid == os.getuid()
        and not parent_mode.st_mode & 0o077,
        "header workspace must be an owned private canonical directory",
    )
    require(not os.path.lexists(destination), "header output already exists")
    seen = set()
    tree_size = 0
    fd = os.open(archive, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as raw:
        archive_stat = os.fstat(raw.fileno())
        require(
            stat.S_ISREG(archive_stat.st_mode) and 0 < archive_stat.st_size <= MAX_ARCHIVE_BYTES,
            "header download is not a bounded regular file",
        )
        require(hashlib.file_digest(raw, "sha256").hexdigest() == expected_sha, "header archive SHA-256 mismatch")
        raw.seek(0)
        with tempfile.TemporaryDirectory(prefix="header-stage-", dir=destination.parent) as scratch:
            tree = Path(scratch) / "tree"
            tree.mkdir(mode=0o700)
            with tarfile.open(fileobj=raw, mode="r|gz") as members:
                for item in members:
                    parts = item.name.split("/")
                    require(
                        parts[0] == PREFIX
                        and all(re.fullmatch(r"[A-Za-z0-9_.+-]+", p) and p not in (".", "..") for p in parts),
                        "unexpected header archive path",
                    )
                    require(item.name not in seen and len(seen) < MAX_MEMBER_COUNT, "duplicate or excessive header entries")
                    seen.add(item.name)
                    target = tree.joinpath(*parts)
                    if item.type == tarfile.DIRTYPE:
                        require(item.size == 0, "nonempty archive directory")
                        target.mkdir(mode=0o700, parents=True, exist_ok=True)
                        continue
                    require(
                        len(parts) > 1 and item.type in (tarfile.REGTYPE, tarfile.AREGTYPE)
                        and item.sparse is None and not item.mode & (stat.S_ISUID | stat.S_ISGID),
                        "header archive contains a link, sparse, privileged, or special file",
                    )
                    tree_size += item.size
                    require(0 <= item.size and tree_size <= MAX_TREE_BYTES, "header archive tree exceeds its size limit")
                    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                    with members.extractfile(item) as src, target.open("xb") as dst:
                        shutil.copyfileobj(src, dst, 1024 * 1024)
                    require(target.stat().st_size == item.size, "incomplete header file")

            validate_headers(tree)
            require(not os.path.lexists(destination), "header output appeared during verification")
            tree.rename(destination)



def require_owned_directory(directory, private=False):
    metadata = directory.lstat()
    require(
        stat.S_ISDIR(metadata.st_mode) and metadata.st_uid == os.getuid()
        and not metadata.st_mode & (0o077 if private else 0o022)
        and directory.resolve(strict=True) == directory,
        "header path must be an owned, canonical directory without unsafe permissions",
    )


def stock_host_cache(home, xdg_cache_home):
    # Match node-gyp 12.3.0 bin/node-gyp.js and env-paths 2.2.1 on Linux.
    require(home.is_absolute(), "runner HOME must be absolute")
    require_owned_directory(home)
    cache = Path(xdg_cache_home) if xdg_cache_home else home / ".cache"
    require(
        cache.is_absolute() and cache.is_relative_to(home) and cache != home
        and ".." not in cache.parts,
        "runner cache must be inside its own HOME",
    )
    directory = home
    for part in (*cache.relative_to(home).parts, "node-gyp"):
        directory /= part
        directory.mkdir(mode=0o700, exist_ok=True)
        require_owned_directory(directory)
    return directory


def refuse_header_overrides(environment):
    prefixes = ("npm_package_config_node_gyp_", "npm_config_")
    names = {"nodedir", "devdir", "target", "tarball", "dist-url", "disturl", "runtime"}
    for key, value in environment.items():
        key = key.lower()
        if value and any(
            key.removeprefix(prefix).replace("_", "-") in names
            for prefix in prefixes if key.startswith(prefix)
        ):
            raise ValueError("existing node-gyp header/target override; refusing host cache preparation")


def publish_noreplace(source_dir, cache_fd):
    # Linux renameat2 is the only publication path; never use a replacing rename.
    renameat2 = getattr(ctypes.CDLL(None, use_errno=True), "renameat2", None)
    require(renameat2 is not None, "stock host cache publication requires Linux renameat2")
    renameat2.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    renameat2.restype = ctypes.c_int
    source_fd = os.open(source_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        if renameat2(source_fd, os.fsencode(PREFIX), cache_fd, os.fsencode(VERSION), 1) != 0:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error), VERSION)
    finally:
        os.close(source_fd)


def prime_host_cache(archive, cache, expected_sha):
    require_owned_directory(cache)
    cache_fd = os.open(cache, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    lock = f".ash-ci-host-headers-{VERSION}.lock"
    try:
        lock_fd = os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=cache_fd)
        try:
            require(not os.path.lexists(cache / VERSION), "stock host header slot already exists")
            with tempfile.TemporaryDirectory(prefix=".ash-host-stage-", dir=cache) as scratch:
                verified = Path(scratch) / "verified"
                prepare(archive, verified, expected_sha)
                # Create the marker only after all archive validation completed.
                with (verified / PREFIX / "installVersion").open("x", encoding="ascii") as marker:
                    marker.write(f"{INSTALL_VERSION}\n")
                publish_noreplace(verified, cache_fd)
        finally:
            try:
                current = os.stat(lock, dir_fd=cache_fd, follow_symlinks=False)
                owned = os.fstat(lock_fd)
                require(
                    (current.st_dev, current.st_ino) == (owned.st_dev, owned.st_ino),
                    "host header lock changed identity",
                )
                os.unlink(lock, dir_fd=cache_fd)
            finally:
                os.close(lock_fd)
    finally:
        os.close(cache_fd)


def main():
    require(len(sys.argv) == 2, "expected the pinned header archive path")
    require(
        sys.platform == "linux" and os.getuid() != 0
        and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
        and os.environ.get("RUNNER_OS") == "Linux" and os.environ.get("RUNNER_ARCH") == "X64",
        "expected a non-root Linux x64 GitHub-hosted job",
    )
    refuse_header_overrides(os.environ)
    runner_temp = Path(os.environ.get("RUNNER_TEMP", ""))
    require(runner_temp.is_absolute(), "GitHub runner temp path must be absolute")
    require_owned_directory(runner_temp)
    archive = Path(sys.argv[1])
    require(
        archive.name == f"{PREFIX}-headers.tar.gz" and archive.parent.parent == runner_temp
        and re.fullmatch(r"ash-host-node\.[A-Za-z0-9]{8}", archive.parent.name),
        "unexpected header archive staging path",
    )
    require_owned_directory(archive.parent, private=True)
    os.umask(0o077)
    home = Path(os.environ.get("HOME", ""))
    cache = stock_host_cache(home, os.environ.get("XDG_CACHE_HOME"))
    prime_host_cache(archive, cache, ARCHIVE_SHA256)
    print(f"[foundation-node-headers] verified stock host headers: {VERSION}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, SyntaxError, ValueError, tarfile.TarError) as error:
        sys.exit(f"[foundation-node-headers] {error}")
