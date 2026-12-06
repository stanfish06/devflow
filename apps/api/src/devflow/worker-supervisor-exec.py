"""Run workerd with exclusive ownership of its state directory and an API lifetime pipe."""

import fcntl
import os
import select
import signal
import sys
import time


def watch_api(runtime_pid):
    # Only workerd keeps the lock and the control/output pipes across exec.
    os.close(1)
    os.close(2)
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    while os.getppid() == runtime_pid:
        ready, _, _ = select.select([0], [], [], 1)
        if ready and not os.read(0, 4096):
            # This group contains only workerd and this watcher. Its ID cannot be reused while we are in it.
            os.killpg(0, signal.SIGTERM)
            deadline = time.monotonic() + 2
            while os.getppid() == runtime_pid and time.monotonic() < deadline:
                time.sleep(0.05)
            if os.getppid() == runtime_pid:
                os.killpg(0, signal.SIGKILL)
            break
    os._exit(0)


def main():
    # The API starts a new process group before invoking this launcher.
    if os.getpgrp() != os.getpid():
        raise RuntimeError("The supervisor needs a dedicated process group")
    lock_fd = os.open(".supervisor.lock", os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        sys.exit("Another workerd supervisor owns this state directory")
    os.set_inheritable(lock_fd, True)
    runtime_pid = os.getpid()
    if os.fork() == 0:
        os.close(lock_fd)
        watch_api(runtime_pid)
    with open(os.devnull, "rb") as devnull:
        os.dup2(devnull.fileno(), 0)
    os.execv(sys.argv[1], sys.argv[1:])


if __name__ == "__main__":
    main()
