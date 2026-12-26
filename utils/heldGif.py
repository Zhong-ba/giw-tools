'''The two steps that keep a long GIF small without adding grain: holding still pixels, and one fair palette.

GIFs store a pixel that did not change for almost nothing. Video never holds quite still, so `hold_still` keeps each
pixel as it was until the video has really moved away from it. One palette for the whole clip and no dithering then
keep a held pixel identical in the file too, and flat areas free of the noise that dithering and lossy encoders add.
'''
import numpy as np

COLOURS = 255  # and one for transparency
# Pixels count as this power of how often they occur. Below 1, small vivid details (a red eye, a rainbow edge) get
# colours of their own instead of losing them all to the background.
FAIRNESS = 0.6
_LUMA = np.array([0.35, 0.5, 0.15], np.float32)


def _oklab(colours):
    '''Colours (0-255) where distance is about what the eye sees, with hue errors counted more than brightness.'''
    linear = (colours / 255.0) ** 2.2
    cone = np.cbrt(linear @ np.array([[.4122, .2119, .0883], [.5363, .6807, .2817], [.0514, .1074, .6300]]))
    return (cone @ np.array([[.2105, 1.9780, .0259], [.7936, -2.4286, .7828], [-.0041, .4506, -.8087]])) * (1, 1.6, 1.6)


def _nearest(points, centres):
    found = np.empty(len(points), np.int64)
    for start in range(0, len(points), 8192):
        part = points[start:start + 8192]
        found[start:start + 8192] = ((part[:, None] - centres[None]) ** 2).sum(2).argmin(1)
    return found


class Palette:
    '''Collects the colours of a clip's frames, then picks the palette.'''

    def __init__(self):
        self.count = np.zeros(1 << 18, np.int64)
        self.total = np.zeros((1 << 18, 3), np.int64)

    def add(self, frame):
        pixels = frame.reshape(-1, 3).astype(np.int64)
        keys = (pixels[:, 0] >> 2) << 12 | (pixels[:, 1] >> 2) << 6 | pixels[:, 2] >> 2
        self.count += np.bincount(keys, minlength=1 << 18)
        for channel in range(3):
            self.total[:, channel] += np.bincount(keys, pixels[:, channel], 1 << 18).astype(np.int64)

    def pick(self):
        '''COLOURS or fewer RGB colours, as a uint8 array.'''
        used = np.nonzero(self.count)[0]
        # The most common 40,000 shades are plenty, and bound the time and memory.
        used = used[np.argsort(-self.count[used], kind='stable')[:40_000]]
        colours = self.total[used] / self.count[used, None]
        if len(used) <= COLOURS:
            return colours.round().astype(np.uint8)
        weight, points = self.count[used] ** FAIRNESS, _oklab(colours)
        # Start from the colours farthest from those chosen so far, then settle with k-means.
        chosen = [0]
        distance = ((points - points[0]) ** 2).sum(1)
        while len(chosen) < COLOURS:
            chosen.append(int((distance * weight).argmax()))
            distance = np.minimum(distance, ((points - points[chosen[-1]]) ** 2).sum(1))
        centres = points[chosen]
        for _ in range(8):
            owner = _nearest(points, centres)
            size = np.bincount(owner, weight, COLOURS)
            filled = size > 0
            for axis in range(3):
                centres[filled, axis] = np.bincount(owner, weight * points[:, axis], COLOURS)[filled] / size[filled]
        mean = np.stack([np.bincount(owner, weight * colours[:, channel], COLOURS) for channel in range(3)], 1)
        return (mean[filled] / size[filled, None]).round().clip(0, 255).astype(np.uint8)


def save_palette(colours, path):
    '''Writes the 16x16 image ffmpeg's paletteuse reads.'''
    from PIL import Image

    image = np.zeros((256, 4), np.uint8)
    image[:len(colours), :3], image[:len(colours), 3] = colours, 255
    # Unused entries repeat a colour; the last stays transparent.
    image[len(colours):255] = image[0]
    Image.fromarray(image.reshape(16, 16, 4), 'RGBA').save(path)


def hold_still(frames, tolerance):
    '''Yields each RGB frame with pixels kept from the frame before until they differ by more than `tolerance`.

    A difference shared by a pixel's neighbours counts at half the tolerance: that is slow movement, not noise.
    '''
    shown = None
    for frame in frames:
        frame = frame.astype(np.int16)
        if shown is None or tolerance <= 0:
            shown = frame.copy()
        else:
            change = frame - shown
            light = change.astype(np.float32) @ _LUMA
            around = np.pad(light, 1, 'edge')
            around = around[:-2] + around[1:-1] + around[2:]
            around = (around[:, :-2] + around[:, 1:-1] + around[:, 2:]) / 9
            moved = ((np.abs(light) > tolerance) | (np.abs(around) > tolerance / 2)
                     | (np.abs(change).max(2) > tolerance * 2.2))
            shown[moved] = frame[moved]
        yield shown.astype(np.uint8)
