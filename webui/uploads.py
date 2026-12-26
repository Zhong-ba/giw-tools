'''Files a browser uploads for a tool (such as MP4s to convert), held briefly until a job takes them.'''
from collections.abc import AsyncIterator
from pathlib import Path
import re
import shutil
from threading import RLock
import time
from uuid import uuid4

UPLOAD_ID = r'^[0-9a-f]{32}$'


class UploadError(ValueError):
    def __init__(self, text: str, status: int = 409):
        super().__init__(text)
        self.status = status


class UploadStore:
    '''Uploads live in one folder as <owner>.<id>, bounded in size, number and age.'''

    # Cloudflare's free plan refuses request bodies over 100 MB.
    MAX_FILE = 95_000_000
    MAX_FILES = 20
    # Everything waiting at once: per browser, and for the whole server.
    MAX_OWNER = 400_000_000
    MAX_TOTAL = 2_000_000_000
    # Disk space to leave untouched.
    KEEP_FREE = 3_000_000_000
    MAX_AGE = 2 * 3600

    def __init__(self, root: Path):
        self.root = root
        self.lock = RLock()
        # Bytes announced by uploads still arriving, by file name.
        self.arriving: dict[str, int] = {}
        # Nothing waits across a restart: browsers only keep upload IDs in memory.
        shutil.rmtree(root, ignore_errors=True)

    @staticmethod
    def _name(owner: str | None, upload_id: str) -> str:
        if not re.fullmatch(UPLOAD_ID, upload_id):
            raise KeyError(upload_id)
        return f'{owner or "local"}.{upload_id}'

    def path(self, owner: str | None, upload_id: str) -> Path:
        path = self.root / self._name(owner, upload_id)
        if self.arriving.get(path.name) is not None or not path.is_file():
            raise KeyError(upload_id)
        return path

    def purge(self) -> None:
        '''Deletes uploads no job took in time.'''
        cutoff = time.time() - self.MAX_AGE
        for path in self.root.glob('*'):
            try:
                if path.name not in self.arriving and path.stat().st_mtime < cutoff:
                    path.unlink()
            except OSError:
                continue

    def _reserve(self, owner: str | None, size: int) -> tuple[str, Path]:
        with self.lock:
            self.root.mkdir(parents=True, exist_ok=True)
            self.purge()
            sizes = {path.name: path.stat().st_size for path in self.root.glob('*')} | self.arriving
            mine = [value for name, value in sizes.items() if name.startswith(f'{owner or "local"}.')]
            if len(mine) >= self.MAX_FILES or sum(mine) + size > self.MAX_OWNER:
                raise UploadError(f'Too many files are waiting (at most {self.MAX_FILES} files and '
                                  f'{self.MAX_OWNER // 1_000_000} MB). Convert or remove some first.')
            free = shutil.disk_usage(self.root).free - sum(self.arriving.values())
            if sum(sizes.values()) + size > self.MAX_TOTAL or free - size < self.KEEP_FREE:
                raise UploadError('The server is short of space for uploads right now. Try again later.', 503)
            upload_id = uuid4().hex
            path = self.root / self._name(owner, upload_id)
            self.arriving[path.name] = size
            return upload_id, path

    async def receive(self, owner: str | None, chunks: AsyncIterator[bytes], announced: int | None) -> str:
        '''Stores one request body and returns its upload ID.'''
        too_big = UploadError(f'The file is larger than {self.MAX_FILE // 1_000_000} MB.', 413)
        if announced is not None and announced > self.MAX_FILE:
            raise too_big
        upload_id, path = self._reserve(owner, self.MAX_FILE if announced is None else announced)
        limit, size = self.MAX_FILE if announced is None else announced, 0
        try:
            with path.open('wb') as file:
                async for chunk in chunks:
                    size += len(chunk)
                    if size > limit:
                        raise too_big
                    file.write(chunk)
            if not size:
                raise UploadError('The file is empty.', 422)
        except BaseException:
            path.unlink(missing_ok=True)
            raise
        finally:
            with self.lock:
                self.arriving.pop(path.name, None)
        return upload_id

    def delete(self, owner: str | None, upload_id: str) -> None:
        self.path(owner, upload_id).unlink(missing_ok=True)

    def move(self, owner: str | None, upload_ids: list[str], directory: Path) -> None:
        '''Hands uploads to a job, as <directory>/<id>. Raises UploadError if any is gone, moving none.'''
        with self.lock:
            try:
                paths = {upload_id: self.path(owner, upload_id) for upload_id in upload_ids}
            except KeyError:
                raise UploadError('An uploaded file has expired. Add the files again.') from None
            directory.mkdir(parents=True, exist_ok=True)
            for upload_id, path in paths.items():
                path.replace(directory / upload_id)
