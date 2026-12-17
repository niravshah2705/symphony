# decision-mcp MCP server image, loaded into kind by the fleet-local fixes
# script (imagePullPolicy Never), mirroring fleet-local/deploy/a2ui-tools.
# FastMCP serves streamable-HTTP on :8000 at /mcp — the only transport all three
# harnesses (qoder / codex-sdk / claude-agent-sdk) speak as a RemoteMCPServer.
FROM python:3.12-slim-bookworm

# Same mcp floor as a2ui-tools: below the 1.9 line fields the server sets on a
# result are silently dropped by the client.
RUN pip install --no-cache-dir "mcp>=1.9,<2" asyncpg httpx \
 && useradd --system --uid 10001 --no-create-home mcprun

WORKDIR /app
COPY server.py ./

USER 10001
EXPOSE 8000
ENTRYPOINT ["python", "-u", "/app/server.py"]
