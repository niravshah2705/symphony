// The decision MCP's contract, proven the way t35 proves a2ui-tools: from inside the cluster, in
// the BFF pod, over streamable HTTP. Run it with
//   kubectl -n fleet-system exec -i deploy/fleet-bff -- node -e "$(cat deploy/decision-mcp/probe.mjs)" \
//     http://decision-mcp.kagent.svc.cluster.local:8000/mcp <session_id>
//
// tools/call is the half that matters. A server that answers but does not write, or writes but
// reports stored=false, both look healthy at tools/list — and the subagent's whole prompt rests on
// "never claim an answer was stored unless stored is true". So the probe asserts the field, then
// t37 reads the row back from Postgres to assert the write actually landed.
const [url, session] = process.argv.slice(1);
const H = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const parse = (t) => { const m = t.match(/(^|\n)(data: )?(\{.*\})\s*$/m); return m ? JSON.parse(m[3]) : JSON.parse(t); };
const rpc = async (id, method, params, sid) => {
  const r = await fetch(url, { method: "POST", headers: sid ? { ...H, "mcp-session-id": sid } : H,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  const text = await r.text();
  if (!r.ok) { console.error(method + " -> " + r.status + ": " + text.slice(0, 200)); process.exit(1); }
  return parse(text);
};
(async () => {
  const init = await fetch(url, { method: "POST", headers: H, body: JSON.stringify(
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t37", version: "1" } } }) });
  const itext = await init.text();
  if (!/"result"/.test(itext)) { console.error("initialize failed", init.status, itext.slice(0, 200)); process.exit(1); }
  const sid = init.headers.get("mcp-session-id");
  console.log("initialize OK (session:", sid || "stateless", ")");
  if (sid) await fetch(url, { method: "POST", headers: { ...H, "mcp-session-id": sid },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });

  const names = ((await rpc(2, "tools/list", undefined, sid)).result?.tools ?? []).map((t) => t.name);
  if (!names.includes("decide_and_store")) { console.error("missing decide_and_store in", names.join(",")); process.exit(1); }
  console.log("tools:", names.join(","));

  const call = await rpc(3, "tools/call", { name: "decide_and_store", arguments: {
    question: "Retry the failed build or fix the flaky test first?",
    session_id: session || "probe",
    choices: ["retry", "fix-test"],
  } }, sid);
  if (call.result?.isError) { console.error("tool error:", JSON.stringify(call.result).slice(0, 400)); process.exit(1); }
  const out = JSON.parse(call.result.content[0].text);
  if (!["retry", "fix-test"].includes(out.answer)) { console.error("answer was not a label:", JSON.stringify(out).slice(0, 300)); process.exit(1); }
  if (out.stored !== true) { console.error("stored !== true (is DATABASE_URL set? the row is the point):", JSON.stringify(out).slice(0, 300)); process.exit(1); }
  console.log("decide_and_store OK; answer=" + out.answer + " record_id=" + out.record_id + " route=" + (out.decision?.route ?? "?"));
})().catch((e) => { console.error(String(e).slice(0, 300)); process.exit(1); });
