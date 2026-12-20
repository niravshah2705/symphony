import json, time, uuid, sys
from http.server import BaseHTTPRequestHandler, HTTPServer

WATCH = ("baggage", "traceparent", "x-fleet-org-id", "x-fleet-project-id", "x-fleet-user-id", "authorization")
MOCK_TEXT = "mock reply"
# Split across deltas on purpose. The ModelConfigs kagent renders all set
# `stream: true`, and this stub used to answer every request with a
# non-streamed chat.completion body: LiteLLM then converted it into one chunk
# with an EMPTY delta, so the harness received a clean completion carrying zero
# text and the task settled COMPLETED with no parts at all. A client that reads
# only the first chunk, or concatenates without a separator, shows up here
# instead of passing silently.
MOCK_DELTAS = ("mock ", "reply")


def chunk(cid, model, delta, finish, usage=None):
    out = {
        "id": cid,
        "object": "chat.completion.chunk",
        "created": int(time.time()),
        "model": model,
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
    }
    if usage is not None:
        out["usage"] = usage
    return out


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_GET(self):
        if self.path.rstrip("/").endswith("/models"):
            self.write_json({
                "object": "list",
                "data": [{"id": "mock-gpt", "object": "model", "owned_by": "mock"}],
            })
        else:
            self.send_error(404)

    def do_POST(self):
        path = self.path.split("?")[0].rstrip("/")
        # The harness engines arrive on different wires: codex calls
        # POST /v1/responses and claude calls POST /v1/messages, both of which
        # LiteLLM forwards to this upstream verbatim (values-base.yaml routes
        # mock-gpt by api_base, not by path). Answering only
        # /v1/chat/completions made every codex/claude live turn fail with
        # "OpenAIException" even though the kagent (chat-wire) agents passed —
        # so the mock now speaks all three harness wires.
        if path.endswith("/responses"):
            self.responses_api(self.read_body())
            return
        if path.endswith("/messages"):
            self.messages_api(self.read_body())
            return
        body = self.read_body()
        echo = {k.lower(): v for k, v in self.headers.items() if k.lower() in WATCH}
        if "authorization" in echo:
            echo["authorization"] = echo["authorization"][:12] + "...(redacted)"
        print("MOCK_HEADERS " + json.dumps(echo), flush=True)
        if body.get("stream"):
            self.stream_completion(body, echo)
        else:
            self.json_completion(body, echo)

    def read_body(self):
        n = int(self.headers.get("Content-Length", 0))
        return json.loads(self.rfile.read(n) or b"{}")

    def write_json(self, resp):
        data = json.dumps(resp).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def start_stream(self):
        # No Content-Length: the close delimits the response, which is what a
        # stream of unknown length needs.
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

    def json_completion(self, body, echo):
        resp = {
            "id": "chatcmpl-" + uuid.uuid4().hex,
            "object": "chat.completion",
            "created": int(time.time()),
            "model": body.get("model", "mock-gpt"),
            "choices": [{"index": 0, "message": {"role": "assistant", "content": MOCK_TEXT}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 120, "completion_tokens": 45, "total_tokens": 165},
            "fleet_echo_headers": echo,
        }
        self.write_json(resp)

    def stream_completion(self, body, echo):
        cid = "chatcmpl-" + uuid.uuid4().hex
        model = body.get("model", "mock-gpt")
        usage = {"prompt_tokens": 120, "completion_tokens": 45, "total_tokens": 165}
        self.start_stream()

        def event(payload):
            self.wfile.write(b"data: " + json.dumps(payload).encode() + b"\n\n")
            self.wfile.flush()

        for i, text in enumerate(MOCK_DELTAS):
            # The OpenAI shape puts the role on the first delta only.
            delta = {"role": "assistant", "content": text} if i == 0 else {"content": text}
            event(chunk(cid, model, delta, None))
        event(chunk(cid, model, {}, "stop", usage))
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()

    def responses_api(self, body):
        # Minimal OpenAI Responses API (codex wire): one assistant message
        # whose only content is output_text. Streamed, it is the standard
        # response.created / output-item / text-delta / response.completed
        # event sequence.
        rid = "resp_" + uuid.uuid4().hex
        message = {
            "id": "msg_" + rid,
            "type": "message",
            "role": "assistant",
            "content": [{"type": "output_text", "text": MOCK_TEXT}],
        }
        resp_obj = {
            "id": rid,
            "object": "response",
            "created_at": int(time.time()),
            "model": body.get("model", "mock-gpt"),
            "status": "completed",
            "output": [message],
            "output_text": MOCK_TEXT,
            "usage": {"input_tokens": 120, "output_tokens": 45, "total_tokens": 165},
        }
        if not body.get("stream"):
            self.write_json(resp_obj)
            return
        self.start_stream()

        def event(payload):
            self.wfile.write(b"event: " + payload["type"].encode() + b"\ndata: " + json.dumps(payload).encode() + b"\n\n")
            self.wfile.flush()

        event({"type": "response.created", "response": resp_obj})
        event({"type": "response.output_item.added", "output_index": 0, "item": {**message, "content": []}})
        event({"type": "response.content_part.added", "item_id": message["id"], "output_index": 0, "content_index": 0, "part": {"type": "output_text", "text": ""}})
        for text in MOCK_DELTAS:
            event({"type": "response.output_text.delta", "item_id": message["id"], "output_index": 0, "content_index": 0, "delta": text})
        event({"type": "response.output_text.done", "item_id": message["id"], "output_index": 0, "content_index": 0, "text": MOCK_TEXT})
        event({"type": "response.content_part.done", "item_id": message["id"], "output_index": 0, "content_index": 0, "part": message["content"][0]})
        event({"type": "response.output_item.done", "output_index": 0, "item": message})
        event({"type": "response.completed", "response": resp_obj})
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()

    def messages_api(self, body):
        # Minimal Anthropic Messages API (claude wire), including the
        # message_start / content_block_delta / message_stop SSE event names
        # the claude SDK parses; ?beta=true from LiteLLM is ignored.
        mid = "msg_" + uuid.uuid4().hex
        resp = {
            "id": mid,
            "type": "message",
            "role": "assistant",
            "model": body.get("model", "mock-gpt"),
            "content": [{"type": "text", "text": MOCK_TEXT}],
            "stop_reason": "end_turn",
            "stop_sequence": None,
            "usage": {"input_tokens": 120, "output_tokens": 45},
        }
        if not body.get("stream"):
            self.write_json(resp)
            return
        self.start_stream()

        def event(payload):
            self.wfile.write(b"event: " + payload["type"].encode() + b"\ndata: " + json.dumps(payload).encode() + b"\n\n")
            self.wfile.flush()

        event({"type": "message_start", "message": {**resp, "content": []}})
        event({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})
        for text in MOCK_DELTAS:
            event({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}})
        event({"type": "content_block_stop", "index": 0})
        event({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 45}})
        event({"type": "message_stop"})

    def log_message(self, *a):
        pass


HTTPServer(("0.0.0.0", 8000), H).serve_forever()
