import array
import fcntl
import os
import signal
import subprocess
import sys
import termios
import time


def disconnect(command):
    reader, writer = os.pipe()
    os.close(reader)
    try:
        return subprocess.run(command, stdout=writer, timeout=4).returncode
    finally:
        os.close(writer)


def interrupt(command):
    reader, writer = os.pipe()
    child = subprocess.Popen(command, stdin=reader)
    try:
        os.write(writer, b"private unfinished")
        pending = array.array("i", [1])
        deadline = time.monotonic() + 3
        while pending[0]:
            if time.monotonic() > deadline:
                raise TimeoutError("CLI did not consume the partial prompt")
            fcntl.ioctl(reader, termios.FIONREAD, pending)
            time.sleep(0.005)
        child.send_signal(signal.SIGINT)
        return child.wait(timeout=2)
    finally:
        os.close(reader)
        os.close(writer)
        if child.poll() is None:
            child.kill()
            child.wait()


actions = {"disconnect": disconnect, "interrupt": interrupt}
sys.exit(actions[sys.argv[1]](sys.argv[2:]))
