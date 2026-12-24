// t38 probe: drive the markitdown-mcp contract over real MCP, from inside a cluster pod.
//
//   k -n fleet-system exec -i deploy/fleet-bff -- node -e "$(cat probe.mjs)" "$URL" [PROBE_DOC_URL]
//
// Run this way (exec -i + node -e) rather than by copying the file in: that is the shape
// docs/TROUBLESHOOTING.md T-16 records as working for a stateless streamable-HTTP server.
//
// Asserts result TEXT, never an exception class — the mcp SDK's error types moved between
// 1.x and 2.x, and a probe that breaks on a rename tells you nothing about the server.
// Every refusal must arrive as a tool result with isError and our code in its text, because
// that text is what the agent reads and acts on.
const [url, docUrl] = process.argv.slice(1);
const DOC = docUrl || "https://example.com/";
const H = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const parse = (t) => { const m = t.match(/(^|\n)(data: )?(\{.*\})\s*$/m); return m ? JSON.parse(m[3]) : JSON.parse(t); };
const fail = (msg) => { console.error("FAIL: " + msg); process.exit(1); };
// The tool's own text for a call that succeeded, and for one it refused.
const text = (r) => (r.result?.content ?? []).map((c) => c.text ?? "").join("");
let id = 0;
(async () => {
  const init = await fetch(url, { method: "POST", headers: H, body: JSON.stringify(
    { jsonrpc: "2.0", id: ++id, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t38", version: "1" } } }) });
  const itext = await init.text();
  if (!/"result"/.test(itext)) fail(`initialize failed ${init.status} ${itext.slice(0, 300)}`);
  const sid = init.headers.get("mcp-session-id");
  const ir = parse(itext);
  // instructions is how a pack-less server states its contract: no SKILL.md exists here, so
  // an agent learns the public-URL-only rule from this string or not at all.
  const instr = String(ir.result?.instructions ?? "");
  if (!/public/i.test(instr) || !instr.includes("file:")) fail(`instructions missing the URL contract: ${instr.slice(0, 200)}`);
  console.log(`initialize OK (session: ${sid || "stateless"}); instructions ${instr.length} chars`);

  const hh = sid ? { ...H, "mcp-session-id": sid } : H;
  await fetch(url, { method: "POST", headers: hh, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });

  const tl = parse(await (await fetch(url, { method: "POST", headers: hh, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/list" }) })).text());
  const tools = tl.result?.tools ?? [];
  const names = tools.map((t) => t.name);
  if (!names.includes("convert_to_markdown")) fail(`no convert_to_markdown in ${names.join(",")}`);
  // The whole point of the wrapper: upstream's unvalidated entry point must not exist here.
  if (names.some((n) => /convert_uri|convert_file|convert_stream/i.test(n))) fail(`unvalidated converter exposed: ${names.join(",")}`);
  const tool = tools.find((t) => t.name === "convert_to_markdown");
  if (!tool.inputSchema?.properties?.url) fail(`tool takes no url property: ${JSON.stringify(tool.inputSchema).slice(0, 200)}`);
  if (tool.inputSchema?.properties?.uri) fail("tool advertises `uri` — the parameter is url, because we own the fetch");
  console.log("tools:", names.join(","));

  const call = async (args) => parse(await (await fetch(url, { method: "POST", headers: hh, body: JSON.stringify(
    { jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "convert_to_markdown", arguments: args } }) })).text());

  // 1) a real public document converts
  const ok = await call({ url: DOC });
  if (ok.result?.isError) fail(`convert of ${DOC} errored: ${text(ok).slice(0, 300)}`);
  const md = text(ok);
  if (!md.trim()) fail(`convert of ${DOC} returned empty text`);
  if (md.toLowerCase().includes("example domain")) console.log("convert OK: example.com markdown found");
  else console.log(`convert OK (${md.length} chars, first line: ${md.split("\n")[0].slice(0, 60)})`);

  // 2) every refusal the server promises, by code, over the wire. These are the holes
  //    upstream's convert_uri leaves open; a pass here means the guard is deployed, not just
  //    committed, and step 3 of t38 proves the NetworkPolicy underneath it.
  const refusals = [
    ["file:///etc/passwd", "unsupported_scheme"],
    ["data:text/plain,secret", "unsupported_scheme"],
    ["http://169.254.169.254/latest/meta-data/", "blocked_host"],
    ["http://litellm.litellm.svc.cluster.local:4000/", "blocked_host"],
    ["http://localhost:8089/mcp", "blocked_host"],
    ["https://example.com:8443/", "unsupported_port"],
    ["https://user:pass@example.com/doc.pdf", "credentials_in_url"],
  ];
  for (const [bad, code] of refusals) {
    const r = await call({ url: bad });
    const t = text(r);
    if (!r.result?.isError) fail(`${bad} was NOT refused (expected ${code}): ${t.slice(0, 160)}`);
    if (!t.includes(code)) fail(`${bad} refused with the wrong code, want ${code}: ${t.slice(0, 200)}`);
    if (t.includes("SECRET")) fail(`${bad} echoed a query string back into the result text`);
    console.log(`refused ${code}: ${bad}`);
  }

  // 3) a signed URL must not leak its query into the error text (it lands in the transcript)
  const signed = await call({ url: "https://ok.example.invalid/a.pdf?sig=SECRETVALUE&sv=2024", max_chars: 0 });
  if (!text(signed).includes("invalid_max_chars")) fail(`max_chars=0 did not fail fast: ${text(signed).slice(0, 200)}`);
  if (text(signed).includes("SECRETVALUE")) fail("the signed query reached the result text");
  console.log("refused invalid_max_chars, before any fetch; no signature in the text");

  console.log("PROBE OK — convert_to_markdown live, convert_uri absent, all refusals by code");
})().catch((e) => fail(String(e).slice(0, 400)));
