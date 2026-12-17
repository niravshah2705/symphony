# Laya decision-model inference service for fleet-local kind.
#
# Revives the image retired in #405 (git show 7acb5f8e^:deploy/gcp/Dockerfile.laya-inference)
# with the same offline-weight strategy: the three checkpoints are baked into the image at
# build time and the runtime never touches the Hub. That choice was load-bearing, not
# cosmetic — safetensors random reads over gcsfuse took ~3.5 min per checkpoint build and
# preloading blocked the port bind, which failed every startup-probe window.
#
# Laya is a CPU inference service, so this image is ~3 GB (torch + 2.3 GB of weights).
# Build + load with: docker build -t fleet-laya:0.1.0 . && kind load docker-image
# fleet-laya:0.1.0 --name flexprice-local  (fleet-local has no registry fast path; see
# fleet-local/docs/SETUP-ENVIRONMENT.md and scripts/fixes/t37-laya-decision.sh).
#
# Two processes run from this image in one pod: `laya-serve` (the engine, loopback-only)
# and `adapter.py` (the fleet-facing contract). See laya.yaml.
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

# CPU-only torch first: the default PyPI wheel bundles CUDA libs this deployment can never
# use and they add ~2 GB to an image that already carries the weights.
RUN pip install --no-cache-dir --upgrade pip \
 && pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu torch \
 && pip install --no-cache-dir "laya[serve]==0.6.0" httpx

# The three checkpoints laya's built-in registry resolves for LAYA_MODELS
# (english,multilingual,typed-decisions). Each is its own Hub repo; all three are public.
RUN pip install --no-cache-dir -U "huggingface_hub[cli]" \
 && hf download convaiinnovations/laya --cache-dir /opt/laya-cache \
 && hf download convaiinnovations/laya-multilingual --cache-dir /opt/laya-cache \
 && hf download convaiinnovations/laya-typed-decisions --cache-dir /opt/laya-cache

# LAYA_PRELOAD builds the checkpoint(s) named in LAYA_MODELS before uvicorn binds, so the
# first decision pays no build latency. The engine binds loopback inside the pod
# (LAYA_HOST is set per-container in laya.yaml) and the adapter is the only caller, so no
# LAYA_API_KEY is needed and laya-serve does not print its open-bind warning.
ENV LAYA_DEVICE=cpu \
    LAYA_PRELOAD=1 \
    HF_HUB_OFFLINE=1 \
    TRANSFORMERS_OFFLINE=1 \
    HF_HUB_CACHE=/opt/laya-cache

WORKDIR /app
COPY adapter.py ./

RUN useradd --system --uid 10001 --no-create-home laya && chown -R laya /app
USER 10001

EXPOSE 8000 8088
CMD ["laya-serve"]
