"""Cloud template check (Modal): compares a render with its reference, scene by scene."""
import modal

app = modal.App("animestudio-compare")
image = modal.Image.debian_slim().apt_install("ffmpeg").pip_install("opencv-python-headless", "numpy")


@app.function(image=image, timeout=600)
def compare(ref: bytes, out: bytes) -> dict:
    import cv2, numpy as np, tempfile, os
    def frames(b):
        p = tempfile.mktemp(suffix=".mp4"); open(p, "wb").write(b)
        cap, fs = cv2.VideoCapture(p), []
        while True:
            ok, f = cap.read()
            if not ok: break
            fs.append(cv2.resize(f, (320, 180)))
        os.remove(p); return fs
    A, B = frames(ref), frames(out)
    n = min(len(A), len(B))
    def cuts(F): return [i for i in range(1, len(F)) if np.mean(cv2.absdiff(F[i], F[i-1])) > 40]
    def motion(F): return [float(np.mean(cv2.absdiff(F[i], F[i-1]))) for i in range(1, len(F))]
    ca, cb = cuts(A), cuts(B)
    cut_hit = sum(any(abs(x - y) <= 1 for y in cb) for x in ca) / max(1, len(ca))
    ma, mb = motion(A[:n]), motion(B[:n])
    mot = 1 - min(1, float(np.mean(np.abs(np.array(ma) - np.array(mb)))) / 30) if n > 1 else 0
    ha = [cv2.calcHist([f], [0, 1, 2], None, [8, 8, 8], [0, 256] * 3) for f in A[:n]]
    hb = [cv2.calcHist([f], [0, 1, 2], None, [8, 8, 8], [0, 256] * 3) for f in B[:n]]
    col = float(np.mean([cv2.compareHist(x, y, cv2.HISTCMP_CORREL) for x, y in zip(ha, hb)])) if n else 0
    score = round(100 * (0.4 * cut_hit + 0.3 * mot + 0.3 * max(0, col)), 1)
    return {"frames": [len(A), len(B)], "cuts_ref": ca, "cuts_out": cb, "cuts": round(cut_hit, 3),
            "motion": round(mot, 3), "color": round(col, 3), "score": score}


@app.local_entrypoint()
def main(ref: str, out: str):
    print(compare.remote(open(ref, "rb").read(), open(out, "rb").read()))
