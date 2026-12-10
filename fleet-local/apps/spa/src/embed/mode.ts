// How the app knows it is running INSIDE the platform shell rather than as the
// standalone SPA. The embed entry (src/embed.tsx) turns it on before React renders;
// the standalone entry never does.
//
// Deliberately NOT folded into isHosted(): the hosted transport (Bearer,
// credentials:'omit', one force-refresh retry on 401) is exactly what the embedded
// app needs too. What embedded changes is only the CHROME and the AUTH SOURCE —
// the platform owns sign-in, so the app must not initialise Firebase a second time.

let embedded = false;

export function setEmbedded(value: boolean): void {
  embedded = value;
}

export function isEmbedded(): boolean {
  return embedded;
}
