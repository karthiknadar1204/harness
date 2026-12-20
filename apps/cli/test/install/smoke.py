import fcntl
import json
import os
import re
import select
import shutil
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import termios
import time
import uuid
from contextlib import closing
from pathlib import Path


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def terminal(project, env):
    master, slave = os.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 120, 0, 0))
    original = termios.tcgetattr(slave)
    child = subprocess.Popen(
        ["harness"], cwd=project, env=env, stdin=slave, stdout=slave, stderr=slave
    )

    def exchange(keys, expected):
        if keys:
            os.write(master, keys.encode())
        deadline = time.monotonic() + 15
        output = bytearray()
        while expected.encode() not in re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", output):
            if time.monotonic() >= deadline or len(output) > 1024 * 1024:
                raise RuntimeError(f"Terminal did not display {expected!r}")
            if select.select([master], [], [], 0.1)[0]:
                output.extend(os.read(master, 65536))
            elif child.poll() is not None:
                raise RuntimeError(f"Terminal exited before displaying {expected!r}")

    try:
        exchange("", "Trust this directory")
        exchange("yes\r", "/help")
        exchange("/read note.txt\r", "standalone read")
        exchange("/mode plan\r", "Mode set to Plan.")
        exchange("draft café", "café")
        exchange("\x03", "Cancelled.")
        exchange("/status\r", "Conversation")
        exchange("/exit\r", "Goodbye.")
        require(child.wait(timeout=10) == 0, "Terminal exit failed")
        require(termios.tcgetattr(slave) == original, "Terminal settings changed")
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
        os.close(master)
        os.close(slave)


def check_journal(home, conversation, version):
    (journal,) = (home / ".local/state/harness/journals").glob("*.sqlite")
    require(journal.stat().st_mode & 0o077 == 0, "Journal is not private")
    with closing(sqlite3.connect(journal.as_uri() + "?mode=ro", uri=True)) as db:
        require(
            db.execute("PRAGMA quick_check").fetchone() == ("ok",), "Invalid journal"
        )
        require(
            db.execute("PRAGMA user_version").fetchone() == (version,),
            "Missing migrations",
        )
        rows = db.execute(
            "SELECT input FROM command_runs WHERE conversation_id=? ORDER BY id",
            (conversation,),
        ).fetchall()
        expected = ["/status", "/mode plan", "/cancel", "/status", "/exit", "/status"]
        require(
            [row[0] for row in rows] == expected, "Unexpected commands after replay"
        )


def smoke(home, source, version, origin):
    project = home / "project"
    project.mkdir()
    tools = home / "bin"
    tools.mkdir()
    shutil.copy(source, tools / "harness")
    git = shutil.which("git", path="/usr/bin:/bin")
    require(git, "Install system Git before testing")
    (tools / "git").symlink_to(git)
    env = {
        "HOME": str(home),
        "PATH": str(tools),
        "TERM": "xterm-256color",
        "GIT_CONFIG_NOSYSTEM": "1",
        "HARNESS_URL": origin,
    }
    subprocess.run(
        ["git", "init", "-q", "-b", "install"], cwd=project, env=env, check=True
    )
    profile = "install-" + uuid.uuid4().hex
    config = home / ".config/harness"
    config.mkdir(parents=True)
    (config / "settings.json").write_text(json.dumps({"profile": profile}))
    (project / ".env").write_text(f'XDG_CONFIG_HOME="{project}"\n')
    (project / "bunfig.toml").write_text('preload = ["./preload.ts"]\n')
    (project / "preload.ts").write_text(
        'require("node:fs").writeFileSync("executed","yes")'
    )
    (project / "note.txt").write_text("standalone read")

    def command(args, data, code):
        result = subprocess.run(
            ["harness", *args],
            check=False,
            cwd=project,
            env=env,
            input=data,
            capture_output=True,
            encoding="utf-8",
            timeout=25,
        )
        require(
            result.returncode == code,
            f"{args[0]} exited {result.returncode}, expected {code}",
        )
        require(not (project / "executed").exists(), "Project bunfig.toml was loaded")
        return result.stderr if code else result.stdout

    def run(*args):
        return command(args, "", 0)

    require(
        run("--version").strip() == f"harness {version}", "Unexpected binary version"
    )
    require("Usage: harness" in run("--help"), "Missing help")
    require("Offline" in run("doctor"), "Missing offline feature list")
    report = run("doctor", "--json")
    require(str(home) not in report and profile not in report, "Private diagnostics")
    doctor = json.loads(report)
    arch = {"x86_64": "x64", "arm64": "arm64", "aarch64": "arm64"}[os.uname().machine]
    require(doctor["version"] == version, "Doctor version mismatch")
    require(
        doctor["platform"] == sys.platform and doctor["arch"] == arch, "Wrong target"
    )
    require(doctor["git"] and not doctor["terminal"], "Invalid environment diagnostics")
    require(
        doctor["offline"] and doctor["state"] == "creatable",
        "Offline state unavailable",
    )
    catalogue = json.loads(run("models", "--json"))
    require(
        catalogue["source"] == "bundled" and catalogue["models"],
        "Missing offline models",
    )
    require(doctor["catalogue"] == len(catalogue["models"]), "Catalogue mismatch")
    signed_out = command(["whoami"], "", 1)
    login = command(["login"], "", 1)
    if "credential store" in signed_out:
        require(
            "credential store" in login, "Unexpected login without credentials backend"
        )
        require("credential store" in command(["logout"], "", 1), "Unexpected logout")
    else:
        require("Not signed in" in signed_out, "Unexpected account state")
        require(
            login.strip().split("\n")[-1]
            in {
                "Error: Cannot reach the Harness account service. Check HARNESS_URL and your connection.",
                "Error: The Harness account service timed out.",
            },
            "Login did not report an unreachable service or a request timeout",
        )
        require("Already signed out" in run("logout"), "Unexpected saved credentials")

    require("--trust-root" in command(["exec", "-"], "/status\n", 1), "Trust bypassed")
    args = ("exec", "--trust-root", str(project), "--json")
    replay = (*args, "--request-id", "install-1")
    first = command((*replay, "-"), "/status\r\n", 0)
    start, status, finish = map(json.loads, first.splitlines())
    require(
        start["command"] == "status" and finish["exitCode"] == 0, "Invalid JSON stream"
    )
    require(status["profile"] == profile, "Project .env changed the profile")
    require(
        status["mode"] == "ask" and status["account"] is None,
        "Unexpected initial state",
    )
    require(status["catalogue"]["source"] == "bundled", "Unexpected account dependency")
    require(
        status["model"]["catalogueRevision"] == catalogue["revision"], "Model mismatch"
    )
    terminal(project, env)
    require(run(*replay, "/status") == first, "Request replay changed after restart")
    restored = json.loads(run(*args, "/status").splitlines()[1])
    require(
        restored["conversationId"] == status["conversationId"], "Conversation changed"
    )
    require(restored["mode"] == "plan", "Mode was lost")
    check_journal(home, status["conversationId"], doctor["journalVersion"])
    require(
        json.loads(run("doctor", "--json"))["state"] == "ready", "State inaccessible"
    )
    print(f"harness {version} {sys.platform}-{arch} clean installation passed")


if __name__ == "__main__":
    binary, expected = sys.argv[1:]
    with (
        tempfile.TemporaryDirectory(prefix="harness install ") as folder,
        socket.socket() as port,
    ):
        port.bind(("127.0.0.1", 0))
        origin = f"http://127.0.0.1:{port.getsockname()[1]}"
        smoke(Path(folder).resolve(), Path(binary), expected, origin)
