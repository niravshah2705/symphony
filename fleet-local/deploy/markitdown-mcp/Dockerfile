# markitdown-mcp image: our hardened wrapper (server.py) around Microsoft MarkItDown,
# loaded into kind by fleet-local/scripts/fixes/t38-markitdown.sh. imagePullPolicy is
# Never — this image only ever exists inside the cluster (fleet-local only; see
# docs/KAGENT_LOCAL_TO_GKE.md).
#
# NOT upstream's `markitdown-mcp` package. That one (0.0.1a9, still alpha) exposes
# convert_uri(uri) and hands the URI to MarkItDown, which fetches it with a
# redirect-following requests session that validates no address and accepts file:/data:.
# On an unauthenticated shared pod that is an SSRF + local-file-read primitive. server.py
# owns the fetch and only ever passes MarkItDown an in-memory buffer.
#
# No supergateway, no node, no subprocess: PID 1 is the server and every conversion runs
# in-process on a worker thread. deploy/webfetch/Dockerfile:7-17 records what the shim
# costs (9,640 zombie children in 15 days on one shared pod), and t38 step 6 counts
# /proc/1/task after a probe run to prove this pod does not repeat it.
FROM python:3.12-slim-bookworm

# mcp stays on the 1.x line the rest of fleet-local pins (a2ui-tools/Dockerfile:9,
# decision-mcp/Dockerfile): 2.x moved FastMCP to mcp.server.mcpserver.MCPServer, so the
# import in server.py would fail at bind time — CrashLoopBackOff on a pod that is otherwise
# correct. markitdown declares no `mcp` dependency, so nothing here fights that pin.
#
# markitdown 0.1.10 == upstream commit 06dd724d5ea980f03a25de87a02f5d25c68addd3
# (c2fccff3db0d5fe168e468394d0b80817f17467b is the annotated tag object, not the commit).
# requires-python is ">=3.10,<3.15", so 3.12 is inside the supported window.
#
# The extras are the ones that need no credential and no second network path:
#   pdf docx pptx xlsx xls outlook  -> local parsers only (pdfminer, python-docx,
#                                       openpyxl, xlrd, extract-msg)
# Deliberately NOT installed, each for a reason worth keeping:
#   az-doc-intel / az-content-understanding — would POST tenant documents to Azure, and
#     the public-only egress NetworkPolicy would NOT catch that (Azure endpoints are
#     public). Only this install list stops it.
#   audio-transcription — needs ffmpeg on PATH and pulls faster-whisper's model weights.
#   youtube-transcription — fetches by itself; server.py also never sets StreamInfo.url,
#     so this is a second, independent layer against the same bypass.
#
# Size note: measured 686 MB for `fleet-markitdown-mcp:0.1.0` (python:3.12-slim-bookworm plus
# pandas via `xlsx`/`xls`, onnxruntime for magika, pdfminer, lxml, Pillow). Less than the ~1 GB
# first predicted, still enough that `kind load docker-image` takes minutes — t38 prints
# `docker images` after the build so a change here is visible. If it ever becomes unacceptable,
# drop the two spreadsheet extras and update the format list in server.py's docstring and
# fleet-local/docs/SETUP-ENVIRONMENT.md to say spreadsheets are out of range.
RUN pip install --no-cache-dir \
      "mcp>=1.9,<2" \
      "markitdown[pdf,docx,pptx,xlsx,xls,outlook]==0.1.10" \
      httpx \
 && useradd --system --uid 10001 --no-create-home mcprun

WORKDIR /app
COPY server.py ./

USER 10001
# 8089: the next free port in fleet-local/deploy (80/443/3123/3124/4000/4060/4180/5432/
# 6379/8000/8083/8087/8088/9000 are taken), and the same number in the Service, the
# RemoteMCPServer URL and server.py's default.
EXPOSE 8089
ENV PYTHONUNBUFFERED=1 HOST=0.0.0.0 PORT=8089
ENTRYPOINT ["python", "-u", "/app/server.py"]
