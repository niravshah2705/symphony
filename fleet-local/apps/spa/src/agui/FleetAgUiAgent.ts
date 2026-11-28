import { HttpAgent, type RunAgentInput, type RunAgentParameters } from '@ag-ui/client';

// Mirrors AGUI_MODEL_PROP in packages/shared/src/agui.ts. RunAgentInput has no
// per-message metadata field, so the model choice rides on forwardedProps and the
// facade reads it from there. If the two spellings drift, the facade silently
// uses the catalog default instead of failing loudly.
const MODEL_PROP = 'fleet.dev/model';

// Mirrors AGUI_PERMISSIONS_PROP, which is the A2A permissions extension URI
// itself: one choice, one key, so the run endpoint needs no translation table.
const PERMISSIONS_PROP = 'https://fleet.dev/extensions/permissions/v1';
const PERMISSIONS_BYPASS = { permission_mode: 'bypass_permissions' };

// Mirrors aguiRunPath() in packages/shared/src/agui.ts. The project scope lives
// inside the URL so that identity never comes from a handle the client chose.
export function aguiRunUrl(orgId: string, projectId: string): string {
  return `${window.location.origin.replace(/\/+$/, '')}/api/agui/orgs/${orgId}/projects/${projectId}/agent`;
}

export interface FleetAgentOptions {
  orgId: string;
  projectId: string;
  /** THIS conversation's AG-UI thread handle, minted by the app and never reused. */
  threadId: string;
  /** Read at run time, so changing the model selector never rebuilds the agent. */
  model: () => string | undefined;
  /** Read at run time, for the same reason: a toggle must not rebuild a live run. */
  permissions: () => boolean;
}

// The adapter assembles `forwardedProps` from the model context alone
// (`AgUiThreadController.buildRunInput`: callSettings, config, runConfig.custom),
// and `@assistant-ui/react` 0.15 exposes no model-context registration path to an
// app that does not run its own model adapter. It does, however, run the input
// through this very agent instance — `runAgentInstance = this.agent`, no clone —
// so `prepareRunAgentInput` is the one seam where the app can add its own prop
// without touching the library.
export class FleetAgUiAgent extends HttpAgent {
  private readonly readModel: () => string | undefined;
  private readonly readPermissions: () => boolean;

  constructor(options: FleetAgentOptions) {
    super({
      // HttpAgent sends Accept: text/event-stream and cookies by default, which is
      // what the BFF run endpoint needs; nothing here has to be configured.
      url: aguiRunUrl(options.orgId, options.projectId),
      threadId: options.threadId,
    });
    this.readModel = options.model;
    this.readPermissions = options.permissions;
  }

  override prepareRunAgentInput(parameters?: RunAgentParameters): RunAgentInput {
    const input = super.prepareRunAgentInput(parameters);
    const model = this.readModel();
    // The off state sends no key at all, which is the wire shape from before this
    // extension existed; an explicit "default" would be a second meaning to parse.
    const permissions = this.readPermissions() ? PERMISSIONS_BYPASS : undefined;
    if (!model && !permissions) return input;
    return {
      ...input,
      forwardedProps: {
        ...input.forwardedProps,
        ...(model ? { [MODEL_PROP]: model } : {}),
        ...(permissions ? { [PERMISSIONS_PROP]: permissions } : {}),
      },
    };
  }
}
