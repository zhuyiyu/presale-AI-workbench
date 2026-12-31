"""Cross-platform exclusive file locks for the news collectors.

POSIX platforms use ``fcntl.flock``. Windows has no ``fcntl`` module, so the
same advisory lock semantics are implemented with ``msvcrt.locking`` on one
byte at offset 0 of the lock file.
"""

import errno
import os
import time

try:
    import fcntl
except ImportError:  # pragma: no cover - exercised on Windows
    fcntl = None

try:
    import msvcrt
except ImportError:  # pragma: no cover - exercised on POSIX
    msvcrt = None

_CONTENTION_ERRNOS = {
    errno.EACCES,
    errno.EAGAIN,
    errno.EDEADLK,
    getattr(errno, "EWOULDBLOCK", errno.EAGAIN),
}


def _acquire_windows(handle, blocking):
    fd = handle.fileno()
    while True:
        os.lseek(fd, 0, os.SEEK_SET)
        try:
            msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
            return
        except OSError as exc:
            if exc.errno not in _CONTENTION_ERRNOS:
                raise
            if not blocking:
                raise BlockingIOError(
                    errno.EWOULDBLOCK, "file is already locked"
                ) from exc
            time.sleep(0.05)


def acquire_exclusive(handle, *, blocking=True):
    """Acquire an exclusive lock on an open file handle.

    With ``blocking=False`` contention raises ``BlockingIOError``, matching
    ``fcntl.flock(..., LOCK_EX | LOCK_NB)``. With ``blocking=True`` the caller
    waits until the lock is available.
    """
    if fcntl is not None:
        flags = fcntl.LOCK_EX
        if not blocking:
            flags |= fcntl.LOCK_NB
        fcntl.flock(handle.fileno(), flags)
        return
    if msvcrt is not None:
        _acquire_windows(handle, blocking)
        return
    raise RuntimeError("no supported file locking module available")


def release(handle):
    """Release a lock previously acquired with :func:`acquire_exclusive`."""
    if fcntl is not None:
        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        return
    if msvcrt is not None:
        fd = handle.fileno()
        os.lseek(fd, 0, os.SEEK_SET)
        msvcrt.locking(fd, msvcrt.LK_UNLCK, 1)
        return
    raise RuntimeError("no supported file locking module available")
