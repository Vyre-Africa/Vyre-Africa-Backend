// src/cards/index.ts
//
// Boot wiring. Called once from the app entrypoint, before any route that
// touches cards is mounted — a request arriving before this runs resolves
// no provider and throws from the registry.
import { registerProvider } from './core/registry';
import { koraAdapter } from './providers/kora';

// ── Payshiga: built, probed, and not registered ───────────────────────
//
// Dropped after live testing, not after reading. What it actually did:
//
//   a generated card stayed PENDING with a null number and a zero balance,
//   and answered 404 to lock, unlock and label — so it could neither be
//   used nor managed
//   `decrypt=true` returned a body identical to `decrypt=false`, so there
//   was no way to reveal a PAN
//   NGN cards would not issue at any amount despite NGN being in their own
//   currency enum
//   webhooks carry no signature of any kind, on endpoints that credit and
//   debit money
//   and the documentation was wrong about the auth header, the minimum
//   amount, a required `label` field, and physical cards
//
// The adapter is left in place under providers/payshiga. It is a complete
// worked example of this port, it cost real money to learn, and nothing it
// contains runs while it is not registered here. One uncommented line
// brings it back if they fix their platform.
//
// import { payshigaAdapter } from './providers/payshiga';

/**
 * Idempotent, so it is safe to call from more than one entry point.
 *
 * ── Why that changed ─────────────────────────────────────────────────
 *
 * This was a single call expected at the app entrypoint, and nothing called
 * it. The first card operation threw `No card provider registered for
 * "kora". Registered: [none]` — an excellent message for a failure that
 * should not have been reachable at all.
 *
 * A boot step that must be remembered, is not enforced anywhere, and breaks
 * every card operation when forgotten is a bad boot step. So it is now called
 * from `card.service.ts` at module load, which both the controller and the
 * webhook handler reach: registration becomes a consequence of using cards
 * rather than of remembering to switch them on.
 *
 * The flag rather than leaning on registerProvider's own duplicate check,
 * because that one logs a warning each time and this would then warn on every
 * path that touches a card.
 */
let registered = false;

export function registerCardProviders(): void {
    if (registered) return;
    registered = true;

    registerProvider(koraAdapter);
    // registerProvider(payshigaAdapter);

    // Adapters register here. Order does not matter: which provider issues
    // NEW cards is CARD_PROVIDER in config, and which one handles an
    // EXISTING card is the provider column on its own row.
}

export { activeProvider, getProvider, registeredProviders } from './core/registry';
export type { CardProvider } from './core/provider';
export * from './core/types';
export * from './core/events';
export * from './core/errors';
export type { ProviderCapabilities } from './core/capabilities';