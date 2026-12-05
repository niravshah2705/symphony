# a2ui-tools MCP server image, loaded into kind by the fleet-local fixes
# script (imagePullPolicy Never), mirroring fleet-local/deploy/webfetch.
# FastMCP serves streamable-HTTP on :8000 at /mcp for all three harnesses —
# codex and claude runtimes only speak streamable-HTTP MCP.
FROM python:3.12-slim-bookworm

# Result-level `_meta` (where the A2UI messages ride) landed in the 1.9 line;
# below it the field is dropped and surfaces silently stop reaching clients.
RUN pip install --no-cache-dir "mcp>=1.9,<2" \
 && useradd --system --uid 10001 --no-create-home mcprun

WORKDIR /app
COPY payloads.py server.py ./

USER 10001
EXPOSE 8000
ENTRYPOINT ["python", "-u", "/app/server.py"]
