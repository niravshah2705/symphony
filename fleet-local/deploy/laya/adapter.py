"""Laya decision adapter: the fleet-facing contract in front of `laya-serve`.

Why this file exists. The retired laya deployment failed because the two sides never
spoke the same API: `packages/shared/src/agent/skill-router/laya-client.js` POSTs
`/route` with `{prompt, candidates, top_k}`, while upstream `laya-serve` only answers
`/health`, `/v1/route`, `/v1/systemone`, `/v1/systemone/batch` — and its "route" means
*which checkpoint should read this state*, returning `{model, repo, reason}`, not a
candidate selection. Nothing was ever wrong with the model; the wire was.

This adapter is the translation layer, and it is the only thing the Service exposes.
The engine container binds loopback (see laya.yaml), so laya-serve is unreachable from
any other pod and needs no credential of its own.

Endpoints
  GET  /healthz              probes the engine's /health (readiness/liveness target)
  POST /v1/decisions         {question, context?, choices?, min_confidence?} -> {answer, decision}
  POST /v1/chat/completions  OpenAI wire over the same engine, so LiteLLM can register
                             laya as the model `laya-decision` instead of a raw base URL
  POST /route                the existing laya-client.js skill-routing contract, in the
                             shape that client already reads back (`selected_ids`)
"""

import json
import os
import time
import uuid
from typing import Any, AsyncIterator, Dict, List, Optional

import httpx
from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

app = FastAPI(title="Laya Decision Adapter", version="1.0.0")

# The engine shares the pod's network namespace, so this never leaves the node.
UPSTREAM = os.environ.get("LAYA_UPSTREAM", "http://127.0.0.1:8000").rstrip("/")
# Which checkpoint answers. `typed-decisions` is the one fine-tuned for these workflows
# (0.766 accuracy on the typed-decisions benchmark vs 0.362 for the base encoder).
MODEL = os.environ.get("LAYA_MODEL", "typed-decisions")
# A CPU forward pass is not a 150ms call; the fleet's own skill-router budget is far
# tighter than this and that mismatch is documented in t37-laya-decision.sh.
READ_TIMEOUT_S = float(os.environ.get("LAYA_CLIENT_TIMEOUT_S", "60"))

# laya's own request caps (laya/serve.py). Checked here so an oversized caller gets one
# clear message from the adapter instead of a 422 that names an internal limit.
MAX_CANDIDATES = 100

# A laya answer object carries more than the label; these are the fields worth persisting
# with the answer. Which of them arrive is checkpoint-dependent: the preloaded laya-rl-agent
# answers with choice + probabilities + answer_confidence only, so `route` and `abstain` — the
# conformal gate — appear on the bands that carry them and are absent otherwise. Absent means
# "this engine offers no gate", which is why the allow-list drops missing keys rather than
# writing nulls a reader would have to guess about.
ANSWER_FIELDS = (
    "choice",
    "score",
    "noul",
    "probabilities",
    "prediction_set",
    "abstain",
    "unbound",
    "route",
    "answer_confidence",
)


class DecisionRequest(BaseModel):
    question: str
    context: str = ""
    # When present the decision is a typed choice over these labels; when absent the
    # engine answers the question as a yes/no (noul) judgement with its probability.
    choices: List[str] = Field(default_factory=list)
    min_confidence: Optional[float] = None


class RouteCandidate(BaseModel):
    id: str
    name: Optional[str] = None
    description: str = ""


class RouteRequest(BaseModel):
    prompt: str
    candidates: List[RouteCandidate]
    top_k: int = 3


class ChatMessage(BaseModel):
    role: str
    content: Any = ""


class ChatRequest(BaseModel):
    model: str = MODEL
    messages: List[ChatMessage]
    stream: bool = False
    choices: List[str] = Field(default_factory=list)


def _state_text(question: str, context: str) -> str:
    return f"{context}\n\n{question}".strip() if context.strip() else question.strip()


async def _systemone(state: str, questions: Dict[str, Any], min_confidence: Optional[float]) -> Dict[str, Any]:
    body: Dict[str, Any] = {"state": state, "questions": questions, "model": MODEL}
    if min_confidence is not None:
        body["min_confidence"] = min_confidence
    async with httpx.AsyncClient(timeout=httpx.Timeout(5.0, read=READ_TIMEOUT_S)) as client:
        try:
            response = await client.post(f"{UPSTREAM}/v1/systemone", json=body)
        except httpx.HTTPError as error:
            raise HTTPException(status_code=502, detail=f"laya engine unreachable at {UPSTREAM}: {error}") from error
    if response.status_code >= 400:
        # The engine's own 4xx names the field the caller got wrong; passing it through is
        # the only way a bad question schema is diagnosable from the agent side.
        raise HTTPException(status_code=response.status_code, detail=response.text[:2000])
    return response.json()


def _decision(answer: Dict[str, Any], envelope: Dict[str, Any]) -> Dict[str, Any]:
    decision = {key: answer[key] for key in ANSWER_FIELDS if key in answer}
    decision["model"] = envelope.get("model", MODEL)
    if isinstance(envelope.get("usage"), dict):
        decision["usage"] = envelope["usage"]
    return decision


async def decide(question: str, context: str, choices: List[str], min_confidence: Optional[float] = None) -> Dict[str, Any]:
    """One question in, answer + decision envelope out. Single source for every surface."""
    if not question.strip():
        raise HTTPException(status_code=400, detail="question is required")
    if choices:
        if len(choices) > MAX_CANDIDATES:
            raise HTTPException(status_code=422, detail=f"choices exceeds laya's {MAX_CANDIDATES}-option cap")
        spec = {
            "type": "choice",
            "instructions": "Select the option that answers the question.",
            "criteria": {choice: choice for choice in choices},
        }
    else:
        spec = {"type": "noul", "instructions": question.strip()}
    envelope = await _systemone(_state_text(question, context), {"decision": spec}, min_confidence)
    raw = (envelope.get("answers") or {}).get("decision")
    if not isinstance(raw, dict):
        raise HTTPException(status_code=502, detail="laya returned no answer for the decision question")
    # An abstaining engine has no label to give back; the empty answer plus
    # decision.abstain=true is the honest pair, not a fabricated choice.
    answer = raw.get("choice") if choices else ("yes" if float(raw.get("noul") or 0.0) >= 0.5 else "no")
    if choices and answer is None:
        answer = ""
    return {"answer": answer, "decision": _decision(raw, envelope)}


@app.get("/healthz")
async def healthz() -> Dict[str, Any]:
    async with httpx.AsyncClient(timeout=httpx.Timeout(3.0, read=10.0)) as client:
        try:
            response = await client.get(f"{UPSTREAM}/health")
        except httpx.HTTPError as error:
            raise HTTPException(status_code=503, detail=f"engine not reachable: {error}") from error
    if response.status_code != 200:
        raise HTTPException(status_code=503, detail=f"engine answered {response.status_code}")
    # Readiness must wait for the preload, or the first decision lands on a pod whose
    # checkpoint is still building and the probe has told the Deployment nothing.
    body = response.json() if response.content else {}
    return {"status": "ok", "service": "laya-decision", "model": MODEL, "engine": body}


@app.post("/v1/decisions")
async def decisions(req: DecisionRequest) -> Dict[str, Any]:
    return await decide(req.question, req.context, req.choices, req.min_confidence)


@app.post("/route")
async def route(req: RouteRequest) -> Dict[str, Any]:
    """The `routeWithLaya` contract: ranked candidate ids for a prompt."""
    candidates = [c for c in req.candidates if c.id]
    if not candidates:
        return {"selected_ids": [], "results": [], "model": MODEL}
    if len(candidates) > MAX_CANDIDATES:
        # Fail loud rather than truncating: the caller's own fallback is passthrough,
        # which is a better outcome than silently ranking a subset of the skills.
        raise HTTPException(status_code=422, detail=f"candidates exceeds laya's {MAX_CANDIDATES}-option cap")
    # Labels are the ids, so the engine's answer is directly usable; the descriptions are
    # what it actually reads. `name` rides along in the criterion text for a match signal.
    criteria = {c.id: f"{c.name or c.id}: {c.description or c.id}" for c in candidates}
    spec = {"type": "choice", "instructions": "Select the candidate best suited to handle the prompt.", "criteria": criteria}
    envelope = await _systemone(_state_text(req.prompt, ""), {"route": spec}, None)
    raw = (envelope.get("answers") or {}).get("route")
    if not isinstance(raw, dict):
        raise HTTPException(status_code=502, detail="laya returned no answer for the route question")
    probabilities = raw.get("probabilities") or {}
    ranked = sorted(probabilities.items(), key=lambda kv: kv[1], reverse=True)
    top = [candidate_id for candidate_id, _score in ranked[: max(1, req.top_k)]]
    return {
        "model": envelope.get("model", MODEL),
        "selected_ids": top,
        "results": [{"id": candidate_id, "score": score} for candidate_id, score in ranked[: max(1, req.top_k)]],
        "total_candidates": len(candidates),
        "decision": _decision(raw, envelope),
    }


def _chat_completion(content: str, model: str, usage: Dict[str, Any]) -> Dict[str, Any]:
    completion = {
        "id": f"chatcmpl-{uuid.uuid4().hex[:24]}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": model,
        "choices": [{"index": 0, "message": {"role": "assistant", "content": content}, "finish_reason": "stop"}],
    }
    if usage:
        completion["usage"] = {
            "prompt_tokens": int(usage.get("input_tokens") or 0),
            "completion_tokens": int(usage.get("output_tokens") or 0),
            "total_tokens": int(usage.get("input_tokens") or 0) + int(usage.get("output_tokens") or 0),
        }
    return completion


@app.post("/v1/chat/completions")
async def chat_completions(req: ChatRequest) -> Any:
    """OpenAI wire over the decision engine — the only reason laya is a LiteLLM upstream.

    The message content is the answer, so a harness can consume it as an ordinary model,
    while the full decision envelope rides in the same payload for a caller that wants it.
    """
    question = next((str(m.content) for m in reversed(req.messages) if m.role == "user"), "")
    result = await decide(question, "", req.choices)
    payload = json.dumps(result, ensure_ascii=False, default=str)
    completion = _chat_completion(payload, req.model, result["decision"].get("usage") or {})
    if not req.stream:
        return JSONResponse(content=completion)
    chunk = {
        "id": completion["id"],
        "object": "chat.completion.chunk",
        "created": completion["created"],
        "model": completion["model"],
        "choices": [{"index": 0, "delta": {"role": "assistant", "content": payload}, "finish_reason": "stop"}],
    }

    async def sse() -> AsyncIterator[str]:
        yield f"data: {json.dumps(chunk, ensure_ascii=False)}\n\n"
        yield "data: [DONE]\n\n"

    return StreamingResponse(sse(), media_type="text/event-stream")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8088")))
