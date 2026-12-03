'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  requestContext,
  contextHeaders,
  forwardRequestContext,
  enforcePinnedOrganization,
  requireOrganizationContext,
  notificationsRequested,
  deprecatedUiRequested,
  toBeReleasedUiRequested,
} = require('./request-context');

function req(headers = {}) {
  return { headers, get: (name) => headers[String(name).toLowerCase()] };
}

test('reads and forwards the exact organization/project context headers', () => {
  const request = req({
    'x-ai-fleet-organization-id': 'org-1',
    'x-ai-fleet-project-id': 'project:2',
  });
  assert.deepEqual(requestContext(request), { organizationId: 'org-1', projectId: 'project:2', isDefaultProject: false, llmGateway: '', traceparent: '' });
  assert.deepEqual(contextHeaders(requestContext(request)), {
    'x-ai-fleet-organization-id': 'org-1',
    'x-ai-fleet-project-id': 'project:2',
  });
  assert.deepEqual(forwardRequestContext(request, { accept: 'application/json' }), {
    accept: 'application/json',
    'x-ai-fleet-organization-id': 'org-1',
    'x-ai-fleet-project-id': 'project:2',
  });
});

test('drops malformed or unbounded context ids', () => {
  assert.deepEqual(requestContext(req({
    'x-ai-fleet-organization-id': 'bad value\n',
    'x-ai-fleet-project-id': 'x'.repeat(161),
  })), { organizationId: '', projectId: '', isDefaultProject: false, llmGateway: '', traceparent: '' });
});

test('llm-gateway flag: honored only when the deployment has the gateway enabled', () => {
  const request = req({
    'x-ai-fleet-organization-id': 'org-1',
    'x-ai-fleet-llm-gateway': ' LangSmith ',
  });
  // Default deployment (gate off): the header is dropped at ingestion.
  assert.equal(requestContext(request).llmGateway, '');
  // Gate on: the value is normalized and surfaced.
  assert.equal(requestContext(request, { llmGatewayEnabled: true }).llmGateway, 'langsmith');
});

test('llm-gateway flag: litellm is on the same allowlist as langsmith', () => {
  const request = req({ 'x-ai-fleet-llm-gateway': ' LiteLLM ' });
  assert.equal(requestContext(request).llmGateway, '');
  assert.equal(requestContext(request, { llmGatewayEnabled: true }).llmGateway, 'litellm');
});

test('llm-gateway flag: unknown selector values are ignored even when enabled', () => {
  const request = req({ 'x-ai-fleet-llm-gateway': 'other-router' });
  assert.equal(requestContext(request, { llmGatewayEnabled: true }).llmGateway, '');
});

test('llm-gateway flag: survives the validated fleetContext branch and forwards', () => {
  const request = {
    ...req({ 'x-ai-fleet-llm-gateway': 'langsmith' }),
    fleetContext: { organizationId: 'org-1', projectId: 'p-1' },
  };
  const context = requestContext(request, { llmGatewayEnabled: true });
  assert.deepEqual(context, { organizationId: 'org-1', projectId: 'p-1', isDefaultProject: false, llmGateway: 'langsmith', traceparent: '' });
  assert.deepEqual(contextHeaders(context), {
    'x-ai-fleet-organization-id': 'org-1',
    'x-ai-fleet-project-id': 'p-1',
    'x-ai-fleet-llm-gateway': 'langsmith',
  });
});

test('default-project verdict: validated only, never a header and never forwarded', () => {
  const headers = {
    'x-ai-fleet-organization-id': 'org-1',
    'x-ai-fleet-project-id': 'p-1',
    'x-ai-fleet-default-project': 'true',
  };
  // Before context validation the raw branch cannot be told a project is default.
  const claimed = requestContext(req(headers));
  assert.equal(claimed.isDefaultProject, false);
  // Nor may the verdict leak onto a downstream hop, where a service would read
  // it as an authoritative tenant fact.
  assert.equal('x-ai-fleet-default-project' in contextHeaders(claimed), false);

  const validated = requestContext({
    ...req(headers),
    fleetContext: Object.freeze({ organizationId: 'org-1', projectId: 'p-1', isDefaultProject: true }),
  });
  assert.equal(validated.isDefaultProject, true);
  assert.deepEqual(contextHeaders(validated), {
    'x-ai-fleet-organization-id': 'org-1',
    'x-ai-fleet-project-id': 'p-1',
  });
  // Anything other than a boolean true is not the verdict.
  assert.equal(requestContext({
    ...req({}),
    fleetContext: { organizationId: 'org-1', projectId: 'p-1', isDefaultProject: 'true' },
  }).isDefaultProject, false);
});

test('traceparent: a valid W3C header is read, kept in context and forwarded downstream', () => {
  const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const request = req({
    'x-ai-fleet-organization-id': 'org-1',
    traceparent,
  });
  const context = requestContext(request);
  assert.equal(context.traceparent, traceparent);
  assert.deepEqual(contextHeaders(context), {
    'x-ai-fleet-organization-id': 'org-1',
    traceparent,
  });
  // A retried pipeline stage gets the same id from the durable message, not a header.
  assert.deepEqual(contextHeaders({ organizationId: 'org-1', traceparent }), {
    'x-ai-fleet-organization-id': 'org-1',
    traceparent,
  });
});

test('traceparent: malformed, all-zero or unknown-version values are dropped', () => {
  for (const value of [
    'not-a-traceparent',
    '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
    '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01',
    // A longer field means a version we cannot parse — only `00` may be carried.
    '01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    '4bf92f3577b34da6a3ce929d0e0e4736',
    // Header-injection material must never reach a downstream request.
    '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01\r\nx-injected: 1',
  ]) {
    assert.equal(requestContext(req({ traceparent: value })).traceparent, '', `must reject ${JSON.stringify(value)}`);
  }
});

test('notifications flag: off by default, on for any non-blank header value', () => {
  assert.equal(notificationsRequested(req()), false);
  assert.equal(notificationsRequested(req({ 'x-ai-fleet-notifications': '' })), false);
  assert.equal(notificationsRequested(req({ 'x-ai-fleet-notifications': '   ' })), false);
  assert.equal(notificationsRequested(req({ 'x-ai-fleet-notifications': 'enabled' })), true);
  assert.equal(notificationsRequested(req({ 'x-ai-fleet-notifications': '1' })), true);
});

test('deprecated-tabs flag: off unless the header is exactly true', () => {
  assert.equal(deprecatedUiRequested(req()), false);
  assert.equal(deprecatedUiRequested(req({ 'x-ai-fleet-deprecated': '' })), false);
  assert.equal(deprecatedUiRequested(req({ 'x-ai-fleet-deprecated': 'false' })), false);
  assert.equal(deprecatedUiRequested(req({ 'x-ai-fleet-deprecated': '1' })), false);
  assert.equal(deprecatedUiRequested(req({ 'x-ai-fleet-deprecated': 'true' })), true);
  assert.equal(deprecatedUiRequested(req({ 'x-ai-fleet-deprecated': ' TRUE ' })), true);
});

test('to-be-released flag: off unless the header is exactly true', () => {
  assert.equal(toBeReleasedUiRequested(req()), false);
  assert.equal(toBeReleasedUiRequested(req({ 'x-ai-fleet-to-bereleased': '' })), false);
  assert.equal(toBeReleasedUiRequested(req({ 'x-ai-fleet-to-bereleased': 'false' })), false);
  assert.equal(toBeReleasedUiRequested(req({ 'x-ai-fleet-to-bereleased': '1' })), false);
  assert.equal(toBeReleasedUiRequested(req({ 'x-ai-fleet-to-bereleased': 'true' })), true);
  assert.equal(toBeReleasedUiRequested(req({ 'x-ai-fleet-to-bereleased': ' TRUE ' })), true);
});

test('dedicated gateway rejects a different selected organization', () => {
  const middleware = enforcePinnedOrganization('org-1');
  let nexted = false;
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  middleware(req({ 'x-ai-fleet-organization-id': 'org-2' }), res, () => { nexted = true; });
  assert.equal(nexted, false);
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.code, 'context_not_found');

  middleware(req({ 'x-ai-fleet-organization-id': 'org-1' }), res, () => { nexted = true; });
  assert.equal(nexted, true);
});

test('operational routes require a selected org except in trusted local mode', () => {
  const middleware = requireOrganizationContext();
  const response = () => ({
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  });
  const missing = { ...req(), auth: { authenticated: true, mode: 'firebase' } };
  const denied = response();
  middleware(missing, denied, () => assert.fail('must not continue'));
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.body.code, 'organization_context_required');

  let selectedNext = false;
  middleware({
    ...req(),
    auth: { authenticated: true, mode: 'firebase' },
    fleetContext: { organizationId: 'org-1', projectId: '' },
  }, response(), () => { selectedNext = true; });
  assert.equal(selectedNext, true);

  let localNext = false;
  middleware({ ...req(), auth: { authenticated: true, mode: 'disabled' } }, response(), () => { localNext = true; });
  assert.equal(localNext, true);
});
