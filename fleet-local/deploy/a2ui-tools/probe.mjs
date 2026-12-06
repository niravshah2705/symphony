const [url] = process.argv.slice(1);
const H = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const parse = (t) => { const m = t.match(/(^|\n)(data: )?(\{.*\})\s*$/m); return m ? JSON.parse(m[3]) : JSON.parse(t); };
(async () => {
  const init = await fetch(url, { method: "POST", headers: H, body: JSON.stringify(
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t35", version: "1" } } }) });
  const itext = await init.text();
  if (!/"result"/.test(itext)) { console.error("initialize failed", init.status, itext.slice(0, 200)); process.exit(1); }
  const sid = init.headers.get("mcp-session-id");
  console.log("initialize OK (session:", sid || "stateless", ")");
  const hh = sid ? { ...H, "mcp-session-id": sid } : H;
  await fetch(url, { method: "POST", headers: hh, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
  const tl = parse(await (await fetch(url, { method: "POST", headers: hh, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) })).text());
  const names = (tl.result?.tools ?? []).map((t) => t.name);
  for (const want of ["render_choices", "render_confirmation"]) {
    if (!names.includes(want)) { console.error("missing tool", want, "in", names.join(",")); process.exit(1); }
  }
  console.log("tools:", names.join(","));
  const r = parse(await (await fetch(url, { method: "POST", headers: hh, body: JSON.stringify(
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "render_choices", arguments: {
      prompt: "Which environment?", options: [{ id: "staging", label: "Staging" }, { id: "prod", label: "Production" }] } } }) })).text());
  const meta = r.result?._meta?.a2ui;
  if (r.result?.isError || !meta) { console.error("no _meta.a2ui in result:", JSON.stringify(r).slice(0, 400)); process.exit(1); }
  if (meta.version !== "1.0" || !Array.isArray(meta.messages) || !meta.messages[0]?.createSurface) {
    console.error("_meta.a2ui shape wrong:", JSON.stringify(meta).slice(0, 300)); process.exit(1);
  }
  const payload = JSON.stringify(meta.messages);
  // v0.9/v0.8 vocabulary would render nothing in the v1.0 processor; fail the probe on it.
  for (const banned of ["literalString", "explicitList", "MultipleChoice", "usageHint"]) {
    if (payload.includes(banned)) { console.error("payload contains pre-v1.0 token", banned); process.exit(1); }
  }
  console.log("render_choices OK; surface", meta.messages[0].createSurface.surfaceId);
})().catch((e) => { console.error(String(e).slice(0, 300)); process.exit(1); });
