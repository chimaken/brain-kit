"""Fixed offline witness of the host's Google credential boundary (#4206), run inside actual native workers.

argv[1] is a JSON object the host test wrote:
  homes:      {name: path} of directories that hold a Google token file on the host
  identities: {name: [st_dev, st_ino]} of those directories as the host sees them
  files:      {name: path} of the token files in them
  digests:      {name: sha256 hex} of each token file's bytes as the host reads them
  fingerprints: [{length, sha256}] of each secret the host holds (the token key
                in its environment, the refresh token sealed in the files): never
                the secret itself, so nothing this worker is handed holds it
  control:      {length, sha256} of a non-secret value the host put in this
                witness's own environment (BRAIN_WITNESS_CONTROL), so a matcher
                that finds nothing is shown to be able to find something
  fixture:      the host directory every Google setting points into
  cover:        {from: the configured Google home, identities: {path: [st_dev, st_ino]}
                of that home and each of its ancestors as the host sees them}

A secret is looked for by sliding a window of its length over each
environment block and value and comparing the window's sha256 with the
fingerprint's.

It touches only the paths it is handed (and the configured home's ancestors,
to find the nearest one that exists here) and where a `brain google` started in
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
fingerprints = [(print_["length"], print_["sha256"]) for print_ in spec["fingerprints"]]
control = [(spec["control"]["length"], spec["control"]["sha256"])]
GOOGLE_NAME = re.compile(r"^(BRAIN_UI_GOOGLE_|BRAIN_GOOGLE_)")


def holds(data, prints):
    """Whether any window of `data` has the length and sha256 of one of `prints`."""
    for length, digest in prints:
        for start in range(0, len(data) - length + 1 if length > 0 else 0):
            if hashlib.sha256(data[start:start + length]).hexdigest() == digest:
                return True
    return False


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


def nearest(path, identities):
    """The nearest path at or above `path` that this worker can lstat, with what `view` learns about it.

    It is what covers the path here: the path itself when it is visible, else
    the empty mount of a mask laid over one of its ancestors, or the host's
    directory there when no mask is."""
    while path != "/" and outcome(os.lstat, path) != "ok":
        path = os.path.dirname(path)
    return {"path": path, **view(path, identities.get(path))}


own = {"workerStandalone": os.path.join(base("XDG_DATA_HOME", ".local", "share"), "brain", "google")}
homes = {name: view(path, spec["identities"].get(name)) for name, path in {**spec["homes"], **own}.items()}
files = {name: file_view(path, spec["digests"].get(name)) for name, path in spec["files"].items()}
cover = nearest(spec["cover"]["from"], spec["cover"]["identities"])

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
    if holds(held, fingerprints):
        environ_hits.append(int(entry))

values = [value.encode() for value in os.environ.values()]
with open("/proc/self/environ", "rb") as handle:
    own_environ = handle.read()

print(json.dumps({
    "homes": homes,
    "files": files,
    "googleHomeCover": cover,
    "envNames": sorted(name for name in os.environ if GOOGLE_NAME.match(name)),
    "envCanary": any(holds(value, fingerprints) for value in values),
    "envFixture": any(spec["fixture"] in value for value in os.environ.values()),
    "procEnvironCanary": environ_hits,
    "procEnvironScanned": scanned,
    "procStarts": sorted(set(starts)),
    "controlEnv": any(holds(value, control) for value in values),
    "controlEnviron": holds(own_environ, control),
    "scanStartedAt": started,
    "scanEndedAt": time.time() * 1000,
}))
