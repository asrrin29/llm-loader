#!/usr/bin/env python3
"""Fill in missing required_mem_mb entries in a loader config, in place.

A config is JSONC - it has comments that explain where each number came from, which
is the part worth keeping. So this inserts only what is missing and never rewrites
the block. Run it against a copy first, or let it print what it would add.

    python3 tools/set-memory-floors.py /etc/llm-loader/loader.jsonc
    python3 tools/set-memory-floors.py /etc/llm-loader/loader.jsonc --dry-run
    python3 tools/set-memory-floors.py loader.jsonc --set strata=40000 --set maya-glm=52000

Values default to a single conservative floor for every declared engine. Prefer
measured ones: load an engine alone and diff MemAvailable before and after.

Exits non-zero if the config has no required_mem_mb block at all, rather than
guessing where to put one.
"""
import argparse
import re
import sys

# One value for every engine: they are the same class of engine on the same box,
# and inventing per-engine numbers without measuring each one is false precision.
# Derived from tools/llm-loader-host-probe.txt on tbr-llm02:
#   MemTotal 64508564 kB (62996 MB), MemAvailable 7687016 kB (7506 MB) with strata
#   resident. 50000 leaves ~13 GB of headroom and is well under what a clean stop
#   should restore, so it will not spuriously refuse a swap.
DEFAULT_FLOOR = 50000


def parse_args(argv):
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("config", help="path to loader.jsonc")
    p.add_argument("--dry-run", action="store_true", help="report what would change; write nothing")
    p.add_argument(
        "--set",
        action="append",
        default=[],
        metavar="ENGINE=MB",
        help="floor for one engine; repeatable. Engines not named fall back to the default.",
    )
    p.add_argument(
        "--default",
        type=int,
        default=DEFAULT_FLOOR,
        help=f"floor for engines not named with --set (default {DEFAULT_FLOOR})",
    )
    return p.parse_args(argv)


def main(argv):
    args = parse_args(argv)

    overrides = {}
    for item in args.set:
        if "=" not in item:
            sys.exit(f"--set expects ENGINE=MB, got {item!r}")
        name, _, value = item.partition("=")
        if not value.isdigit():
            sys.exit(f"--set {name}: MB must be a whole number, got {value!r}")
        overrides[name] = int(value)

    try:
        src = open(args.config).read()
    except OSError as err:
        sys.exit(f"cannot read {args.config}: {err}")

    # Engines declared in the config, not just the ones this script knows about -
    # a fourth engine added later needs a floor too, and that is exactly the case
    # that gets forgotten.
    declared = re.findall(r'"engines"\s*:\s*\[(.*?)\n  \]', src, re.S)
    names = []
    if declared:
        names = re.findall(r'"name"\s*:\s*"([^"]+)"', declared[0])
    if not names:
        sys.exit("could not find any engines[] entries in the config - is this a loader config?")

    floors = {name: overrides.get(name, args.default) for name in names}

    block = re.search(r'"required_mem_mb"\s*:\s*\{(.*?)\}', src, re.S)
    if not block:
        sys.exit('no "required_mem_mb" block found. Add one under "policy" and re-run - '
                 "this script inserts, it does not decide where a new block belongs.")

    body = block.group(1)
    have = {k for k in re.findall(r'"([A-Za-z0-9_-]+)"\s*:\s*\d+', body)}
    missing = {k: v for k, v in floors.items() if k not in have}
    stale = {k for k in re.findall(r'"([A-Za-z0-9_-]+)"\s*:\s*\d+', body) if k not in floors}

    if not missing:
        print("nothing to add: every declared engine already has a floor")
        for k in re.findall(r'"([A-Za-z0-9_-]+)"\s*:\s*(\d+)', body):
            print(f"  {k[0]:<12} {k[1]} MB")
        if stale:
            print(f"note: {', '.join(sorted(stale))} has a floor but is not a declared engine; "
                  "the loader rejects that at startup - remove it")
        return 0

    if not have:
        # Empty block: build its contents from scratch, comma-separated and with no
        # trailing comma - JSONC rejects one, and the loader would then refuse a
        # config this script just wrote.
        lines = [f'      "{k}": {floors[k]}' for k in floors]
        new_body = "\n" + ",\n".join(lines) + "\n    "
    else:
        last = None
        for em in re.finditer(r'"[A-Za-z0-9_-]+"\s*:\s*\d+', body):
            last = em
        insert = "".join(f',\n      "{k}": {v}' for k, v in missing.items())
        new_body = body[: last.end()] + insert + body[last.end():]

    out = src[: block.start(1)] + new_body + src[block.end(1):]

    print(("would add" if args.dry_run else "added") + ": " + ", ".join(f"{k}={v}" for k, v in missing.items()))
    if stale:
        print(f"note: not a declared engine, remove it: {', '.join(sorted(stale))}")
    if args.dry_run:
        print("no file written (--dry-run)")
        return 0

    open(args.config, "w").write(out)
    print(f"wrote {args.config}")
    print("verify it parses:  llm-loader <path>  (a bad config fails at startup, naming the line)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
