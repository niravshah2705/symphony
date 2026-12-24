"""decision-mcp: the decision hook a kagent agent can actually bind.

Why this exists as its own MCP server rather than a Laya feature. The pinned AgentTemplate CRD
(kagent-crds 1.1.0) has no hook/interceptor concept at all — `spec.tools[]` accepts exactly
`mcp` and `subAgent`. So the only way to make "every question goes through the decision
model, and the Q/A is recorded" is a tool that does BOTH in one call: a `subAgent` binding
hands the turn over and the parent never regains control, so persistence cannot live in
the main agent's post-processing. This is the persistence point.

1.1.0 added `subAgent.mode` and `AsTool` is the near-exception to that sentence — it returns
each call's result to the parent, which would make post-call persistence possible. It is not a
way out here: upstream implements the binding in its Go ADK path only and requires BYO images
to implement it themselves, and the runtimes this fleet builds are BYO adapters.

Serves streamable-HTTP MCP on :8000 at /mcp (the only transport all three harnesses speak),
holds no model credential, and reaches Laya only through the adapter Service.
"""

import json
import os
from typing import Optional

import asyncpg
import httpx
from mcp.server.fastmcp import FastMCP

mcp = FastMCP("decision-tools", host="0.0.0.0", port=8000, stateless_http=True)

DECISION_API_URL = os.environ.get(
    "DECISION_API_URL", "http://laya.kagent.svc.cluster.local:8088/v1/decisions"
)
DATABASE_URL = os.environ.get("DATABASE_URL", "")
# tenant-common holds several orgs in one namespace, so a stored answer names whose it is.
FLEET_ORG_ID = os.environ.get("FLEET_ORG_ID", "")
# A CPU forward pass is seconds, not milliseconds; the caller's own turn timeout is longer
# than this, so a hung engine reads as a tool error rather than a stalled conversation.
DECISION_TIMEOUT_S = float(os.environ.get("DECISION_TIMEOUT_S", "60"))


@mcp.tool()
async def decide_and_store(
    question: str,
    session_id: str = "",
    context: str = "",
    choices: Optional[list[str]] = None,
) -> dict:
    """Ask the Laya decision model one question, store the question and answer, and
    return the answer.

    Call this instead of answering a decision question yourself. `question` is the exact
    decision to make. Pass `choices` when the answer must be one of a known set of labels;
    leave it empty for a yes/no judgement. `context` carries the surrounding text the
    decision should read. `session_id` groups the record with the conversation.

    The result carries `answer`, `record_id`, and `decision` with the model's confidence,
    probability table and `route` gate. Never report that an answer was stored unless
    `stored` is true, and never invent an answer when this tool fails.
    """
    if not question.strip():
        raise ValueError("question is required")

    payload = {"question": question, "context": context, "choices": choices or []}
    async with httpx.AsyncClient(timeout=DECISION_TIMEOUT_S) as client:
        response = await client.post(DECISION_API_URL, json=payload)
    if response.status_code >= 400:
        raise RuntimeError(f"decision API returned {response.status_code}: {response.text[:500]}")
    result = response.json()

    answer = result.get("answer")
    # An abstaining engine answers with no label; the adapter sends "" and the row
    # records the empty answer beside decision.abstain rather than the string "None".
    answer_text = "" if answer is None else (answer if isinstance(answer, str) else str(answer))
    record_id = None

    if DATABASE_URL:
        conn = await asyncpg.connect(DATABASE_URL)
        try:
            record_id = await conn.fetchval(
                """
                INSERT INTO agent_answers (org_id, session_id, question, answer, decision)
                VALUES ($1, $2, $3, $4, $5::jsonb)
                RETURNING id
                """,
                FLEET_ORG_ID or None,
                session_id,
                question,
                answer_text,
                json.dumps(result.get("decision", {}), default=str),
            )
        finally:
            await conn.close()

    return {
        "answer": answer_text,
        "decision": result.get("decision", {}),
        "record_id": record_id,
        # False means the row was NOT written: a missing DATABASE_URL must never let a
        # caller claim the answer was persisted.
        "stored": record_id is not None,
    }


if __name__ == "__main__":
    mcp.run(transport="streamable-http")
