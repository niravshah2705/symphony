import type { WorkspaceCapabilities } from '../../types';

interface Props {
  open: boolean;
  onClose: () => void;
  capabilities: WorkspaceCapabilities;
}

// The design's mcp-popover: the MCP servers bound to this tenant's agent, as
// the capabilities route read them off the AgentTemplate CR. The design shows a
// per-server tool count; the A2A card and CR expose names only, so the row ends
// with the server's own description when it carries one.
export function McpPopover({ open, onClose, capabilities }: Props) {
  if (!open) return null;
  const servers = capabilities.mcpServers;
  return (
    <div
      role="dialog"
      aria-label="Connected MCP servers"
      className="absolute bottom-full left-0 mb-gutter-sm w-80 rounded-md bg-surface-container-high border border-outline-variant p-gutter-md z-40"
    >
      <div className="flex items-center justify-between mb-gutter-sm">
        <span className="font-title text-title-md text-on-surface">Connected MCP Servers ({servers.length})</span>
        <button type="button" onClick={onClose} aria-label="Close MCP servers list" className="text-on-surface-variant hover:text-on-surface cursor-pointer">
          <span className="material-symbols-outlined text-body-md" aria-hidden="true">close</span>
        </button>
      </div>
      {servers.length === 0 ? (
        <p className="font-body text-body-sm text-on-surface-variant">No MCP servers are bound to this agent yet.</p>
      ) : (
        <ul className="flex flex-col gap-gutter-xs">
          {servers.map((server) => (
            <li key={server.name} className="flex items-center justify-between gap-gutter-sm px-gutter-sm py-gutter-xs rounded bg-surface-container">
              <div className="flex items-center gap-gutter-xs min-w-0">
                <span className="w-2 h-2 rounded-full bg-success shrink-0" aria-hidden="true" />
                <span className="font-mono text-mono-sm text-on-surface truncate">{server.name}</span>
              </div>
              {server.description ? (
                <span className="font-mono text-mono-sm text-on-surface-variant truncate max-w-40">{server.description}</span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
