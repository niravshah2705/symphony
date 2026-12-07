export function Footer() {
  return (
    <footer className="border-t border-outline-variant px-gutter-lg py-gutter-sm flex flex-wrap items-center justify-between gap-gutter-sm bg-surface-container-lowest">
      <div className="flex flex-wrap items-center gap-gutter-md text-on-surface-variant">
        <span className="font-body text-body-sm">© 2026 Archagentix Private Limited.</span>
        {/* The only destination this build has: the design's Terms and Privacy
            links pointed at #anchors that scrolled the page and went nowhere. */}
        <a href="mailto:support@archagentix.com" className="font-body text-body-sm text-primary hover:underline">
          support@archagentix.com
        </a>
      </div>
      <div className="flex items-center gap-gutter-xs">
        <span className="font-body text-body-sm text-on-surface-variant">Ask about ADLC on</span>
        <span className="px-gutter-xs py-0.5 rounded bg-surface-container border border-outline-variant font-mono text-mono-sm">CLI</span>
        <span className="px-gutter-xs py-0.5 rounded bg-surface-container border border-outline-variant font-mono text-mono-sm">API</span>
      </div>
    </footer>
  );
}
