// src/payouts/register.ts
//
// Called once at startup, from src/index.ts, BEFORE the first request.
//
// ── Why registration is here and not inside each adapter ────────────
//
// Because an adapter that registers itself on import makes the registry
// depend on import order, and import order is an accident. The card module
// is the cautionary tale: registerCardProviders() existed, nobody called it,
// and the failure arrived as "No card provider registered for kora" at the
// first user request rather than at boot.
//
// So: one call, one place, and an audit immediately after that turns a
// routing mistake into a boot-time log line instead of a failed payout for
// one person at two in the morning.

import clog from './core/log';
import { auditRoutes, listCorridors, liveCurrencies, registerProvider, registeredProviders } from './core/routing';
import { describeKoraPayouts, koraPayoutProvider } from './providers/kora/adapter';
import { yellowcardProvider } from './providers/yellowcard/adapter';

let done = false;

/**
 * Register every payout adapter, then check the routes against them.
 *
 * Idempotent, so it is safe to call from a worker entrypoint as well as the
 * API's — both need a registry and neither should have to know whether the
 * other ran.
 *
 * ── Adding Yellow Card ───────────────────────────────────────────────
 *
 *   1. providers/yellowcard/{client,mapper,adapter}.ts
 *   2. `registerProvider(yellowcardPayoutProvider)` below
 *   3. move the currencies across in PAYOUT_ROUTES
 *
 * Nothing in the service layer, no controller, and no migration. Step 3 is
 * a config change, which means a corridor can also be moved BACK in a
 * restart if the new provider misbehaves — which, given why Nuvion is
 * being removed, is the part that matters.
 */
export function registerPayoutProviders(): void {
    if (done) return;
    done = true;

    registerProvider(koraPayoutProvider);

    /**
     * Registered, but it carries no corridor yet: every Yellow Card entry
     * in payouts.config.ts is `enabled: false`. Registering an adapter
     * makes it AVAILABLE to route to; the config decides whether anything
     * routes there. Step 3 above is still outstanding and deliberately so
     * — nothing has sent money through this provider.
     */
    registerProvider(yellowcardProvider);
    clog.info('Payout provider registered: kora', describeKoraPayouts());

    const live = listCorridors({ scope: 'live' });

    if (!live.length) {
        /**
         * Not an exception, because the rest of the API should still boot —
         * but loud, because every payout will be refused and the refusal
         * ("Nigerian Naira payouts are not available yet") does not look
         * like a configuration problem from the outside.
         */
        clog.error(
            'No live payout corridor — every payout will be refused. ' +
                'Check enabled flags in payouts/config/payouts.config.ts and PAYOUT_DISABLED.',
            { registered: registeredProviders().join(',') },
        );
    } else {
        clog.info('Live payout corridors', {
            count: live.length,
            currencies: liveCurrencies().join(','),
            corridors: live
                .map((c) => `${c.currency}:${c.kind}->${c.provider}${c.proven ? '' : '(unproven)'}`)
                .join(' '),
        });
    }

    /**
     * Everything NOT live, so the gap between what the catalogue holds and
     * what actually works is visible at boot rather than inferred from a
     * customer complaint. Mostly "coming soon" entries, which is the honest
     * state of most of this catalogue.
     */
    const pending = listCorridors({ scope: 'configured' }).filter((c) => c.state !== 'LIVE');
    if (pending.length) {
        clog.info('Payout corridors not live', {
            count: pending.length,
            detail: pending.map((c) => `${c.currency}:${c.kind}=${c.state}`).join(' '),
        });
    }

    // Logs each problem itself; the return value is here for a health check.
    const problems = auditRoutes();
    if (!problems.length) clog.info('Payout config audited, no problems', { live: live.length });
}

/** For a health or ops endpoint: what is live right now. */
export function payoutRegistrySnapshot(): {
    providers: string[];
    live: string[];
    pending: string[];
    problems: string[];
} {
    const all = listCorridors({ scope: 'configured' });
    return {
        providers: registeredProviders(),
        live: all.filter((c) => c.state === 'LIVE').map((c) => `${c.currency}:${c.kind}->${c.provider}`),
        pending: all.filter((c) => c.state !== 'LIVE').map((c) => `${c.currency}:${c.kind}=${c.state}`),
        problems: auditRoutes(),
    };
}
