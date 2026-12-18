"""Find in Files for a prepared BinOutput folder: ripgrep when it is installed, a bounded Python scan otherwise.

Every search is capped in time, matches and files, and a semaphore limits how many run at once, so
the hosted site stays responsive when many anonymous visitors search a multi-gigabyte BinOutput.
"""
from collections.abc import Callable
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import threading
from time import monotonic


MAX_QUERY = 200
MAX_FILE_SIZE = 16 * 1048576
PREVIEW = 160
CONTEXT = 40


class SearchBusy(Exception):
    '''Too many searches are already running.'''


@dataclass(frozen=True)
class Limits:
    max_matches: int = 1000
    max_files: int = 200
    per_file: int = 50
    timeout: float = 30.0
    # ripgrep worker threads; 0 lets ripgrep decide.
    threads: int = 0
    # Python's re can backtrack for minutes on a hostile pattern and cannot be interrupted, so the
    # hosted site only accepts regular expressions when ripgrep (which runs in linear time) is installed.
    python_regex: bool = True


def find_ripgrep() -> str | None:
    configured = os.environ.get('PAINMELO_RG')
    if configured:
        return configured if Path(configured).is_file() else None
    return shutil.which('rg')


def preview(line: str, start: int, end: int) -> dict:
    '''A short, left-trimmed excerpt of `line` around the match at [start, end).'''
    stripped = len(line) - len(line.lstrip())
    begin = max(stripped, start - CONTEXT) if end - stripped > PREVIEW else stripped
    text = line[begin:begin + PREVIEW].rstrip('\r\n')
    return {'preview': text, 'start': start - begin, 'end': min(end, begin + len(text)) - begin,
            'prefix': begin > stripped, 'suffix': begin + PREVIEW < len(line.rstrip('\r\n'))}


class Results:
    def __init__(self, limits: Limits):
        self.limits = limits
        self.files: dict[str, list[dict]] = {}
        self.matches = 0
        self.truncated = False

    @property
    def full(self) -> bool:
        return self.matches >= self.limits.max_matches

    def add(self, key: str, line_number: int, line: str, start: int, end: int, text: str) -> bool:
        '''Records one match; returns False once no more fit.'''
        if self.full:
            self.truncated = True
            return False
        found = self.files.get(key)
        if found is None:
            if len(self.files) >= self.limits.max_files:
                self.truncated = True
                return False
            found = self.files[key] = []
        if len(found) >= self.limits.per_file:
            return True
        found.append({'line': line_number, 'column': start, 'text': text[:MAX_QUERY * 4], **preview(line, start, end)})
        self.matches += 1
        return True

    def result(self, engine: str, timed_out: bool, started: float) -> dict:
        files = [{'key': key, 'matches': matches, 'more': len(matches) >= self.limits.per_file}
                 for key, matches in sorted(self.files.items(), key=lambda item: item[0].casefold())]
        return {'files': files, 'matches': self.matches, 'truncated': self.truncated, 'timed_out': timed_out,
                'engine': engine, 'elapsed': round(monotonic() - started, 3)}


class FileSearch:
    def __init__(self, limits: Limits = Limits(), concurrent: int = 2, ripgrep: str | None = None):
        self.limits = limits
        self.slots = threading.BoundedSemaphore(concurrent)
        self.ripgrep = ripgrep if ripgrep is not None else find_ripgrep()

    def search(self, root: Path, query: str, *, case: bool = False, word: bool = False, regex: bool = False) -> dict:
        if not query or not query.strip():
            raise ValueError('Enter text to search for.')
        if len(query) > MAX_QUERY:
            raise ValueError(f'The search is too long ({MAX_QUERY} characters at most).')
        if '\n' in query or '\r' in query:
            raise ValueError('Search text cannot span lines.')
        if not self.slots.acquire(blocking=False):
            raise SearchBusy('Too many searches are running. Try again in a moment.')
        try:
            if self.ripgrep:
                return self._ripgrep(root, query, case, word, regex)
            if regex and not self.limits.python_regex:
                raise ValueError('Regular expression search is not available on this server.')
            return self._python(root, query, case, word, regex)
        finally:
            self.slots.release()

    def _ripgrep(self, root: Path, query: str, case: bool, word: bool, regex: bool) -> dict:
        started = monotonic()
        found = Results(self.limits)
        command = [self.ripgrep, '--json', '--no-config', '--no-ignore', '--no-messages', '--glob', '*.json',
                   '--max-count', str(self.limits.per_file), '--max-filesize', str(MAX_FILE_SIZE),
                   '--regex-size-limit', '10M', '--dfa-size-limit', '10M',
                   '--case-sensitive' if case else '--ignore-case']
        if self.limits.threads:
            command += ['--threads', str(self.limits.threads)]
        if word:
            command.append('--word-regexp')
        if not regex:
            command.append('--fixed-strings')
        command += ['--regexp', query, '--', '.']
        timed_out = threading.Event()
        with tempfile.TemporaryFile() as errors:
            process = subprocess.Popen(command, cwd=root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=errors,
                                       creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))

            def expire():
                timed_out.set()
                process.kill()

            timer = threading.Timer(self.limits.timeout, expire)
            timer.start()
            try:
                for raw in process.stdout:
                    if len(raw) > MAX_FILE_SIZE * 2 or not raw.startswith(b'{"type":"match"'):
                        continue
                    if not self._ripgrep_match(found, json.loads(raw)['data']):
                        break
            finally:
                timer.cancel()
                if process.poll() is None:
                    process.kill()
                process.stdout.close()
                code = process.wait()
            if code == 2 and not found.files and not timed_out.is_set():
                errors.seek(0)
                message = errors.read(2048).decode('utf-8', 'replace').strip()
                if message:
                    raise ValueError(message.removeprefix('rg: '))
        return found.result('ripgrep', timed_out.is_set(), started)

    @staticmethod
    def _ripgrep_match(found: Results, data: dict) -> bool:
        path, lines = data['path'].get('text'), data['lines'].get('text')
        if path is None or lines is None:
            return True  # Not valid UTF-8: not a BinOutput JSON file worth showing.
        key = path.replace('\\', '/').removeprefix('./')
        encoded = lines.encode('utf-8')
        line = lines.rstrip('\r\n')
        for submatch in data['submatches']:
            start = len(encoded[:submatch['start']].decode('utf-8', 'replace'))
            end = start + len(submatch['match'].get('text') or '')
            if end == start:
                continue
            if not found.add(key, data['line_number'], line, start, end, line[start:end]):
                return False
        return True

    def _python(self, root: Path, query: str, case: bool, word: bool, regex: bool) -> dict:
        started = monotonic()
        deadline = started + self.limits.timeout
        found = Results(self.limits)
        try:
            pattern = re.compile(query if regex else re.escape(query), 0 if case else re.IGNORECASE)
            # A plain search for the text itself rules out most files faster than the whole-word pattern.
            literal = pattern if word and not regex else None
            if word:
                pattern = re.compile(rf'(?<!\w)(?:{pattern.pattern})(?!\w)', pattern.flags)
        except re.error as error:
            raise ValueError(f'Invalid regular expression: {error}') from error
        timed_out = False
        for path in walk(root):
            if monotonic() >= deadline:
                timed_out = True
                break
            try:
                if path.stat().st_size > MAX_FILE_SIZE:
                    continue
                text = path.read_bytes().decode('utf-8-sig', 'replace')
            except OSError:
                continue
            if literal is not None and literal.search(text) is None:
                continue
            first = pattern.search(text)
            if first is None:
                continue
            key = path.relative_to(root).as_posix()
            line_number, line_start, counted = 1, 0, 0
            for match in pattern.finditer(text, first.start()):
                if match.end() == match.start():
                    continue
                line_number += text.count('\n', counted, match.start())
                counted = match.start()
                line_start = text.rfind('\n', 0, match.start()) + 1
                line_end = text.find('\n', match.start())
                line = text[line_start:len(text) if line_end == -1 else line_end].rstrip('\r')
                if '\n' in match.group():
                    continue
                before = len(found.files.get(key, ()))
                if not found.add(key, line_number, line, match.start() - line_start, match.end() - line_start, match.group()):
                    return found.result('python', timed_out, started)
                if len(found.files.get(key, ())) == before:
                    break  # This file already shows as many matches as it may.
        return found.result('python', timed_out, started)


def walk(root: Path):
    '''Every JSON file under `root`, in a stable order, without following links out of it.'''
    def fail(error: OSError) -> None:
        raise error

    for folder, directories, files in os.walk(root, onerror=fail):
        parent = Path(folder)
        directories[:] = sorted(name for name in directories if not (parent / name).is_symlink())
        for name in sorted(files):
            path = parent / name
            if path.suffix.lower() == '.json' and not path.is_symlink():
                yield path


def warm(root: Path, stop: threading.Event | None = None, chunk: int = 1048576) -> int:
    '''Reads every BinOutput JSON file once and discards it, so the operating system caches them and
    the first search after a restart reads memory instead of disk. Memory use stays at one `chunk`.
    Returns the bytes read; stops early when `stop` is set.'''
    buffer = bytearray(chunk)
    total = 0
    for path in walk(root):
        if stop is not None and stop.is_set():
            break
        try:
            with path.open('rb', buffering=0) as file:
                while read := file.readinto(buffer):
                    total += read
        except OSError:
            continue
    return total


class Warmer:
    '''Keeps a BinOutput cached: warms it now and then every `interval` seconds (0: only once) on a
    background thread. Re-reading cached files is cheap; it only touches the disk for files evicted
    since, e.g. by a job loading TextMaps. `then(root)` runs after each pass, to build indexes from the
    cached files.'''

    def __init__(self, root: Callable[[], Path], interval: float, log: Callable[[str], None] = print,
                 then: Callable[[Path], object] | None = None):
        self.root, self.interval, self.log, self.then = root, interval, log, then
        self.stop = threading.Event()
        self.done = threading.Event()
        self.thread = threading.Thread(target=self._run, name='binoutput-warmer', daemon=True)

    def start(self) -> 'Warmer':
        self.thread.start()
        return self

    def close(self) -> None:
        self.stop.set()
        self.thread.join(timeout=5)

    def _run(self) -> None:
        while not self.stop.is_set():
            started = monotonic()
            try:
                root = self.root()
                total = warm(root, self.stop)
                if not self.stop.is_set():
                    self.log(f'Cached BinOutput for search: {total / 1073741824:.1f} GiB in {monotonic() - started:.0f}s ({root.name}).')
                if self.then and not self.stop.is_set():
                    self.then(root)
            except (OSError, ValueError, KeyError) as error:
                self.log(f'Could not cache BinOutput for search: {error}')
            self.done.set()
            if not self.interval or self.stop.wait(self.interval):
                break
