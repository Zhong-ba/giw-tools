'''Downloads the gifski GIF encoder that Preview GIF Export uses, from its official release, and checks its SHA-256.

    python setupGifski.py [folder] [--optional]

The default folder is .data/bin, where the tool looks first. --optional only warns where no build is available.
gifski is AGPL-3.0 (https://github.com/ImageOptim/gifski) and is run as a separate, unmodified program.
'''
import argparse
import hashlib
import io
import os
from pathlib import Path
import platform
import sys
import tarfile
import urllib.request

VERSION = '1.34.0'
URL = f'https://github.com/ImageOptim/gifski/releases/download/{VERSION}/gifski-{VERSION}.tar.xz'
SHA256 = 'b9b6591aa163123d737353d9c8581efdf3234d28eeaa45329b31da905cd5a996'


def member():
    '''The build for this computer inside the release archive, or None.'''
    machine = platform.machine().lower()
    if sys.platform == 'darwin':
        return 'mac/gifski'
    if machine not in ('amd64', 'x86_64'):
        return None
    return {'win32': 'win/gifski.exe', 'linux': 'linux/gifski'}.get(sys.platform)


def install(folder: Path) -> Path:
    name = member()
    if name is None:
        raise RuntimeError(f'gifski has no ready-made build for {sys.platform} {platform.machine()}. '
                           'Build it with "cargo install gifski" and put it on PATH.')
    with urllib.request.urlopen(URL, timeout=120) as response:
        data = response.read()
    if hashlib.sha256(data).hexdigest() != SHA256:
        raise RuntimeError('The downloaded gifski archive does not match its expected checksum; nothing was installed.')
    with tarfile.open(fileobj=io.BytesIO(data), mode='r:xz') as archive:
        entry = next(item for item in archive if item.isfile() and item.name.removeprefix('./') == name)
        program = archive.extractfile(entry).read()
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / Path(name).name
    path.write_bytes(program)
    os.chmod(path, 0o755)
    return path


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Install the gifski encoder for Preview GIF Export.')
    parser.add_argument('folder', nargs='?', type=Path, default=Path(__file__).resolve().parent / '.data' / 'bin')
    parser.add_argument('--optional', action='store_true', help='Only warn when this computer has no gifski build.')
    args = parser.parse_args()
    try:
        print(f'Installed gifski {VERSION}: {install(args.folder)}')
    except RuntimeError as error:
        if not args.optional or member() is not None:
            raise SystemExit(str(error))
        print(f'WARNING: {error} Preview GIF Export will be unavailable.')
