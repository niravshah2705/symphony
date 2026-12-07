import type { WorkspaceCapabilities } from '../../types';
import { num, panel, th } from '../ui/controls';

interface Props {
  open: boolean;
  onClose: () => void;
  capabilities: WorkspaceCapabilities;
}

// The MCP servers bound to this tenant's agent, as the capabilities route read
// them off the AgentTemplate CR. The design showed a per-server tool count; the
// A2A card and CR expose names only, so the row ends with the server's own
// description when it carries one.
export function McpPopover({ open, onClose, capabilities }: Props) {
  if (!open) return null;
  const servers = capabilities.mcpServers;
  return (
    <div
      role="dialog"
      aria-label="Connected MCP servers"
      className={`absolute bottom-full left-0 mb-gutter-sm z-40 w-[26rem] max-w-[88vw] ${panel}`}
    >
      <div className="flex items-center justify-between gap-gutter-sm pb-gutter-xs mb-gutter-xs border-b border-outline-variant">
        <span className="font-title text-title-md text-on-surface">MCP servers ({servers.length})</span>
        <button type="button" onClick={onClose} aria-label="Close MCP servers list" className="hit inline-flex items-center justify-center w-8 h-8 rounded-sm text-on-surface-variant hover:text-on-surface hover:bg-surface-container active:bg-surface-container-high transition-colors duration-micro cursor-pointer">
          <span className="material-symbols-outlined text-body-md" aria-hidden="true">close</span>
        </button>
      </div>
      {servers.length === 0 ? (
        <p className="font-body text-body-sm text-on-surface-variant py-gutter-xs">
          No MCP server is bound to this agent yet.
        </p>
      ) : (
        <table className="w-full border-collapse">
          <caption className="sr-only">MCP servers this agent can call.</caption>
          <thead>
            <tr className="border-b border-outline-variant">
              <th scope="col" className={`${th} py-gutter-xs pr-gutter-sm`}>Server</th>
              <th scope="col" className={`${th} py-gutter-xs`}>Gives</th>
            </tr>
          </thead>
          <tbody>
            {servers.map((server) => (
              <tr key={server.name} className="border-b border-outline-variant last:border-b-0 align-top">
                <th scope="row" className={`py-gutter-xs pr-gutter-sm font-normal text-left ${num} text-on-surface whitespace-nowrap`}>
                  {server.name}
                </th>
                <td className="py-gutter-xs font-body text-body-sm text-on-surface-variant">{server.description ?? 'no description'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
