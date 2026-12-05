#!/usr/bin/env python3
"""Minimal POSIX PTY bridge for Orca Workbench embedded terminal (zero native addons)."""

import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios


def set_winsize(fd: int, rows: int, cols: int) -> None:
    rows = max(4, min(200, int(rows)))
    cols = max(10, min(500, int(cols)))
    winsize = struct.pack("HHHH", rows, cols, 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)


def main() -> int:
    shell = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else os.environ.get("SHELL", "/bin/zsh")
    cols = int(sys.argv[2]) if len(sys.argv) > 2 else 90
    rows = int(sys.argv[3]) if len(sys.argv) > 3 else 24

    ctl_fd = 3
    has_ctl = True
    try:
        os.fstat(ctl_fd)
    except OSError:
        has_ctl = False

    pid, master_fd = pty.fork()
    if pid == 0:
        if has_ctl:
            try:
                os.close(ctl_fd)
            except OSError:
                pass
        os.environ["TERM"] = os.environ.get("TERM") or "xterm-256color"
        os.environ["COLORTERM"] = "truecolor"
        argv = [shell, "-i"]
        try:
            os.execvp(shell, argv)
        except OSError:
            os.execvp("/bin/sh", ["/bin/sh", "-i"])
        return 127

    try:
        set_winsize(master_fd, rows, cols)
    except OSError:
        pass

    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()
    stdin_open = True
    ctl_buf = b""
    child_terminated = False

    def handle_term(_signum, _frame):
        nonlocal child_terminated
        child_terminated = True
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass

    signal.signal(signal.SIGTERM, handle_term)
    signal.signal(signal.SIGHUP, handle_term)

    try:
        while True:
            watch_fds = [master_fd]
            if stdin_open:
                watch_fds.append(stdin_fd)
            if has_ctl:
                watch_fds.append(ctl_fd)

            try:
                readable, _, _ = select.select(watch_fds, [], [], 0.25)
            except InterruptedError:
                continue
            except ValueError:
                break

            if master_fd in readable:
                try:
                    data = os.read(master_fd, 16384)
                except OSError as err:
                    if err.errno in (errno.EIO, errno.EBADF):
                        break
                    raise
                if not data:
                    break
                offset = 0
                while offset < len(data):
                    written = os.write(stdout_fd, data[offset:])
                    offset += written

            if stdin_open and stdin_fd in readable:
                try:
                    in_data = os.read(stdin_fd, 8192)
                except OSError:
                    in_data = b""
                if not in_data:
                    stdin_open = False
                else:
                    try:
                        os.write(master_fd, in_data)
                    except OSError:
                        break

            if has_ctl and ctl_fd in readable:
                try:
                    chunk = os.read(ctl_fd, 4096)
                except OSError:
                    chunk = b""
                if not chunk:
                    has_ctl = False
                else:
                    ctl_buf += chunk
                    while b"\n" in ctl_buf:
                        line, ctl_buf = ctl_buf.split(b"\n", 1)
                        text = line.decode("utf-8", errors="ignore").strip()
                        if not text:
                            continue
                        try:
                            msg = json.loads(text)
                            if msg.get("type") == "resize":
                                set_winsize(master_fd, msg.get("rows", rows), msg.get("cols", cols))
                                os.kill(pid, signal.SIGWINCH)
                        except Exception:
                            pass

            if child_terminated:
                break
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass

    try:
        _, status = os.waitpid(pid, 0)
        if os.WIFEXITED(status):
            return os.WEXITSTATUS(status)
        if os.WIFSIGNALED(status):
            return 128 + os.WTERMSIG(status)
    except ChildProcessError:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
