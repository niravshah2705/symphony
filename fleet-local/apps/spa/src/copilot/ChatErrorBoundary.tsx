import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

// The chat subtree remounts on every thread switch (FleetChat keys ChatSurface by it), so a
// throw during that mount — a CopilotKit binding that dislikes the new thread, a browser
// without crypto.randomUUID — used to take the whole page to a blank screen. Catch it, name
// it, and offer the one recovery that always works from outside a broken render tree.
export class ChatErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('chat workspace render failed', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="h-full flex items-center justify-center px-gutter-lg py-section">
        <div className="max-w-reading flex flex-col gap-gutter-md border-l-2 border-error pl-gutter-md">
          <h2 className="font-headline text-headline-md text-on-surface">The chat failed to render</h2>
          <p className="font-body text-body-md text-on-surface-variant break-words">
            {this.state.error.message || String(this.state.error)}
          </p>
          <p className="font-body text-body-sm text-on-surface-variant">
            Reloading returns you to this conversation — the transcript is kept by the server, not this page.
          </p>
          <button
            type="button"
            className="self-start rounded-sm bg-cobalt-accent px-gutter-md py-gutter-sm font-label text-label-md text-white"
            onClick={() => window.location.reload()}
          >
            Reload the page
          </button>
        </div>
      </div>
    );
  }
}
