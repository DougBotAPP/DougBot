# SSIM (Wang et al. 2004) on grayscale, Gaussian window 11, sigma 1.5: how close a harness photo is to its mockup.
# usage:
#   python3 harness/ssim.py a.png b.png [width height]  -> prints the mean SSIM (needs numpy and Pillow).
#   python3 harness/ssim.py --batch [width height]      -> reads JSON [[a, b], ...] on stdin, prints JSON [score, ...].
from functools import lru_cache
import json
import sys
import numpy as np
from PIL import Image

C1 = (0.01 * 255) ** 2
C2 = (0.03 * 255) ** 2


def gauss(size=11, sigma=1.5):
    x = np.arange(size) - size // 2
    g = np.exp(-(x**2) / (2 * sigma**2))
    return g / g.sum()


def blur(img, k):
    pad = len(k) // 2
    a = np.pad(img, ((0, 0), (pad, pad)), mode="reflect")
    a = sum(k[i] * a[:, i : i + img.shape[1]] for i in range(len(k)))
    a = np.pad(a, ((pad, pad), (0, 0)), mode="reflect")
    return sum(k[i] * a[i : i + img.shape[0], :] for i in range(len(k)))


def load(p, w, h):
    with Image.open(p) as im:
        return np.asarray(im.convert("L").resize((w, h), Image.LANCZOS), dtype=np.float64)


def ssim_from_stats(a, mu_a, saa, b, mu_b, sbb, k):
    sab = blur(a * b, k) - mu_a * mu_b
    ssim = ((2 * mu_a * mu_b + C1) * (2 * sab + C2)) / ((mu_a**2 + mu_b**2 + C1) * (saa + sbb + C2))
    return float(ssim.mean())


def main():
    k = gauss()
    if len(sys.argv) > 1 and sys.argv[1] == "--batch":
        w = int(sys.argv[2]) if len(sys.argv) > 2 else 390
        h = int(sys.argv[3]) if len(sys.argv) > 3 else 844

        @lru_cache(maxsize=16)
        def cached_stats(path):
            img = load(path, w, h)
            mu = blur(img, k)
            var = blur(img * img, k) - mu**2
            return img, mu, var

        pairs = json.load(sys.stdin)
        scores = []
        for pair in pairs:
            pa, pb = (pair["shot"], pair["mock"]) if isinstance(pair, dict) else (pair[0], pair[1])
            try:
                a = load(pa, w, h)
                mu_a = blur(a, k)
                saa = blur(a * a, k) - mu_a**2
                b, mu_b, sbb = cached_stats(pb)
                scores.append(float(f"{ssim_from_stats(a, mu_a, saa, b, mu_b, sbb, k):.4f}"))
            except OSError:
                scores.append(None)
        print(json.dumps(scores))
        return

    w = int(sys.argv[3]) if len(sys.argv) > 3 else 390
    h = int(sys.argv[4]) if len(sys.argv) > 4 else 844
    a, b = load(sys.argv[1], w, h), load(sys.argv[2], w, h)
    mu_a, mu_b = blur(a, k), blur(b, k)
    saa = blur(a * a, k) - mu_a**2
    sbb = blur(b * b, k) - mu_b**2
    print(f"{ssim_from_stats(a, mu_a, saa, b, mu_b, sbb, k):.4f}")


if __name__ == "__main__":
    main()
