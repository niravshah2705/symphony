// The mast line: who made this and where to ask. The design's "Ask about ADLC
// on CLI / API" chips were bordered boxes with no destination behind them, so
// they are gone rather than parked as decoration.
export function Footer() {
  return (
    <footer className="sticky bottom-0 z-10 shrink-0 border-t border-outline-variant bg-surface-container-low px-gutter-md lg:px-gutter-lg py-gutter-sm flex flex-wrap items-center gap-gutter-md">
      <span className="font-body text-body-sm text-on-surface-variant">© 2026 Archagentix Private Limited.</span>
      <a
        href="mailto:support@archagentix.com"
        className="font-body text-body-sm text-primary whitespace-nowrap underline-offset-2 hover:underline active:opacity-70 transition-opacity duration-micro"
      >
        support@archagentix.com
      </a>
    </footer>
  );
}
