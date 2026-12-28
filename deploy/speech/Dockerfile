# The `speech` service of docker-compose.yml (ADR 0100): server.py with Parakeet and the language guess. The models are
# fetched here, each from a pinned source and checked against its sha256 (models.txt), so the service runs without
# internet. Licenses and credits: NOTICE.
# Parakeet's files come from an image DougBot already published, named by its digest: their author rewrote the
# repository on Hugging Face and the pinned revision is gone from it (doug-0044, addendum 2026-12-19).
FROM --platform=$BUILDPLATFORM ghcr.io/dougbotapp/speech@sha256:cd5fed3a658a97983a24e79580c3dee9005bb48d65d4024603e586f2506c8628 AS parakeet

FROM python:3.12.15-slim-trixie@sha256:a0f57064cbdcd6285fa45f51237ab0b35ea8ebaed06a1f5973e89e19dfb86704 AS base

# The models are the same for every platform: fetched once, on the machine's own.
FROM --platform=$BUILDPLATFORM python:3.12.15-slim-trixie@sha256:a0f57064cbdcd6285fa45f51237ab0b35ea8ebaed06a1f5973e89e19dfb86704 AS models
COPY --from=parakeet /models/parakeet /models/parakeet
COPY models.txt /tmp/models.txt
RUN set -eu; python -c 'import concurrent.futures, pathlib, socket, urllib.request; socket.setdefaulttimeout(60); rows = [l.split() for l in open("/tmp/models.txt") if l.strip() and not l.startswith("#")]; jobs = [(p, u) for _, _, p, u in rows if u.startswith("https://")]; [(pathlib.Path("/models") / p).parent.mkdir(parents=True, exist_ok=True) for p, _ in jobs]; ex = concurrent.futures.ThreadPoolExecutor(max_workers=len(jobs) or 1); list(ex.map(lambda j: urllib.request.urlretrieve(j[1], f"/models/{j[0]}"), jobs)); ex.shutdown(wait=True); [print(f"{s}  /models/{p}") for s, _, p, _ in rows]' \
  | sha256sum -c --quiet -

FROM base
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg \
 && rm -rf /var/lib/apt/lists/*
COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --disable-pip-version-check --root-user-action=ignore --only-binary=:all: \
      --require-hashes -r /tmp/requirements.txt \
 && rm /tmp/requirements.txt
COPY --from=models /models /models
COPY server.py NOTICE /app/
# numpy's OpenBLAS would start a thread per core of the machine, past the service's CPU limit; ONNX Runtime has its own.
ENV PYTHONUNBUFFERED=1 OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
USER 10001:10001
EXPOSE 8000
ENTRYPOINT ["python", "/app/server.py"]
