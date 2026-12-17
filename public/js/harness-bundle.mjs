// The YAML bundle behind the Harness page's "Download harnesses" button.
//
// Deliberately a data-in / text-out module rather than a step inside the view: the one promise this
// file makes is that the downloaded text is *the same YAML the page shows*, and that promise is only
// testable if nothing here reaches for the DOM, the network, or the clock.
//
// So it never serializes a CR. `crPreview` (packages/shared-core/src/workflow/materialize.js) hands
// every document as an already-rendered `yaml` string, the inspector prints that string verbatim
// into a <pre>, and this module concatenates the very same strings — a second serializer here would
// be a second source of truth that could drift from the preview.

/** The multi-document separator, matching renderCrSet's idiom (`chunks.join('\n---\n')`). */
export const SEPARATOR = '---\n';

/**
 * The documents of one preview report, in the order the aside renders them: the runtime half
 * (Harness, ModelConfig) first, then each agent's own documents.
 */
export function bundleDocuments(report) {
  if (!report || !Array.isArray(report.issues)) return [];
  return [
    ...(report.runtime || []),
    ...(report.agents || []).flatMap((agent) => (agent.documents || [])),
  ];
}

function comment(text, prefix = '# ') {
  return String(text).split('\n').map((line) => `${prefix}${line}`.trimEnd()).join('\n');
}

/** One `# key value` line with the key padded, so the header block reads as a table. */
function field(key, value) {
  return `# ${String(key).padEnd(14)}${value === undefined || value === null || value === '' ? '—' : value}`;
}

function gapCount(reports, predicate) {
  return reports.reduce((total, report) => total
    + ((report && report.issues) || []).filter(predicate).length, 0);
}

function header({ organization, namespace, workerPool, snapshotLocation, apiVersion, reports, templateCount }) {
  const egress = gapCount(reports, (issue) => issue.code === 'egressPolicyNotRendered');
  const apiFormat = gapCount(reports, (issue) => issue.code === 'apiFormatNotRendered');
  const lines = [
    '# Software Factory harness manifests — #/harness · Download harnesses',
    '# Source: GET /api/workflows/harness-templates/<id>/cr-preview, rendered by the platform\'s',
    '# materialize path. Nothing in this file has been applied to a cluster.',
    '#',
    field('organization', organization),
    field('namespace', namespace),
    field('workerPool', workerPool),
    field('snapshot', snapshotLocation),
    field('apiVersion', apiVersion),
    field('templates', `${templateCount} harness${templateCount === 1 ? '' : 'es'} in this bundle`),
    '',
    '# This file is document-for-document what the page displayed. Two things a template declares are',
    '# absent from it, because the renderer emits neither — they are the platform\'s materialize gap',
    '# (docs/HARNESS_CAPABILITY_MATRIX.md), not a value anyone set on this page:',
  ];
  lines.push(egress
    ? `#   - EgressPolicy: ${egress} Agent reference${egress === 1 ? '' : 's'} to an EgressPolicy ${egress === 1 ? 'appears' : 'appear'} below,`
      + `\n#     and nothing in this file creates ${egress === 1 ? 'it' : 'them'}. Add ${egress === 1 ? 'it from' : 'them from'} the tenant chart before applying.`
    : '#   - no template in this bundle declares an EgressPolicy.');
  lines.push(apiFormat
    ? `#   - modelConfig.apiFormat: ${apiFormat} template${apiFormat === 1 ? '' : 's'} declare one; the rendered`
      + '\n#     ModelConfig carries none, so the CRD default "chatCompletions" applies — which the codex'
      + '\n#     harness rejects in favour of "responses".'
    : '#   - no declared apiFormat is unrendered in this bundle.');
  return lines.join('\n');
}

function templateBanner(template, report) {
  const engine = ((report && report.harnessEngines) || [])[0] || {};
  const lines = [
    '',
    '# ────────────────────────────────────────────────────────────────────────────────────',
    `# ${template.id} · ${template.label || template.harness}`,
    `#   stage ${template.stage || '—'} · lane ${template.lane || '—'}`,
    `#   harness ${template.harness} → engine ${engine.engine || 'kagent'}`
      + `${engine.mapped === false ? ' (unmapped: the generic kagent engine runs it)' : ''}`,
    `#   model family ${template.modelFamily || '—'} · model ${template.model || '—'} · sovereign ${template.sovereign || 'none'}`,
  ];
  if (report) {
    lines.push(`#   namespace ${report.namespace} · prefix ${report.prefix} · rendered ${report.generatedAt}`);
  }
  lines.push(`# ${'-'.repeat(82)}`);
  return lines.join('\n');
}

function documentBlock(report) {
  const documents = bundleDocuments(report);
  if (!documents.length) return '';
  return documents.map((doc) => doc.yaml).join(SEPARATOR);
}

/**
 * The bundle: one header, then one section per template in the order the caller supplies.
 *
 * A template that renders nothing (openspec, github-actions, otel) contributes comments quoting the
 * report's own reason, and a template whose preview failed contributes one saying it failed. Both
 * cases stay visible in the file on purpose: a bundle that quietly omits a harness reads as a
 * complete one, and the operator has no way to notice.
 *
 * @param {Array<{id: string}>} templates the visible templates, in card order
 * @param {Map<string, {status: string, payload?: object, message?: string}>} previews
 * @param {{ id?: string }} [organization]
 * @param {{ namespace?: string, workerPool?: string }} [fallback] shown in the header when no
 *   report resolved yet — the page has these before its first preview only as placeholders.
 */
export function buildHarnessBundle({ templates = [], previews, organization = null, fallback = {} } = {}) {
  const reports = templates.map((template) => {
    const entry = previews && previews.get ? previews.get(template.id) : null;
    return entry && entry.status === 'ready' ? entry.payload : null;
  });
  const resolved = reports.filter(Boolean);
  const first = resolved[0] || null;

  const sections = [];
  let included = 0;
  let objects = 0;
  let commented = 0;
  let missing = 0;

  for (const [index, template] of templates.entries()) {
    const report = reports[index];
    if (!report) {
      const entry = previews && previews.get ? previews.get(template.id) : null;
      const reason = entry && entry.status === 'error'
        ? `preview failed: ${entry.message || 'the platform returned no report'}`
        : 'preview did not resolve, so nothing was rendered for it';
      sections.push(`# ${template.id} · ${template.label || template.harness}\n#   ${reason}\n`);
      missing += 1;
      continue;
    }
    const body = documentBlock(report);
    if (body) {
      sections.push(`${templateBanner(template, report)}\n${body}`);
      included += 1;
      objects += bundleDocuments(report).length;
      continue;
    }
    const reasons = (report.issues || [])
      .filter((issue) => issue.code === 'noKagentCr' || issue.code === 'renderFailed')
      .map((issue) => issue.message);
    sections.push([
      templateBanner(template, report),
      comment(reasons.length
        ? reasons.join('\n')
        : 'this template renders no kagent objects at all.',
        '#   '),
      '',
    ].join('\n'));
    commented += 1;
  }

  // No cleanup pass over the joined text: the document bodies are served strings, and anything that
  // re-writes whitespace across the whole file could touch a body and quietly break the parity that
  // is this module's reason for existing.
  const text = [
    header({
      organization: organization && organization.id,
      namespace: (first && first.namespace) || fallback.namespace || '',
      workerPool: (first && first.workerPool) || fallback.workerPool || '',
      snapshotLocation: first && first.snapshotLocation,
      apiVersion: (first && first.apiVersion) || '',
      reports: resolved,
      templateCount: included,
    }),
    ...sections,
  ].join('\n');

  // Appended rather than trimmed-and-re-added: the last document's own trailing newline is part of
  // the served string, and stripping it would break the byte-identity the file promises.
  return {
    text: text.endsWith('\n') ? text : `${text}\n`,
    included,
    objects,
    commented,
    missing,
  };
}
