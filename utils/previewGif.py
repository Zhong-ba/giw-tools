'''Converts MP4 previews to the best looking GIF under the wiki's size limit.

Two encoders, chosen per clip:
- gifski (a palette per frame, fine dithering) has the best colour, but is only clean near full quality: below that it
  saves bytes by adding grain. It is used when the clip fits at the full width without that.
- Otherwise still pixels are held between frames and the clip gets one palette and no dithering (see heldGif.py), which
  stays free of grain. Widths are compared on an excerpt, each holding pixels as little as its share of the size limit
  allows, by VMAF against the source at the largest size. If that ends up narrower than the wiki's usual previews, a
  slower frame rate is used to keep the width.

Nothing is written to disk except the GIF and a short lossless excerpt, and each encoder runs alone, so memory and disk
use stay small.
'''
from contextlib import suppress
from dataclasses import dataclass
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from threading import Timer

MAX_WIDTH = 720
# GIF delays are whole hundredths of a second: 8 is exactly 12.5 fps, the fastest allowed.
MIN_DELAY = 8
# "10 MB" is 10,485,760 bytes to Fandom's upload form; decimal megabytes are stricter, so they count here.
MAX_GIF_BYTES = 10_000_000
# The search stops once a GIF uses this much of the limit.
GOOD_BYTES = 9_600_000
WIKI_UPLOAD_BYTES = 10_485_760
MAX_SECONDS = 120
MAX_PIXELS = 3840 * 2160
WIDTHS = (720, 640, 560, 480, 400, 320, 240, 160)
SAMPLE_WINDOWS, SAMPLE_WINDOW = 3, 14
# gifski below this quality has visible grain.
CLEAN_GIFSKI = 93
# Held GIFs have a quality too: 100 holds nothing, 1 holds pixels until they change by about HOLD_MOST (of 255).
HOLD_MOST = 8
# VMAF points (0-100). The wider GIF is preferred when it is this close to the best score and moves smoothly. When every
# close contender holds more than that, the smoothest one this near the best score wins, from the usual width up.
TIE, CLEANER_TIE = 1.0, 2.5
SMOOTH_QUALITY = 40
# How much a step of quality adds to a held GIF's size.
HELD_RATE = 0.006
# Most previews on the wiki are this wide. Slower frame rates are used only to stay at or above it.
USUAL_WIDTH = 480
SLOWER_DELAYS = (10, 12)
TIMEOUT = 900

GIFSKI_HELP = 'run "python setupGifski.py" in the tools folder (or put gifski on PATH), then try again'
VMAF_HELP = 'the ffmpeg on PATH has no libvmaf filter; install a build that does (Windows: "winget install Gyan.FFmpeg")'
FFMPEG_HELP = 'install ffmpeg (Windows: "winget install Gyan.FFmpeg") so ffmpeg and ffprobe are on PATH, then restart'


class PreviewError(ValueError):
    '''A problem with one clip, worded for the person who uploaded it.'''


def _find(name, variable, folders=()):
    configured = os.environ.get(variable)
    if configured:
        return configured if Path(configured).is_file() else None
    for folder in folders:
        path = Path(folder) / (name + ('.exe' if os.name == 'nt' else ''))
        if path.is_file():
            return str(path)
    return shutil.which(name)


def encoders():
    '''Paths of ffmpeg, ffprobe and gifski. Raises FileNotFoundError saying how to install what is missing.'''
    from dataSource import ROOT

    found = {'ffmpeg': _find('ffmpeg', 'PAINMELO_FFMPEG'), 'ffprobe': _find('ffprobe', 'PAINMELO_FFPROBE'),
             'gifski': _find('gifski', 'PAINMELO_GIFSKI', [ROOT / '.data' / 'bin'])}
    problems = []
    if not found['ffmpeg'] or not found['ffprobe']:
        problems.append(FFMPEG_HELP)
    if not found['gifski']:
        problems.append(GIFSKI_HELP)
    if problems:
        missing = ', '.join(name for name, path in found.items() if not path)
        raise FileNotFoundError(f'Preview GIF Export needs {missing}: {"; ".join(problems)}.')
    filters = subprocess.run([found['ffmpeg'], '-hide_banner', '-filters'], capture_output=True, text=True,
                             encoding='utf-8', errors='replace', timeout=60, check=False).stdout
    if ' libvmaf ' not in filters:
        raise FileNotFoundError(f'Preview GIF Export needs VMAF: {VMAF_HELP}.')
    return found


@dataclass(frozen=True)
class Clip:
    path: str
    width: int
    height: int
    fps: float
    duration: float
    # Colour matrix of the video, as gifski names it.
    matrix: str = 'bt709'

    def scaled(self, width):
        return width, max(1, round(self.height * width / self.width))


@dataclass(frozen=True)
class Result:
    width: int
    height: int
    delay: int
    frames: int
    quality: int
    size: int
    score: float | None
    encoder: str = 'gifski'

    @property
    def fps(self):
        return 100 / self.delay


def _ratio(text):
    try:
        top, _, bottom = str(text).replace(':', '/').partition('/')
        return float(top) / float(bottom or 1)
    except (ValueError, ZeroDivisionError):
        return 0.0


def probe(path, tools=None):
    '''Reads and validates an uploaded video.'''
    tools = tools or encoders()
    path = Path(path)
    with path.open('rb') as file:
        head = file.read(12)
    # The container is checked by its signature so ffmpeg never opens playlists or other formats that name more files.
    if head[4:8] != b'ftyp':
        raise PreviewError('This is not an MP4 file.')
    result = subprocess.run(
        [tools['ffprobe'], '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-select_streams', 'v:0',
         '-show_streams', '-show_format', '-of', 'json', str(path)],
        capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=60, check=False)
    try:
        data = json.loads(result.stdout or '{}')
        stream = data['streams'][0]
        width, height = int(stream['width']), int(stream['height'])
    except (ValueError, KeyError, IndexError):
        raise PreviewError('No readable video was found in this file; it may be damaged or incomplete.') from None
    duration = float(stream.get('duration') or data.get('format', {}).get('duration') or 0)
    fps = _ratio(stream.get('avg_frame_rate')) or _ratio(stream.get('r_frame_rate'))
    if width < 1 or height < 1 or duration <= 0 or fps <= 0:
        raise PreviewError('The video has no usable size, length or frame rate; it may be damaged.')
    if duration > MAX_SECONDS:
        raise PreviewError(f'The video is {duration:.0f} seconds long; the limit is {MAX_SECONDS} seconds.')
    if width * height > MAX_PIXELS:
        raise PreviewError(f'The video is {width}x{height}; the limit is 4K.')
    if stream.get('color_transfer') in ('smpte2084', 'arib-std-b67'):
        raise PreviewError('HDR video would come out with wrong colours. Export it as SDR (Rec. 709) first.')
    matrix = {'bt709': 'bt709', 'smpte170m': 'bt601', 'bt470bg': 'bt601'}.get(
        stream.get('color_space'), 'bt709' if height >= 720 or width >= 1280 else 'bt601')
    pixel = _ratio(stream.get('sample_aspect_ratio')) or 1
    width = max(1, round(width * pixel))
    if any(int(item.get('rotation') or 0) % 180 for item in stream.get('side_data_list') or []):
        width, height = height, width
    return Clip(str(path), width, height, fps, duration, matrix)


def probe_image(path, extension=None):
    '''(format, width, height) of a PNG or JPEG. Raises PreviewError if it is something else or, given the extension it
    will be posted with, does not match that: the wiki refuses such files.'''
    from PIL import Image

    try:
        with Image.open(path, formats=('PNG', 'JPEG')) as image:
            kind, (width, height) = 'png' if image.format == 'PNG' else 'jpeg', image.size
            if width * height > MAX_PIXELS * 4:
                raise PreviewError(f'The image is {width}x{height}; the limit is 8K.')
            if extension:
                image.load()
    except PreviewError:
        raise
    except Exception:  # Pillow raises many kinds for damaged files
        raise PreviewError('This is not a readable PNG or JPG image; it may be damaged or another format.') from None
    if extension and kind != ('png' if extension.lower() == 'png' else 'jpeg'):
        raise PreviewError(f'This is a {kind.upper()} image named .{extension}. Export it as .{extension}, or correct its extension.')
    return kind, width, height


def is_image(path):
    '''Whether an upload starts like a PNG, JPEG or other picture, not like an MP4.'''
    with Path(path).open('rb') as file:
        head = file.read(12)
    return head.startswith((b'\x89PNG', b'\xff\xd8\xff', b'GIF8', b'BM')) or head[8:] == b'WEBP'


def frame_delay(fps, slowest=MIN_DELAY):
    '''The shortest allowed GIF delay (1/100 s) that does not run faster than the source.'''
    return max(slowest, math.ceil(100 / fps - 0.01))


def read_gif(path):
    '''(width, height, delays in 1/100 s) of a GIF, read from its blocks.'''
    data = Path(path).read_bytes()
    if data[:6] not in (b'GIF89a', b'GIF87a') or len(data) < 14:
        raise ValueError('Not a GIF file.')
    table = lambda flags: 3 * (2 << (flags & 7)) if flags & 0x80 else 0
    width, height = int.from_bytes(data[6:8], 'little'), int.from_bytes(data[8:10], 'little')
    position, delays, pending = 13 + table(data[10]), [], 0

    def skip(position):
        while data[position]:
            position += data[position] + 1
        return position + 1

    try:
        while data[position] != 0x3B:
            if data[position] == 0x21:
                if data[position + 1] == 0xF9:
                    pending = int.from_bytes(data[position + 4:position + 6], 'little')
                position = skip(position + 2)
            elif data[position] == 0x2C:
                delays.append(pending)
                position = skip(position + 11 + table(data[position + 9]))
            else:
                raise ValueError('The GIF is damaged.')
    except IndexError:
        raise ValueError('The GIF is incomplete.') from None
    return width, height, delays


class Encoder:
    '''Encodes one clip. `notify` receives short progress messages.'''

    def __init__(self, clip, folder, tools=None, notify=lambda message: None):
        self.clip, self.folder, self.notify = clip, Path(folder), notify
        self.tools = tools or encoders()
        self.master = clip.scaled(min(MAX_WIDTH, clip.width))
        self.palette = None

    def _run(self, command, source=None, between=None):
        '''Runs an encoder, fed by `source` (an ffmpeg command) when given. Returns its stderr.

        `between(reader, writer)` passes the data on when it has to be changed on the way.'''
        # Below the web server's priority, so an encode never makes the site sluggish.
        options = {'creationflags': 0x4000} if os.name == 'nt' else {}
        if os.name != 'nt' and shutil.which('nice'):
            command = ['nice', '-n', '10', *command]
        feeder = None
        with tempfile.TemporaryFile() as errors, tempfile.TemporaryFile() as feed_errors:
            if source:
                feeder = subprocess.Popen(source, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=feed_errors, **options)
            process = subprocess.Popen(command, stdin=subprocess.PIPE if between else feeder.stdout if feeder else subprocess.DEVNULL,
                                       stdout=subprocess.DEVNULL, stderr=errors, **options)
            if feeder and not between:
                feeder.stdout.close()
            expired = []

            def expire():
                expired.append(True)
                for item in (process, feeder):
                    if item:
                        with suppress(OSError):
                            item.kill()

            timer = Timer(TIMEOUT, expire)
            timer.start()
            try:
                if between:
                    # A broken pipe means the encoder stopped; its exit code and message say why.
                    with feeder.stdout, suppress(BrokenPipeError, OSError):
                        between(feeder.stdout, process.stdin)
                    with suppress(BrokenPipeError, OSError):
                        process.stdin.close()
                code = process.wait()
                feed_code = feeder.wait() if feeder else 0
            finally:
                timer.cancel()
                for item in (process, feeder):
                    if item and item.poll() is None:
                        item.kill()
                        item.wait()
            errors.seek(0)
            feed_errors.seek(0)
            text, feed_text = (item.read().decode('utf-8', 'replace') for item in (errors, feed_errors))
        if expired:
            raise PreviewError(f'Encoding took longer than {TIMEOUT // 60} minutes and was stopped.')
        if code or feed_code:
            # ffmpeg also fails, with a broken pipe, when gifski stops first; then gifski's message is the cause.
            detail = (text if code and text.strip() else feed_text or text).strip().splitlines()
            raise PreviewError(f'The video could not be converted: {detail[-1][:300] if detail else f"the encoder stopped with code {code or feed_code}"}')
        return text

    def _decode(self, delay, extra=''):
        '''The ffmpeg command writing the clip as lossless frames (y4m) at the largest size and the GIF's frame rate.'''
        width, height = self.master
        # 4:4:4 keeps all the colour detail left after scaling down.
        filters = (f'fps=100/{delay},scale={width}:{height}:flags=lanczos:out_range=tv,setsar=1,'
                   f'format=yuv444p{extra}')
        return [self.tools['ffmpeg'], '-v', 'error', '-protocol_whitelist', 'file,pipe', '-f', 'mov', '-i', self.clip.path,
                '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', filters, '-f', 'yuv4mpegpipe', '-strict', '-1', '-']

    def _gifski(self, source, output, delay, width, quality, whole):
        height = self.clip.scaled(width)[1]
        command = [self.tools['gifski'], '--quiet', '--fps', f'{100 / delay:.6g}', '--quality', str(quality),
                   '--width', str(width), '--height', str(height), '--extra',
                   '--y4m-color-override', self.clip.matrix, '--output', str(output)]
        if whole:
            self._run([*command, '-'], self._decode(delay))
        else:
            self._run([*command, str(source)])
        return output.stat().st_size

    def _frames(self, source, delay, width, height):
        '''The ffmpeg command writing RGB frames of the clip, or of an excerpt from _decode.'''
        matrix = f'in_color_matrix={self.clip.matrix}'
        if source:
            read = ['-i', str(source)]
            filters = f'scale={width}:{height}:flags=lanczos:in_range=tv:{matrix}'
        else:
            read = ['-protocol_whitelist', 'file,pipe', '-f', 'mov', '-i', self.clip.path, '-map', '0:v:0', '-an', '-sn', '-dn']
            filters = f'fps=100/{delay},scale={width}:{height}:flags=lanczos:{matrix}'
        return [self.tools['ffmpeg'], '-v', 'error', *read, '-vf', f'{filters},setsar=1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']

    @staticmethod
    def _arrays(reader, width, height):
        import numpy as np

        size = width * height * 3
        while len(data := reader.read(size)) == size:
            yield np.frombuffer(data, np.uint8).reshape(height, width, 3)

    def _palette(self):
        '''The path of the clip's palette, made on first use from small frames across the whole clip.'''
        from utils.heldGif import Palette, save_palette

        if self.palette is None:
            colours, (width, height) = Palette(), self.clip.scaled(min(240, self.clip.width))
            # At most about 150 frames, so long clips take no longer.
            delay = max(frame_delay(self.clip.fps), math.ceil(self.clip.duration * 100 / 150))

            def collect(reader, writer):
                for frame in self._arrays(reader, width, height):
                    colours.add(frame)

            # The frames only pass through here; this ffmpeg has nothing to do.
            self._run([self.tools['ffmpeg'], '-v', 'error', '-f', 'lavfi', '-i', 'color=s=16x16', '-frames:v', '1', '-f', 'null', '-'],
                      self._frames(None, delay, width, height), collect)
            if not colours.count.any():
                raise PreviewError('No frames could be read; the MP4 is damaged or incomplete.')
            path = self.folder / 'palette.png'
            save_palette(colours.pick(), path)
            self.palette = path
        return self.palette

    def _held(self, source, output, delay, width, quality):
        from utils.heldGif import hold_still

        height = self.clip.scaled(width)[1]

        def between(reader, writer):
            for frame in hold_still(self._arrays(reader, width, height), HOLD_MOST * (100 - quality) / 99):
                writer.write(frame.tobytes())

        palette = self._palette()
        self._run([self.tools['ffmpeg'], '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{width}x{height}',
                   '-r', f'100/{delay}', '-i', '-', '-i', str(palette), '-lavfi', '[0][1]paletteuse=dither=none:diff_mode=rectangle',
                   '-f', 'gif', str(output)], self._frames(source, delay, width, height), between)
        return output.stat().st_size

    def _score(self, gif, reference, delay):
        width, height = self.master
        same = f'scale={width}:{height}:flags=bicubic,format=yuv420p,setsar=1'
        text = self._run([self.tools['ffmpeg'], '-hide_banner', '-nostats', '-i', str(gif), '-i', str(reference), '-lavfi',
                          f'[0]fps=100/{delay},{same}[a];[1]{same}[b];[a][b]libvmaf=n_threads=2', '-f', 'null', '-'])
        match = re.search(r'VMAF score: ([\d.]+)', text)
        if not match:
            raise PreviewError('The converted GIF could not be compared with the video.')
        return float(match[1])

    @staticmethod
    def _search(encode, budget, good, start=None, probes=5, rate=0.025):
        '''The highest quality (1-100) whose size fits `budget`, or None. Returns (quality, size).

        Sizes grow roughly exponentially with quality, by about `rate` a step, so guesses are interpolated on their
        logarithm.
        '''
        sizes = {}

        def at(quality):
            if quality not in sizes:
                sizes[quality] = encode(quality)
            return sizes[quality]

        fits = lambda: max((quality for quality, size in sizes.items() if size < budget), default=None)
        over = lambda: min((quality for quality, size in sizes.items() if size >= budget), default=None)
        guess = min(100, max(1, start or 100))
        for _ in range(probes):
            at(guess)
            low, high = fits(), over()
            if low is not None and (low == 100 or sizes[low] >= good or high is not None and high - low <= 1):
                break
            if low is None:
                if high == 1:
                    return None
                known = sorted(sizes)
                if len(known) > 1:
                    slope = (math.log(sizes[known[1]]) - math.log(sizes[known[0]])) / (known[1] - known[0])
                    step = (math.log(sizes[high]) - math.log(budget)) / max(slope, rate / 5)
                else:
                    step = (math.log(sizes[high]) - math.log(budget)) / rate
                guess = max(1, min(high - 1, math.floor(high - step - 1)))
            elif high is None:
                guess = min(100, max(low + 1, math.floor(low + (math.log(budget) - math.log(sizes[low])) / (rate * 1.2))))
            else:
                share = (math.log(budget) - math.log(sizes[low])) / (math.log(sizes[high]) - math.log(sizes[low]))
                guess = min(high - 1, max(low + 1, math.floor(low + (high - low) * share)))
        if fits() is None:
            at(1)
        best = fits()
        return None if best is None else (best, sizes[best])

    @staticmethod
    def _pick(scores):
        '''The best of [(score, width, quality)], listed widest first.'''
        best = max(scores)
        for item in scores:
            if item[0] >= best[0] - TIE and item[2] >= SMOOTH_QUALITY:
                return item
        close = [item for item in scores if item[0] >= best[0] - CLEANER_TIE and item[1] >= min(USUAL_WIDTH, best[1])]
        return max(close, key=lambda item: item[2])

    def _choose_width(self, delay, frames, output):
        '''Compares widths on an excerpt. Returns (score, width, quality) or None when nothing fits.'''
        whole = frames <= SAMPLE_WINDOWS * SAMPLE_WINDOW
        excerpt = self.folder / 'excerpt.y4m'
        select = ''
        if not whole:
            gap = (frames - SAMPLE_WINDOW) / (SAMPLE_WINDOWS - 1)
            starts = [round(index * gap) for index in range(SAMPLE_WINDOWS)]
            picked = '+'.join(rf'between(n\,{start}\,{start + SAMPLE_WINDOW - 1})' for start in starts)
            select = f',select={picked},setpts=N*{delay}/100/TB,fps=100/{delay}'
        try:
            command = self._decode(delay, select)
            self._run([*command[:-1], '-y', str(excerpt)])
            top = self.master[0]
            widths = [top, *(width for width in WIDTHS if width < top)]
            # The excerpt's jumps cost bytes the clip does not have, so its share of the limit is measured, not assumed.
            budget = MAX_GIF_BYTES * 0.985
            if not whole:
                middle = widths[len(widths) // 2]
                part = self._held(excerpt, output, delay, middle, 50)
                budget *= part / self._held(None, output, delay, middle, 50)
            scores, start = [], None
            for width in widths:
                self.notify(f'comparing widths ({width}px)')
                last = None

                def encode(quality):
                    nonlocal last
                    last = quality
                    return self._held(excerpt, output, delay, width, quality)

                found = self._search(encode, budget, budget * 0.96, start or 60, rate=HELD_RATE)
                if found is None:
                    continue
                quality = found[0]
                if last != quality:
                    encode(quality)
                scores.append((self._score(output, excerpt, delay), width, quality))
                start = min(100, quality + 25)
                best = max(score for score, _, _ in scores)
                # At full quality a narrower GIF can only lose detail; otherwise stop after two clear declines.
                if quality == 100 or len(scores) > 2 and all(score < best - CLEANER_TIE for score, _, _ in scores[-2:]):
                    break
            if not scores:
                return None
            return self._pick(scores)
        finally:
            excerpt.unlink(missing_ok=True)

    def _best(self, encode, start, best=0, good=GOOD_BYTES, **options):
        '''Searches with `encode(path, quality)` on the whole clip. The best GIF that fits is left in best.gif, which
        already holds one of quality `best` if given.'''
        work, kept = self.folder / 'encode.gif', self.folder / 'best.gif'

        def attempt(quality):
            nonlocal best
            size = encode(work, quality)
            # Keep the best encode that fits, so it never has to be repeated.
            if size < MAX_GIF_BYTES and quality > best:
                work.replace(kept)
                best = quality
            return size

        return self._search(attempt, MAX_GIF_BYTES, good, start, **options)

    def convert(self, output):
        '''Writes the GIF to `output` and returns its Result.'''
        output, work, kept = Path(output), self.folder / 'encode.gif', self.folder / 'best.gif'
        delay, top = frame_delay(self.clip.fps), self.master[0]
        try:
            count = lambda delay: max(1, round(self.clip.duration * 100 / delay))
            self.notify(f'encoding {top}px')
            encoder, width, score = 'gifski', top, None
            size = self._gifski(None, work, delay, top, CLEAN_GIFSKI, True)
            if size < MAX_GIF_BYTES:
                work.replace(kept)
                found = CLEAN_GIFSKI, size

                def encode(path, quality):
                    return found[1] if quality <= CLEAN_GIFSKI else self._gifski(None, path, delay, top, quality, True)

                if size < GOOD_BYTES:
                    found = self._best(encode, 100, CLEAN_GIFSKI)
            else:
                choice = self._choose_width(delay, count(delay), work)
                for slower in SLOWER_DELAYS:
                    if slower <= delay or choice and choice[1] >= min(USUAL_WIDTH, top):
                        continue
                    self.notify(f'trying {100 / slower:.3g} fps')
                    other = self._choose_width(slower, count(slower), work)
                    if other and (choice is None or other[1] > choice[1]):
                        choice, delay = other, slower
                if choice is None:
                    raise PreviewError('The clip is too long or too busy to fit under 10 MB. Shorten it.')
                encoder, (score, width, quality) = 'held pixels', choice

                def encode(path, quality):
                    self.notify(f'encoding {width}px at quality {quality}')
                    return self._held(None, path, delay, width, quality)

                found = self._best(encode, quality, rate=HELD_RATE)
                if found is None:
                    raise PreviewError('The clip could not be brought under 10 MB. Shorten it.')
            result_width, height, delays = read_gif(kept)
            if (kept.stat().st_size >= MAX_GIF_BYTES or result_width > MAX_WIDTH or result_width > self.clip.width
                    or not delays or len(delays) > 1 and min(delays) < delay):
                raise PreviewError('The encoder produced a GIF outside the size, width or frame rate limits.')
            if sum(delays) / 100 < self.clip.duration - max(0.5, self.clip.duration * 0.05):
                raise PreviewError(f'Only {sum(delays) / 100:.1f} of {self.clip.duration:.1f} seconds could be read; '
                                   'the MP4 is damaged or incomplete.')
            kept_size = kept.stat().st_size
            shutil.move(kept, output)
            return Result(result_width, height, delay, len(delays), found[0], kept_size, score, encoder)
        finally:
            for name in ('encode.gif', 'best.gif', 'palette.png'):
                (self.folder / name).unlink(missing_ok=True)


if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    tools = encoders()
    for source in sys.argv[1:]:
        with tempfile.TemporaryDirectory() as folder:
            target = Path(source).stem + '.gif'
            print(target, Encoder(probe(source, tools), folder, tools, lambda text: print('  ' + text)).convert(target))
