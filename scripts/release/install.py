import argparse
import contextlib
import fcntl
import filecmp
import hashlib
import json
import os
import platform
import re
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

RELEASES = "https://github.com/karthiknadar1204/harness/releases/download"
VERSION = re.compile(r"(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}", re.ASCII)
SYSTEM_PATH = "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin"


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def machine():
    arch = {"aarch64": "arm64", "arm64": "arm64", "x86_64": "x64"}.get(
        platform.machine()
    )
    require(sys.platform in ("linux", "darwin") and arch, "Unsupported platform")
    return f"{sys.platform}-{arch}"


def directory(path, mask):
    info = path.lstat()
    require(
        path.is_dir()
        and not path.is_symlink()
        and info.st_uid == os.getuid()
        and not info.st_mode & mask,
        f"Unsafe directory ownership or permissions at {path}",
    )


def fetch(source, version, name, dest, limit):
    output = dest / name
    if source is None:
        response = urllib.request.urlopen(f"{RELEASES}/v{version}/{name}", timeout=60)
    else:
        response = (source / name).open("rb")
    digest = hashlib.sha256()
    with response, output.open("xb") as file:
        if source is None:
            require(response.geturl().startswith("https://"), "HTTPS required")
        while chunk := response.read(1024 * 1024):
            limit -= len(chunk)
            require(limit >= 0, "Release asset too large")
            digest.update(chunk)
            file.write(chunk)
        file.flush()
        os.fsync(file.fileno())
    return digest.hexdigest()


def download(stage, version, key, source):
    fetch(source, version, "SHA256SUMS", stage, 8192)
    fetch(source, version, "SHA256SUMS.sig", stage, 4096)
    verified = subprocess.run(
        [
            "openssl",
            "dgst",
            "-sha256",
            "-verify",
            str(key),
            "-signature",
            "SHA256SUMS.sig",
            "SHA256SUMS",
        ],
        cwd=stage,
        check=False,
        env={"PATH": SYSTEM_PATH},
        capture_output=True,
        timeout=15,
    )
    require(verified.returncode == 0, "Invalid release signature")
    name = f"harness-{version}-{machine()}.tar.gz"
    entries = (stage / "SHA256SUMS").read_text("ascii").splitlines()
    matches = [line for line in entries if line.endswith("  " + name)]
    require(
        len(matches) == 1, "Expected one signed checksum for this version and platform"
    )
    digest = fetch(source, version, name, stage, 128 * 1024 * 1024)
    require(matches[0] == f"{digest}  {name}", "Archive checksum mismatch")
    binary = stage / "harness"
    with tarfile.open(stage / name, "r:gz") as archive:
        member = archive.next()
        require(
            member
            and member.name == "harness"
            and member.isfile()
            and not member.issparse()
            and 0 < member.size <= 256 * 1024 * 1024,
            "Invalid release archive",
        )
        with archive.extractfile(member) as data, binary.open("xb") as output:
            shutil.copyfileobj(data, output)
            require(output.tell() == member.size, "Incomplete binary")
            output.flush()
            os.fsync(output.fileno())
        require(archive.next() is None, "Unexpected additional archive entry")
    binary.chmod(0o755)
    return binary


def schema(path):
    with contextlib.closing(
        sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
    ) as db:
        return db.execute("PRAGMA user_version").fetchone()[0]


def probe(binary, version):
    with tempfile.TemporaryDirectory() as home:
        project = Path(home).resolve() / "probe"
        project.mkdir()

        def run(*args):
            result = subprocess.run(
                [str(binary), *args],
                cwd=project,
                check=False,
                input=b"",
                capture_output=True,
                env={"HOME": home, "PATH": SYSTEM_PATH},
                timeout=30,
            )
            require(result.returncode == 0, "Candidate failed its startup check")
            return result.stdout.decode().strip()

        require(run("--version") == "harness " + version, "Unexpected version")
        run("exec", "--trust-root", str(project), "/status")
        journals = list(Path(home).glob(".local/state/harness/journals/*.sqlite"))
        require(len(journals) == 1, "Candidate failed to initialize a project journal")
        supported = schema(journals[0])
        require(supported > 0, "Invalid journal schema")
        if version_tuple(version) >= (0, 2, 0):
            report = json.loads(run("doctor", "--json"))
            require(
                f"{report['platform']}-{report['arch']}" == machine()
                and report["catalogue"] > 0
                and report["journalVersion"] == supported,
                "Incompatible candidate",
            )
        return supported


def check_journals(supported):
    state = Path(os.environ.get("XDG_STATE_HOME", ""))
    if not state.is_absolute():
        state = Path.home() / ".local/state"
    root = state / "harness/journals"
    if not os.path.lexists(root):
        return
    directory(root, 0o077)
    for journal in root.iterdir():
        if journal.suffix != ".sqlite":
            continue
        info = journal.lstat()
        require(
            journal.is_file()
            and not journal.is_symlink()
            and info.st_uid == os.getuid()
            and info.st_nlink == 1
            and not info.st_mode & 0o077,
            "Unsafe local journal",
        )
        require(
            schema(journal) <= supported, "Incompatible journal. Keep the newer binary."
        )


def version_tuple(value):
    require(VERSION.fullmatch(value), "Specify a numeric version such as 0.2.0")
    return tuple(int(part) for part in value.split("."))


def active_version(link):
    if not os.path.lexists(link):
        return None
    require(
        link.is_symlink(),
        "Existing harness executable is not managed by this installer",
    )
    path = Path(os.readlink(link))
    require(
        len(path.parts) == 3 and path.parts[0] == ".harness" and path.name == "harness",
        "Existing harness symlink is not managed by this installer",
    )
    return version_tuple(path.parts[1])


def install(args):
    version = args.rollback or args.version
    requested = version_tuple(version)
    target = args.bin_dir.absolute()
    target.mkdir(mode=0o755, parents=True, exist_ok=True)
    directory(target, 0o022)
    link = target / "harness"
    store = target / ".harness"
    store.mkdir(mode=0o700, exist_ok=True)
    directory(store, 0o077)
    with (store / "install.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        active = active_version(link)
        cached = store / version
        if args.rollback:
            require(
                active and requested < active,
                "Select a previously installed older version",
            )
            require(not args.from_dir, "Rollback uses the cached signed release")
            directory(cached, 0o077)
        else:
            require(not active or requested >= active, "Use --rollback for a downgrade")
        with tempfile.TemporaryDirectory(dir=store) as folder:
            stage = Path(folder)
            binary = download(
                stage,
                version,
                args.public_key.resolve(strict=True),
                cached if args.rollback else args.from_dir,
            )
            supported = probe(binary, version)
            check_journals(supported)
            if os.path.lexists(cached):
                directory(cached, 0o077)
                existing = cached / "harness"
                require(
                    not existing.is_symlink() and existing.is_file(),
                    "Unsafe cached binary",
                )
                require(
                    filecmp.cmp(existing, binary, shallow=False),
                    "Cached binary differs",
                )
                require(os.access(existing, os.X_OK), "Cached binary is not executable")
            else:
                stage.rename(cached)
            with tempfile.TemporaryDirectory(dir=store) as temp:
                switch = Path(temp) / "harness"
                switch.symlink_to(Path(".harness") / version / "harness")
                os.replace(switch, link)
        print(f"Installed harness {version} for {machine()} at {link}")


def main():
    parser = argparse.ArgumentParser(description="Install a verified Harness binary")
    choice = parser.add_mutually_exclusive_group(required=True)
    choice.add_argument("version", nargs="?")
    choice.add_argument("--rollback", metavar="VERSION")
    parser.add_argument(
        "--public-key",
        required=True,
        type=Path,
        help="Independently trusted release signing public key (PEM)",
    )
    parser.add_argument(
        "--from-dir", type=Path, help="Local archive and signed SHA256SUMS"
    )
    parser.add_argument("--bin-dir", type=Path, default=Path.home() / ".local/bin")
    try:
        install(parser.parse_args())
    except (
        OSError,
        ValueError,
        KeyError,
        sqlite3.Error,
        subprocess.SubprocessError,
        tarfile.TarError,
        EOFError,
    ) as error:
        parser.exit(1, f"Installation stopped. {error}\n")


if __name__ == "__main__":
    main()
