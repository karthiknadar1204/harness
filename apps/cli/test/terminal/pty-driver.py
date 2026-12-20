import fcntl
import json
import os
import re
import select
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time


def resize(fd, columns):
    size = struct.pack("HHHH", 32, columns, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, size)


def drive(actions):
    master, slave = os.openpty()
    resize(slave, 100)
    original = termios.tcgetattr(slave)
    child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave)
    output = bytearray()

    def receive(timeout):
        if select.select([master], [], [], timeout)[0]:
            chunk = os.read(master, 65536)
            output.extend(chunk)
            return bool(chunk)
        return False

    def wait_for(pattern, start, timeout):
        deadline = time.monotonic() + timeout
        while True:
            rendered = re.sub(rb"\x1b\[[0-?]*[ -/]*[@-~]", b"", output[start:])
            match = re.search(pattern, rendered)
            if match:
                return match
            if not receive(0.05) and child.poll() is not None and not receive(0):
                raise RuntimeError(f"CLI stopped before displaying {pattern!r}")
            if time.monotonic() >= deadline:
                raise TimeoutError(f"CLI failed to display {pattern!r}")

    def review(tool, start):
        first = wait_for(rb"Page 1 of (\d+)(?=\D)", start, 5)
        pages = int(first.group(1))
        for page in range(2, pages + 1):
            start = len(output)
            os.write(master, b"\x1b[B")
            wait_for(f"Page {page} of {pages}".encode(), start, 3)
        wait_for(re.escape(f"y Approve once · {tool}  n/Esc Deny".encode()), start, 3)
        return start

    try:
        start = 0
        for action in actions:
            if "expect" in action:
                wait_for(re.escape(action["expect"].encode()), start, action.get("timeout", 3))
                continue
            if "review" in action:
                start = review(action["review"], start)
                continue
            start = len(output)
            if "send" in action:
                os.write(master, action["send"].encode())
            elif "columns" in action:
                resize(slave, action["columns"])
                child.send_signal(signal.SIGWINCH)
            elif "signal" in action:
                child.send_signal(signal.Signals[action["signal"]])
            elif "write" in action:
                name = action["write"]["path"]
                if not name or os.path.basename(name) != name or name in (".", ".."):
                    raise ValueError("Expected a fixture file name")
                with tempfile.NamedTemporaryFile(
                    mode="w", encoding="utf-8", dir=".", delete=False
                ) as entry:
                    entry.write(action["write"]["text"])
                os.replace(entry.name, name)
            elif "exec" in action:
                subprocess.run(
                    [sys.argv[1], "exec", "--trust-root", os.getcwd(), action["exec"]],
                    check=True,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    timeout=2,
                )
            else:
                raise ValueError(action)
        deadline = time.monotonic() + 3
        while child.poll() is None:
            if time.monotonic() >= deadline:
                raise TimeoutError("CLI did not exit")
            receive(0.02)
        while receive(0):
            pass
        if child.returncode == -signal.SIGKILL and actions[-1].get("signal") == "SIGKILL":
            return 128 + signal.SIGKILL
        if termios.tcgetattr(slave) != original:
            raise RuntimeError("CLI did not restore the terminal settings")
        if output.rfind(b"\x1b[?2004h") > output.rfind(b"\x1b[?2004l"):
            raise RuntimeError("CLI left bracketed paste enabled")
        if output.rfind(b"\x1b[?25l") > output.rfind(b"\x1b[?25h"):
            raise RuntimeError("CLI left the cursor hidden")
        return child.returncode
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
        sys.stdout.buffer.write(output)
        os.close(master)
        os.close(slave)


sys.exit(drive(json.load(sys.stdin)))
