#!/usr/bin/env python3
"""Backend of the Welcome widget (python3 standard library only).

Usage: welcome.py STATE_DIR EXAMPLES_DIR COMMAND [ARG]      (the widget's exec sources call this; every command prints JSON)
  status       {"background": bool, "hosts": "asked"|"missing"}  what the widget needs to decide which questions to show
  random       open the Wallpaper shuffle widget and start its download job (it sets the new photo as the background itself);
               {"ok", "msg"}, returns at once
  job          progress of that job: {"state": "none"|"running"|"done"|"error", "msg"}
  thumb        the current background as a data URL for the preview ({"url": ""} when none or over 4 MB)
  clear        remove the background
  upload ARG   a photo in pieces: "B <base64>" starts, "A <base64>" appends, "C" decodes and sets it as the background
  host NAME    add a host name to <state>/allowed-hosts (takes effect when Hatch restarts)
  hostskip     record that the host question was answered with "skip" (a comment-only allowed-hosts file)
  close        close the Welcome window ("Get started"); it opens again on the next start
  dismiss      "Don't show again": writes <state>/welcome-hidden and closes the Welcome window

The background is always set through the `hatch` command (it must be on the server's PATH), like the Wallpaper shuffle widget.
EXAMPLES_DIR is kept for the widget.json placeholder; the Wallpaper shuffle copy in STATE_DIR/widgets does the downloading.
"""
import base64
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
HIDDEN_FILE = 'welcome-hidden'
HOSTS_HEADER = '# Host names allowed to reach Hatch: one per line; *.suffix wildcards allowed. IP addresses and localhost always work.\n'
LABEL = re.compile(r'^[a-z0-9]([a-z0-9-]*[a-z0-9])?$')
MAX_UPLOAD = 25 * 1024 * 1024


class Fail(Exception):
    """A readable reason, shown in the widget."""


def out(obj):
    sys.stdout.write(json.dumps(obj))


def hatch(state, *args):
    exe = shutil.which('hatch')
    if not exe:
        raise Fail('the hatch command is not on the server PATH; install it (install.sh) or use `hatch set background IMAGE` by hand')
    r = subprocess.run([exe, *args, '--state', state], capture_output=True, text=True, timeout=20)
    if r.returncode != 0:
        raise Fail('hatch %s failed: %s' % (args[0], (r.stderr.strip() or r.stdout.strip() or 'exit %d' % r.returncode)[:200]))
    return r.stdout


def has_background(state):
    return bool(glob.glob(os.path.join(state, 'background.*')))


def normalize_host(text):
    """`example.com`, `*.example.com` or a pasted URL -> an allowed-hosts entry; raises Fail with a fix hint."""
    h = re.sub(r'/.*$', '', re.sub(r'^[a-z]+://', '', str(text or '').strip().lower()))
    if h.startswith('['):
        raise Fail('give a host name; IP addresses are always allowed and need no entry')
    h = re.sub(r':\d+$', '', h)
    if not h:
        raise Fail('empty host name')
    if re.match(r'^\d+(\.\d+){3}$', h):
        raise Fail('IP addresses are always allowed and need no entry; give a host name')
    body = h[2:] if h.startswith('*.') else h
    if len(body) > 253 or not all(len(p) <= 63 and LABEL.match(p) for p in body.split('.')):
        raise Fail('"%s" is not a valid host name; use letters, digits, dots and dashes, e.g. box.example.com or *.example.com' % text.strip())
    return h


def cmd_status(state):
    out({'background': has_background(state), 'hosts': 'asked' if os.path.exists(os.path.join(state, 'allowed-hosts')) else 'missing'})


def shuffle_script(state):
    return os.path.join(state, 'widgets', 'wallpaper-shuffle', 'wallpaper.py')


def cmd_random(state):
    """Opens the Wallpaper shuffle widget and starts its download job, which sets the new photo as the background itself."""
    try:
        hatch(state, 'widget', 'open', 'wallpaper-shuffle')  # also makes the copy in <state>/widgets on first use
    except subprocess.TimeoutExpired:
        raise Fail('opening the Wallpaper shuffle widget took too long; try again')
    script = shuffle_script(state)
    if not os.path.isfile(script):
        raise Fail('the Wallpaper shuffle widget is not installed (%s missing); update Hatch' % script)
    subprocess.run([sys.executable, script, state, 'fetch'], capture_output=True, text=True, timeout=15)
    out({'ok': True})


def cmd_job(state):
    """Progress of that download job: {"state": "none"|"running"|"done"|"error", "msg"}."""
    try:
        with open(os.path.join(os.path.dirname(shuffle_script(state)), 'data', 'job.json')) as f:
            j = json.load(f)
    except (OSError, ValueError):
        j = {}
    st = j.get('state') if j.get('state') in ('running', 'done', 'error') else 'none'
    if st == 'running' and time.time() - float(j.get('started') or 0) > 300:
        st = 'error'
    out({'state': st, 'msg': str(j.get('msg') or j.get('step') or '')})


def cmd_thumb(state):
    """The current background as a data URL for a small preview ("" when there is none or it is over 4 MB)."""
    files = sorted(glob.glob(os.path.join(state, 'background.*')))
    mime = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp'}
    if not files or os.path.getsize(files[0]) > 4 * 1024 * 1024 or os.path.splitext(files[0])[1].lower() not in mime:
        return out({'url': ''})
    with open(files[0], 'rb') as f:
        out({'url': 'data:%s;base64,%s' % (mime[os.path.splitext(files[0])[1].lower()], base64.b64encode(f.read()).decode())})


def cmd_upload(state, arg):
    part = os.path.join(HERE, 'data', 'upload.b64')
    op, _, data = arg.partition(' ')
    os.makedirs(os.path.dirname(part), exist_ok=True)
    if op in ('B', 'A'):
        if op == 'A' and os.path.getsize(part) > MAX_UPLOAD * 4 // 3:
            raise Fail('the photo is too large (over 25 MB)')
        with open(part, 'w' if op == 'B' else 'a') as f:
            f.write(data)
    elif op == 'C':
        scratch = tempfile.mkdtemp(prefix='hatch-welcome-')
        try:
            try:
                with open(part) as f:
                    raw = base64.b64decode(f.read(), validate=True)
            except (OSError, ValueError):
                raise Fail('the photo arrived damaged; try again')
            if len(raw) > MAX_UPLOAD:
                raise Fail('the photo is too large (over 25 MB)')
            img = os.path.join(scratch, 'photo')
            with open(img, 'wb') as f:
                f.write(raw)
            hatch(state, 'set', 'background', img)
        finally:
            shutil.rmtree(scratch, ignore_errors=True)
            try:
                os.remove(part)
            except OSError:
                pass
    else:
        raise Fail('unknown upload step')
    out({'ok': True})


def cmd_host(state, arg):
    host = normalize_host(arg)
    file = os.path.join(state, 'allowed-hosts')
    try:
        with open(file) as f:
            text = f.read()
    except OSError:
        text = None
    if text is not None and host in [l.split('#')[0].strip().lower() for l in re.split(r'[,\n]', text)]:
        return out({'ok': True, 'host': host})
    add = (HOSTS_HEADER if text is None else '' if not text or text.endswith('\n') else '\n') + host + '\n'
    with open(file, 'a', opener=lambda p, fl: os.open(p, fl, 0o600)) as f:
        f.write(add)
    out({'ok': True, 'host': host})


def cmd_hostskip(state):
    file = os.path.join(state, 'allowed-hosts')
    if not os.path.exists(file):
        with open(file, 'w', opener=lambda p, fl: os.open(p, fl, 0o600)) as f:
            f.write(HOSTS_HEADER)
    out({'ok': True})


def cmd_dismiss(state):
    with open(os.path.join(state, HIDDEN_FILE), 'w') as f:
        f.write('hidden by "Don\'t show again"; `hatch welcome --reset` removes this file\n')
    try:
        hatch(state, 'widget', 'close', 'welcome')  # best effort: the choice is saved either way
    except (Fail, subprocess.TimeoutExpired):
        pass
    out({'ok': True})


def main(argv):
    if len(argv) < 4:
        sys.stderr.write('usage: welcome.py STATE_DIR EXAMPLES_DIR status|random|job|thumb|clear|upload|host|hostskip|close|dismiss [ARG]\n')
        return 2
    state, examples, cmd = argv[1], argv[2], argv[3]
    arg = argv[4] if len(argv) > 4 else ''
    try:
        if cmd == 'status':
            cmd_status(state)
        elif cmd == 'random':
            cmd_random(state)
        elif cmd == 'job':
            cmd_job(state)
        elif cmd == 'thumb':
            cmd_thumb(state)
        elif cmd == 'clear':
            hatch(state, 'set', 'background', 'none'); out({'ok': True})
        elif cmd == 'upload':
            cmd_upload(state, arg)
        elif cmd == 'host':
            cmd_host(state, arg)
        elif cmd == 'hostskip':
            cmd_hostskip(state)
        elif cmd == 'dismiss':
            cmd_dismiss(state)
        elif cmd == 'close':
            hatch(state, 'widget', 'close', 'welcome'); out({'ok': True})
        else:
            raise Fail('unknown command %s' % cmd)
    except Fail as e:
        out({'ok': False, 'msg': str(e)})
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
