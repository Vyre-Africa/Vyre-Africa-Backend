// src/cards/core/registry.ts
//
// Name to adapter. The only file that knows which providers exist.
//
// Two different questions, deliberately kept apart:
//
//   getProvider(name)  which adapter handles THIS card? — read from the
//                      card row, so a card issued by a retired provider is
//                      still viewable and freezable after the default moves
//
//   activeProvider()   who issues the NEXT card? — read from config
//
// Collapsing them into one is the mistake that makes a provider switch a
// migration: every existing card would route to the new adapter and fail,
// because the new provider has never heard of those card ids.

import config from '../../config/env.config';
import clog from './log';
import type { CardProvider } from './provider';
import type { ProviderName } from './types';

const registry = new Map<ProviderName, CardProvider>();

/** Called once per adapter at boot, from cards/index.ts. */
export function registerProvider(provider: CardProvider): void {
    if (registry.has(provider.name)) {
        clog.warn('Card provider registered twice — ignoring the second', {
            provider: provider.name,
        });
        return;
    }
    registry.set(provider.name, provider);
    clog.info('Card provider registered', {
        provider: provider.name,
        capabilities: provider.capabilities,
    });
}

/**
 * The adapter for a card that already exists.
 *
 * Throws, and does so on purpose — the only way here is a card row naming a
 * provider nobody registered, which means a deploy dropped an adapter that
 * live cards still point at. There is no sensible fallback: routing those
 * cards to a different provider would ask it about ids it has never issued.
 * Fail loudly at the call site rather than quietly against the wrong API.
 */
export function getProvider(name: ProviderName): CardProvider {
    const provider = registry.get(name);
    if (!provider) {
        throw new Error(
            `No card provider registered for "${name}". ` +
            `Registered: [${[...registry.keys()].join(', ') || 'none'}]. ` +
            `Cards issued by "${name}" cannot be read or managed until its adapter is registered.`,
        );
    }
    return provider;
}

/**
 * The adapter that issues new cards, from CARD_PROVIDER in config.
 *
 * Switching providers is this one variable plus a deploy. Existing cards keep
 * working because they carry their own provider name — which is why that
 * column goes on the row from the very first migration, even while there is
 * only one provider and it looks like dead weight.
 */
export function activeProvider(): CardProvider {
    // The fallback follows whoever is actually registered in cards/index.ts.
    // It said `payshiga` while that adapter was the only one wired up; left
    // there after Payshiga was dropped, an unset CARD_PROVIDER would resolve
    // to an unregistered adapter and throw on the first issuance — a boot
    // that looks fine and a card screen that 500s.
    const name = (config.providers.CARD_PROVIDER ?? 'kora') as ProviderName;
    return getProvider(name);
}

/** For the health endpoint and for tests asserting boot wiring. */
export function registeredProviders(): ProviderName[] {
    return [...registry.keys()];
}