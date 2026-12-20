import hashlib
import json
import platform
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
from contextlib import closing
from pathlib import Path

repo = Path(__file__).resolve().parents[4]
installer = repo / "scripts/release/install.py"
old = "0.1.0"
new = json.loads((repo / "apps/cli/package.json").read_text())["version"]


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def verify(home, previous, archive):
    project = home / "project"
    project.mkdir()
    releases = home / "releases"
    releases.mkdir()
    state = home / "state"
    cli = home / ".local/bin/harness"
    env = {
        "HOME": str(home),
        "PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
        "XDG_STATE_HOME": str(state),
        "XDG_CONFIG_HOME": str(home / "config"),
        "XDG_CACHE_HOME": str(home / "cache"),
        "HARNESS_URL": "invalid",
    }

    def run(args, data, rejection):
        result = subprocess.run(
            args,
            cwd=project,
            env=env,
            input=data,
            encoding="utf-8",
            capture_output=True,
            timeout=90,
            check=False,
        )
        if rejection:
            require(
                result.returncode == 1 and rejection in result.stderr,
                f"Expected {rejection!r}, received {result.returncode} {result.stderr}",
            )
        else:
            require(result.returncode == 0, f"{args[0]} failed: {result.stderr}")
        return result.stdout

    def openssl(*args):
        run(["openssl", *args], "", None)

    private = home / "private.pem"
    public = home / "public.pem"
    openssl("genrsa", "-out", private, "2048")
    openssl("rsa", "-in", private, "-pubout", "-out", public)
    manifest = releases / "SHA256SUMS"
    signature = releases / "SHA256SUMS.sig"

    def sign(asset):
        digest = hashlib.sha256(asset.read_bytes()).hexdigest()
        manifest.write_text(f"{digest}  {asset.name}\n", encoding="ascii")
        openssl("dgst", "-sha256", "-sign", private, "-out", signature, manifest)

    def install(options, rejection, expected):
        run(
            [sys.executable, "-I", installer, "--public-key", public, *options],
            "",
            rejection,
        )
        require(cli.is_symlink(), "Missing active version")
        require(
            run([cli, "--version"], "", None).strip() == f"harness {expected}",
            "Active binary changed",
        )

    def execute(key, prompt):
        return run(
            [
                cli,
                "exec",
                "--trust-root",
                project,
                "--json",
                "--request-id",
                key,
                prompt,
            ],
            "",
            None,
        )

    def queue():
        return json.loads(
            run(
                [cli, "queue", "--trust-root", project, "--request-id", "receipt"],
                "Check the receipt calculation.",
                None,
            )
        )

    arch = {"x86_64": "x64", "arm64": "arm64", "aarch64": "arm64"}[platform.machine()]
    suffix = f"{sys.platform}-{arch}.tar.gz"
    first = releases / f"harness-{old}-{suffix}"
    candidate = releases / f"harness-{new}-{suffix}"
    initial = [old, "--from-dir", releases]
    upgrade = [new, "--from-dir", releases]
    rollback = ["--rollback", old]
    with tarfile.open(first, mode="w:gz", compresslevel=1) as output:
        output.add(previous, arcname="harness")
    sign(first)
    install(initial, None, old)
    before = execute("before", "/status")
    install(initial, None, old)
    require(execute("before", "/status") == before, "Reinstall changed request replay")

    shutil.copyfile(first, candidate)
    sign(candidate)
    valid = signature.read_bytes()
    signature.write_bytes(b"invalid")
    install(upgrade, "Invalid release signature", old)
    signature.write_bytes(valid)
    with candidate.open("ab") as out:
        out.write(b"changed")
    install(upgrade, "Archive checksum mismatch", old)
    shutil.copyfile(first, candidate)
    install(upgrade, "Unexpected version", old)
    require(
        execute("before", "/status") == before, "Failed upgrade changed local state"
    )

    execute("edit-mode", "/mode plan")
    edited = execute("edited", "/status")
    pending = queue()
    require(
        pending["status"] == "claimed" and not pending["replayed"],
        "Invalid pending operation",
    )

    shutil.copyfile(archive, candidate)
    sign(candidate)
    install(upgrade, None, new)
    install(initial, "Use --rollback", new)

    cached_signature = cli.parent / ".harness" / old / signature.name
    valid = cached_signature.read_bytes()
    cached_signature.write_bytes(b"changed")
    install(rollback, "Invalid release signature", new)
    cached_signature.write_bytes(valid)
    install(rollback, None, old)
    require(execute("edited", "/status") == edited, "Rollback lost updated state")
    status = json.loads(execute("restored", "/status").splitlines()[1])
    require(status["mode"] == "plan", "Rollback revived the old conversation mode")
    require(
        queue() == {**pending, "replayed": True},
        "Rollback repeated the pending operation",
    )

    install(upgrade, None, new)
    require(execute("before", "/status") == before, "Upgrade changed request replay")
    require(execute("edited", "/status") == edited, "Migration lost updated state")
    (journal,) = (state / "harness/journals").glob("*.sqlite")
    backup = journal.with_name(journal.name + ".v14.backup")
    require(backup.is_file(), "Missing pre-migration backup")
    with closing(sqlite3.connect(backup.as_uri() + "?mode=ro", uri=True)) as db:
        require(db.execute("PRAGMA user_version").fetchone()[0] == 14, "Invalid backup")
    supported = json.loads(run([cli, "doctor", "--json"], "", None))["journalVersion"]
    require(supported > 14, "Expected the new journal schema")
    install(rollback, "Incompatible journal", new)
    with closing(sqlite3.connect(journal.as_uri() + "?mode=ro", uri=True)) as db:
        require(
            db.execute("PRAGMA user_version").fetchone()[0] == supported,
            "Rollback rewrote the journal",
        )
    require(
        queue() == {**pending, "replayed": True},
        "Rejected rollback repeated the pending operation",
    )
    print(
        f"Signed installation, upgrade rejection, replay and rollback passed for {sys.platform}-{arch}"
    )


if __name__ == "__main__":
    previous, archive = sys.argv[1:]
    with tempfile.TemporaryDirectory(prefix="harness rollback ") as folder:
        verify(
            Path(folder).resolve(),
            Path(previous).resolve(strict=True),
            Path(archive).resolve(strict=True),
        )
