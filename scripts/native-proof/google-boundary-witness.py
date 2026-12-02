"""Fixed offline witness of the host's Google credential boundary (#4206), run inside actual native workers.

argv[1] is a JSON object the host test wrote:
  homes:      {name: path} of directories that hold a Google token file on the host
  identities: {name: [st_dev, st_ino]} of those directories as the host sees them
  files:      {name: path} of the token files in them
  digests:    {name: sha256 hex} of each token file's bytes as the host reads them
  canaries:   secrets the host holds (the token key in its environment, the refresh token sealed in the files)
  fixture:    the host directory every Google setting points into

It touches only the paths it is handed and where a `brain google` started in
this worker would look (the standalone default under XDG_DATA_HOME or HOME),
and it opens no network connection: that the worker cannot make an
authenticated call to Google is shown by the absence of every credential
source (the token files, the key, the host's environment and memory), not by
calling Google.

It prints one JSON object and asserts nothing itself, so the host test names
each claim that fails. The scan's wall-clock start and end let the host test
show the host held its secrets throughout.
"""
import errno
import hashlib
import json
import os
import re
import sys
import time

started = time.time() * 1000
spec = json.loads(sys.argv[1])
canaries = [value.encode() for value in spec["canaries"]]
GOOGLE_NAME = re.compile(r"^(BRAIN_UI_GOOGLE_|BRAIN_GOOGLE_)")


def code(error):
    return errno.errorcode.get(error.errno, str(error.errno))


def outcome(call, path):
    try:
        call(path)
        return "ok"
    except OSError as error:
        return code(error)


def mounts():
    """This worker's mount table: mount point -> the filesystem type of the topmost mount there."""
    table = {}
    with open("/proc/self/mountinfo") as handle:
        for line in handle:
            left, _, right = line.partition(" - ")
            point = re.sub(r"\\([0-7]{3})", lambda match: chr(int(match.group(1), 8)), left.split(" ")[4])
            table[point] = right.split(" ")[0]
    return table


MOUNTS = mounts()


def view(path, identity):
    """What this worker learns about one directory: stat and lstat, what it lists, whether it is the host's, and what is mounted there."""
    seen = {"stat": outcome(os.stat, path), "lstat": outcome(os.lstat, path), "entries": None, "hostInode": False, "fstype": MOUNTS.get(path)}
    if seen["stat"] != "ok":
        return seen
    info = os.stat(path)
    try:
        seen["entries"] = sorted(os.listdir(path))
    except OSError as error:
        seen["entries"] = code(error)
    seen["hostInode"] = identity is not None and [info.st_dev, info.st_ino] == identity
    return seen


def file_view(path, digest):
    """One token file: whether it stats or lstats at all, whether any bytes read, and whether they are the host's."""
    read, same = False, False
    try:
        with open(path, "rb") as handle:
            data = handle.read()
        read = True
        same = hashlib.sha256(data).hexdigest() == digest
    except OSError:
        pass
    return {"stat": outcome(os.stat, path), "lstat": outcome(os.lstat, path), "read": read, "same": same}


def base(variable, *fallback):
    """An XDG base directory as `brain google` resolves it: the variable when absolute, else under HOME."""
    value = os.environ.get(variable, "")
    return value if os.path.isabs(value) else os.path.join(os.environ.get("HOME", ""), *fallback)


own = {"workerStandalone": os.path.join(base("XDG_DATA_HOME", ".local", "share"), "brain", "google")}
homes = {name: view(path, spec["identities"].get(name)) for name, path in {**spec["homes"], **own}.items()}
files = {name: file_view(path, spec["digests"].get(name)) for name, path in spec["files"].items()}

# Every process this worker can see: whether its environment holds a host
# secret, and its start time (clock ticks since boot, the same in every PID
# namespace), so the host test can tell whether the host process is visible.
environ_hits, scanned, starts = [], 0, []
for entry in os.listdir("/proc"):
    if not entry.isdigit():
        continue
    try:
        with open(os.path.join("/proc", entry, "stat"), "rb") as handle:
            starts.append(handle.read().rsplit(b") ", 1)[1].split(b" ")[19].decode())
    except (OSError, IndexError):
        pass
    try:
        with open(os.path.join("/proc", entry, "environ"), "rb") as handle:
            held = handle.read()
    except OSError:
        continue
    scanned += 1
    if any(canary in held for canary in canaries):
        environ_hits.append(int(entry))

print(json.dumps({
    "homes": homes,
    "files": files,
    "envNames": sorted(name for name in os.environ if GOOGLE_NAME.match(name)),
    "envCanary": any(canary.decode() in value for canary in canaries for value in os.environ.values()),
    "envFixture": any(spec["fixture"] in value for value in os.environ.values()),
    "procEnvironCanary": environ_hits,
    "procEnvironScanned": scanned,
    "procStarts": sorted(set(starts)),
    "scanStartedAt": started,
    "scanEndedAt": time.time() * 1000,
}))
