// On-chain symbol() and name() are chosen by whoever deploys the contract. Onboarding checks them
// here, at the source, so a symbol carrying a newline, `../`, a quote or a formula prefix never
// reaches the generated SQL, file names, pages or CSVs downstream.

/**
 * Upper-case letters and digits, with `.` or `-` allowed after the first character for share
 * classes (BRK.B, BF-B); 1–16 characters. Every ticker in the registry today is [A-Z0-9]{1,5}.
 * registry/schema/registry.schema.json carries the same pattern (a test keeps them equal).
 */
export const TICKER_PATTERN = /^[A-Z0-9][A-Z0-9.-]{0,15}$/;

/** null when `ticker` fits TICKER_PATTERN, else a reason. */
export function tickerProblem(ticker: string): string | null {
  return TICKER_PATTERN.test(ticker)
    ? null
    : `ticker ${JSON.stringify(ticker)} does not match ${TICKER_PATTERN.source}`;
}

// C0 and C1 controls, DEL, and the Unicode bidi embedding/override/isolate characters, which can
// reorder or hide text in a terminal or page.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/;
// A spreadsheet reads a cell starting with one of these as a formula.
const FORMULA_LEAD = /^[=+\-@]/;

/** null for an acceptable token name, else a reason. Real names ("NVIDIA • Robinhood Token") pass. */
export function nameProblem(name: string): string | null {
  if (name.length === 0) return 'name is empty';
  if (CONTROL_CHARS.test(name)) return `name ${JSON.stringify(name)} contains a control or bidi character`;
  if (FORMULA_LEAD.test(name)) return `name ${JSON.stringify(name)} starts with a spreadsheet formula character (= + - @)`;
  return null;
}
