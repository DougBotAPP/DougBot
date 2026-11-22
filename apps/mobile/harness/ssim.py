# SSIM (Wang et al. 2004) on grayscale, Gaussian window 11, sigma 1.5: how close a harness photo is to its mockup.
# usage: python3 harness/ssim.py a.png b.png [width height]  -> prints the mean SSIM (needs numpy and Pillow).
import sys
import numpy as np
from PIL import Image

w = int(sys.argv[3]) if len(sys.argv) > 3 else 390
h = int(sys.argv[4]) if len(sys.argv) > 4 else 844
def load(p):
    return np.asarray(Image.open(p).convert("L").resize((w, h), Image.LANCZOS), dtype=np.float64)
def gauss(size=11, sigma=1.5):
    x = np.arange(size) - size // 2
    g = np.exp(-(x**2) / (2 * sigma**2))
    return g / g.sum()
def blur(img, k):
    pad = len(k) // 2
    a = np.pad(img, ((0, 0), (pad, pad)), mode="reflect")
    a = sum(k[i] * a[:, i:i + img.shape[1]] for i in range(len(k)))
    a = np.pad(a, ((pad, pad), (0, 0)), mode="reflect")
    return sum(k[i] * a[i:i + img.shape[0], :] for i in range(len(k)))
a, b = load(sys.argv[1]), load(sys.argv[2])
k = gauss()
C1, C2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
mu_a, mu_b = blur(a, k), blur(b, k)
saa = blur(a * a, k) - mu_a**2
sbb = blur(b * b, k) - mu_b**2
sab = blur(a * b, k) - mu_a * mu_b
ssim = ((2 * mu_a * mu_b + C1) * (2 * sab + C2)) / ((mu_a**2 + mu_b**2 + C1) * (saa + sbb + C2))
print(f"{ssim.mean():.4f}")
