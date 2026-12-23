'use strict';

/**
 * Chat attachments: upload -> extract -> chunk -> embed -> index, plus
 * retrieval and an LLM-synthesized "ask" endpoint. Split out of agent.js
 * (already large) since this is a fully self-contained, newly-added surface.
 *
 * Ingestion/retrieval logic lives in @software-factory/shared/attachments/service.js
 * (no LLM-calling code there — that package has no agent-SDK dependency); the
 * /ask endpoint's LLM synthesis is implemented here instead, where
 * resolveLlm/createChatModel are already available.
 */

const express = require('express');
const { randomUUID } = require('node:crypto');
const { getConversation } = require('@software-factory/shared/store');
const { asyncHandler } = require('@software-factory/shared/util');
const { CONFIG } = require('@software-factory/shared/config');
const { SENTINEL_TOKEN } = require('@software-factory/shared/egress');
const { getSettings } = require('@software-factory/shared/store');
const { resolveLlm, createChatModel } = require('@software-factory/shared/agent/llm');
const langfuse = require('@software-factory/shared/agent/langfuse');
const {
  buildRunContext, runContextMetadata, runContextTags, contextTelemetryEnabled,
} = require('@software-factory/shared/agent/run-context');
const { normalizeEventContext, matchesEventContext } = require('@software-factory/shared/messaging/events');
const { redactSecrets } = require('@software-factory/shared/agent/tools/exec');
const attachmentsService = require('@software-factory/shared/attachments/service');
const attachmentTypes = require('@software-factory/shared/attachments/types');
const { isValidAttachmentId } = require('@software-factory/shared/attachments/model');

const CONV_ID_PATTERN = /^conv_[A-Za-z0-9_-]{1,64}$/;
const MAX_REDACT_BYTES = 1_000_000; // matches agent.js's redactUserText cap
const redactUserText = (value) => redactSecrets(String(value == null ? '' : value), [], MAX_REDACT_BYTES);

const router = express.Router();

function requestWorkspaceContext(req) {
  const getHeader = (name) => {
    if (req && typeof req.get === 'function') return req.get(name);
    return req && req.headers ? req.headers[name] : undefined;
  };
  return normalizeEventContext({
    organizationId: getHeader('x-ai-fleet-organization-id') || '',
    projectId: getHeader('x-ai-fleet-project-id') || '',
  });
}

function resolveOrgProjectContext(req, conversation = null) {
  const reqContext = requestWorkspaceContext(req);
  const organizationId = reqContext.organizationId || (conversation && (conversation.orgId || conversation.organizationId)) || '';
  const projectId = reqContext.projectId || (conversation && (conversation.nativeProjectId || conversation.projectId)) || '';
  return normalizeEventContext({ organizationId, projectId });
}

function conversationForRequest(req, id) {
  const conversation = getConversation(id);
  if (!conversation) return null;
  const headerContext = requestWorkspaceContext(req);
  if (headerContext.organizationId || headerContext.projectId) {
    return matchesEventContext(conversation, headerContext) ? conversation : null;
  }
  return conversation;
}

// Attachments/RAG require organization and project context, resolved either from
// explicit request headers or falling back to the conversation's stored context.
function requireOrgProjectContext(req, res, conversation = null) {
  const context = resolveOrgProjectContext(req, conversation);
  if (!context.organizationId || !context.projectId) {
    res.status(400).json({ error: 'An organization and project must be selected to use attachments.' });
    return null;
  }
  return context;
}

function attachmentDeps(context) {
  return {
    embeddingApiKey: CONFIG.EGRESS_PROXY_URL ? SENTINEL_TOKEN : getSettings().antigravityApiKey || '',
    workspaceContext: context,
  };
}

// Duplicated in business-pipeline.js/rubric-middleware.js/framework.js —
// small enough that extracting a shared helper isn't worth a new
// cross-module dependency for this one call site.
function messageText(response) {
  if (!response) return '';
  const content = response.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => (typeof part === 'string' ? part : part && part.text) || '').join('');
  return '';
}

// GET /api/agent/attachment-types — canonical allowlist, so the composer's
// drag/drop filter never drifts from server-side enforcement. NOT nested
// under /conversations/ — agent.js already registers GET /conversations/:id,
// which would otherwise shadow a single-segment /conversations/attachment-types
// path (Express matches route order, and :id matches any literal segment).
router.get('/attachment-types', (req, res) => {
  res.json({ types: attachmentTypes.SUPPORTED_ATTACHMENT_TYPES, maxBytes: attachmentTypes.MAX_ATTACHMENT_BYTES });
});

// POST /api/agent/conversations/:id/attachments — validate + mint a signed
// GCS upload URL. The browser PUTs bytes directly to GCS next.
router.post(
  '/conversations/:id/attachments',
  asyncHandler(async (req, res) => {
    const id = String(req.params.id || '');
    if (!CONV_ID_PATTERN.test(id)) return res.status(400).json({ error: 'Invalid conversation id.' });
    const conversation = conversationForRequest(req, id);
    if (!conversation) return res.status(404).json({ error: 'Conversation not found.' });
    const context = requireOrgProjectContext(req, res, conversation);
    if (!context) return;

    const body = req.body || {};
    const result = await attachmentsService.mintUpload(
      {
        orgId: context.organizationId,
        projectId: context.projectId,
        conversationId: id,
        filename: body.filename,
        mimeType: body.mimeType,
        size: body.size,
      },
      attachmentDeps(context)
    );
    res.status(201).json(result);
  })
);

// POST /api/agent/conversations/:id/attachments/:attachmentId/complete —
// verify the object actually landed in GCS (never trust the browser's claim),
// then run the ingest pipeline for extractable types.
router.post(
  '/conversations/:id/attachments/:attachmentId/complete',
  asyncHandler(async (req, res) => {
    const id = String(req.params.id || '');
    const attachmentId = String(req.params.attachmentId || '');
    if (!CONV_ID_PATTERN.test(id)) return res.status(400).json({ error: 'Invalid conversation id.' });
    if (!isValidAttachmentId(attachmentId)) return res.status(400).json({ error: 'Invalid attachment id.' });
    const conversation = conversationForRequest(req, id);
    if (!conversation) return res.status(404).json({ error: 'Conversation not found.' });
    const context = requireOrgProjectContext(req, res, conversation);
    if (!context) return;

    const attachment = await attachmentsService.completeUpload(
      { orgId: context.organizationId, projectId: context.projectId, conversationId: id, attachmentId },
      attachmentDeps(context)
    );
    res.json({ attachment });
  })
);

// GET /api/agent/conversations/:id/attachments — list, for chip rendering and
// status polling.
router.get(
  '/conversations/:id/attachments',
  asyncHandler(async (req, res) => {
    const id = String(req.params.id || '');
    if (!CONV_ID_PATTERN.test(id)) return res.status(400).json({ error: 'Invalid conversation id.' });
    const conversation = conversationForRequest(req, id);
    if (!conversation) return res.status(404).json({ error: 'Conversation not found.' });

    const context = resolveOrgProjectContext(req, conversation);
    if (!context.organizationId || !context.projectId) {
      return res.json({ attachments: [] });
    }

    const attachments = await attachmentsService.listAttachments(
      { orgId: context.organizationId, projectId: context.projectId, conversationId: id },
      attachmentDeps(context)
    );
    res.json({ attachments: attachments || [] });
  })
);

// DELETE /api/agent/conversations/:id/attachments/:attachmentId
router.delete(
  '/conversations/:id/attachments/:attachmentId',
  asyncHandler(async (req, res) => {
    const id = String(req.params.id || '');
    const attachmentId = String(req.params.attachmentId || '');
    if (!CONV_ID_PATTERN.test(id)) return res.status(400).json({ error: 'Invalid conversation id.' });
    if (!isValidAttachmentId(attachmentId)) return res.status(400).json({ error: 'Invalid attachment id.' });
    const conversation = conversationForRequest(req, id);
    if (!conversation) return res.status(404).json({ error: 'Conversation not found.' });
    const context = requireOrgProjectContext(req, res, conversation);
    if (!context) return;

    await attachmentsService.removeAttachment(
      { orgId: context.organizationId, projectId: context.projectId, conversationId: id, attachmentId },
      attachmentDeps(context)
    );
    res.json({ ok: true });
  })
);

// GET /api/agent/conversations/:id/attachments/search?q=... — pure retrieval,
// no LLM call: filename+snippet result cards, the same shape as the existing
// lexical documents/memory sources in the knowledge-intent fan-out.
router.get(
  '/conversations/:id/attachments/search',
  asyncHandler(async (req, res) => {
    const id = String(req.params.id || '');
    if (!CONV_ID_PATTERN.test(id)) return res.status(400).json({ error: 'Invalid conversation id.' });
    const conversation = conversationForRequest(req, id);
    if (!conversation) return res.status(404).json({ error: 'Conversation not found.' });
    const context = resolveOrgProjectContext(req, conversation);
    if (!context.organizationId || !context.projectId) return res.json({ results: [] });

    const query = redactUserText(String((req.query && req.query.q) || '').trim());
    if (!query) return res.json({ results: [] });

    const chunks = await attachmentsService.searchAttachments({ conversationId: id, query, limit: 5 }, attachmentDeps(context));
    res.json({
      results: chunks.map((chunk) => ({
        attachmentId: chunk.attachmentId,
        filename: chunk.filename,
        snippet: String(chunk.text || '').slice(0, 400),
      })),
    });
  })
);

// POST /api/agent/conversations/:id/attachments/ask — retrieve + synthesize a
// hosted-LLM answer. Deliberately separate from the local-only `general`
// intent (local-intelligence.js's documented local-model-only guarantee) —
// attaching a file is an explicit, opt-in action, unlike arbitrary typed chat
// text, so crossing to a hosted provider here doesn't weaken that guarantee.
// Known gap: image attachments are not inlined as multimodal content in this
// pass (no precedent for that anywhere in this codebase yet) — they're stored
// and viewable, but don't contribute to the synthesized answer below.
router.post(
  '/conversations/:id/attachments/ask',
  asyncHandler(async (req, res) => {
    const id = String(req.params.id || '');
    if (!CONV_ID_PATTERN.test(id)) return res.status(400).json({ error: 'Invalid conversation id.' });
    const conversation = conversationForRequest(req, id);
    if (!conversation) return res.status(404).json({ error: 'Conversation not found.' });
    const context = requireOrgProjectContext(req, res, conversation);
    if (!context) return;

    const question = redactUserText(String((req.body && req.body.question) || '').trim());
    if (!question) return res.status(400).json({ error: 'question is required.' });

    const chunks = await attachmentsService.searchAttachments({ conversationId: id, query: question, limit: 5 }, attachmentDeps(context));
    if (!chunks.length) {
      return res.json({ answer: "I couldn't find anything in this conversation's attachments to answer that.", citations: [] });
    }

    const settings = getSettings();
    const llm = await resolveLlm(settings, 'thinking');
    if (!llm || !llm.provider) return res.status(400).json({ error: 'No thinking model is configured.' });
    const model = createChatModel(llm, { json: false });
    const excerpts = chunks.map((c, i) => `[${i + 1}] (${c.filename})\n${c.text}`).join('\n\n');
    const system = 'Answer the question using ONLY the attached excerpts below. Cite sources as [1], [2], etc. '
      + 'If the excerpts do not contain the answer, say so plainly rather than guessing.';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    let answer;
    // This is the workspace chat's only hosted model call, and until now it emitted no
    // trace at all — the conversation the person is looking at was invisible to the
    // trace sink while the planner and coder runs from the same org were not. The session
    // is the conversation id itself, so a chat turn groups with the kagent turns the
    // fleet path already stamps on `conv_*` (services/gateway/src/kagent-a2a.js).
    //
    // Opt-in, and inert in both directions it can fail: with the gate off, or with
    // Langfuse unconfigured, `traceAgentRun` runs the callback untouched. Nothing about
    // the answer changes.
    const runCtx = buildRunContext({
      orgId: context.organizationId,
      projectId: context.projectId,
      conversationId: id,
      workflow: 'agent-chat',
      agent: 'agent-chat',
      harness: 'chat-rag',
      runtime: 'chat-rag',
      runId: `ask_${randomUUID()}`,
    });
    // Tracing bootstraps lazily and per process, so a chat turn has to ask for it the
    // same way a planner run does. A false return means "not configured", and the run
    // proceeds untraced exactly as it did before this block existed.
    const traced = contextTelemetryEnabled(runCtx) && langfuse.configureLangfuse(settings);
    try {
      const run = async () => {
        const response = await model.invoke(
          [['system', system], ['human', `${excerpts}\n\nQuestion: ${question}`]],
          { signal: controller.signal, runName: 'attachments-ask' }
        );
        return { response };
      };
      // Per-turn token usage is deliberately not stamped here: that is the one-generation-
      // per-turn work, and a half-shaped usage block on a trace is worse than none because
      // the panel would render it as a real number.
      const outcome = traced
        ? await langfuse.traceAgentRun(
          {
            name: 'agent-chat:attachments-ask',
            traceName: 'agent-chat',
            // The question is tenant content on a path that already sends it to a hosted
            // provider, bounded the same way a harness bounds a prompt. Credential-shaped
            // text was redacted above by redactUserText.
            input: question.slice(0, 20_000),
            metadata: { ...runContextMetadata(runCtx), citations: chunks.length },
            tags: runContextTags(runCtx),
            userId: runCtx.userId || null,
            sessionId: runCtx.sessionId || null,
            model: llm.model || '',
            llm,
            describe: (value) => ({
              output: { answer: String((value && value.response && messageText(value.response)) || '').slice(0, 4_000), citations: chunks.length },
              metadata: runContextMetadata(runCtx),
            }),
          },
          run
        )
        : await run();
      answer = messageText(outcome && outcome.response);
    } finally {
      clearTimeout(timer);
    }

    res.json({
      answer,
      citations: chunks.map((c) => ({ attachmentId: c.attachmentId, filename: c.filename, snippet: String(c.text || '').slice(0, 400) })),
    });
  })
);

module.exports = router;
