// src/payouts/core/log.ts
//
// ── Re-exported, not copied ─────────────────────────────────────────
//
// This is the card module's logger: a wrapper over the app's winston
// instance that flattens metadata into the message, because
// `logger.error('x', { meta })` loses the object entirely here — and that
// silently blinded 76 diagnostics across the card module.
//
// It also redacts dangerous keys. That is the reason this re-exports rather
// than duplicating: two copies of a redaction list drift, and the copy that
// drifts is the one nobody is reading when a payout logs an account number.
//
// ⚠ The right home is src/common/log.ts, imported by both modules. Moving
// it is a two-line change and worth doing before a third module needs it;
// a payouts module reaching into cards/ is a smell that only gets worse.
export { clog, flatten } from '../../cards/core/log';
export { default } from '../../cards/core/log';
