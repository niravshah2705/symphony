# Fleet web-fetch MCP: mcp-server-fetch serving streamable-HTTP directly.
#
# The Deployment/Service/NetworkPolicy live here (platform-shared, one instance
# in ns kagent); the tenant chart renders one RemoteMCPServer CR per org
# pointing at this Service.
#
# Why there is no supergateway in front of it any more: supergateway (<=4.4.0,
# verified) spawns a /bin/sh + mcp-server-fetch child pair per stateless
# streamable-HTTP POST and never reaps it (transport.onclose never fires on that
# path; upstream issues #108/#111/#124 all closed unmerged). One shared pod
# leaked 9,640 zombies in 15 days, pinned the kind VM, and took the stack to 502.
# mcp-server-fetch gained its own `--transport streamable-http` (python MCP SDK
# 2.x, which carries the FastMCP session-cleanup fix), so the shim is gone and
# there is a single in-process server that spawns no children to leak. Node is
# deliberately NOT installed: with no node on PATH the tool uses its pure-python
# extractor (--no-readability-js behavior by default), so not even Readability
# runs as a child process.
#
# SSRF posture: unchanged and now double-enforced — the NetworkPolicy next to
# this file allows egress to public 80/443 + DNS only, AND the tool itself
# refuses private/loopback/link-local hosts unless --allow-private-ips is passed.
FROM python:3.12-bookworm

RUN pip install --no-cache-dir mcp-server-fetch==2026.12.5

EXPOSE 8087
# The transport reads HOST/PORT (default 127.0.0.1:3001); the MCP endpoint is
# /mcp, the same path the RemoteMCPServer CRs dial.
ENV HOST=0.0.0.0 PORT=8087
ENTRYPOINT ["mcp-server-fetch", "--transport", "streamable-http"]
