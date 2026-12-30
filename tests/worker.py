"""Worker-boundary fixture. This program never reads spreadsheet files."""
import json
import sys
import time

assert sys.flags.isolated
if json.load(sys.stdin).get('flood'):
    sys.stdout.buffer.write(b'x' * (256 * 1024 + 1))
    sys.stdout.buffer.flush()
time.sleep(30)
