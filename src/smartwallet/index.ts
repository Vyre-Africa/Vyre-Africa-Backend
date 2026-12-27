/**
 * The one place the Smart Wallet stack is assembled.
 *
 * provision-probe, health-probe and send-probe each wire this themselves —
 * three copies of the same five lines, and the service layer was about to
 * become a fourth. Four is where a key provider gets constructed slightly
 * differently in one of them and nobody notices until a share will not
 * decrypt on one host.
 *
 * ── lazy, cached, and never at import time ───────────────────────────
 *
 * Nothing here runs when the module is imported. The key provider reaches
 * Cloud KMS, the SDK loader reaches the filesystem, and both would run on
 * every `npm run` of anything that transitively imports a service. They run
 * on first use and the result is cached.
 *
 * A FAILED build is deliberately not cached. A KMS permission that was
 * missing at boot and granted a minute later should start working without a
 * restart; caching the rejection would mean a deploy that looked broken
 * forever for a reason already fixed.
 */

import { keyProviderFromEnv } from './store/kms';
import { envKeyProvider, shareStore, type KeyProvider } from './store/shares';
import { clientStore } from './store/clients';
import { lockStore } from './store/locks';
import { prismaPorts } from './store/prisma';
import { provisioner, tatumWalletApi } from './wallet/provision';
import { smartWalletAddresses, type SmartWalletAddresses } from './compat/address';
import { sender, tatumSendApi } from './tx/send';
import { idempotency } from './tx/idempotency';
import { custodian, forClient, tatumApiKey } from './core/sdk';
import { env, nodeProcess } from './core/env';
import { SmartWalletError } from './core/errors';

export interface SmartWalletStack {
    keys: KeyProvider;
    addresses: SmartWalletAddresses;
    provisioner: ReturnType<typeof provisioner>;
    /**
     * Signs transfers OUT of a user's Smart Wallet. The sweep needs it, and
     * so will every withdrawal once those move over.
     */
    sender: ReturnType<typeof sender>;
    clients: ReturnType<typeof clientStore>;
    shares: ReturnType<typeof shareStore>;
}

let cached: Promise<SmartWalletStack> | null = null;

/**
 * Whether the Smart Wallet path is on. ON BY DEFAULT.
 *
 * This started as an opt-in, which was right while both addressing schemes
 * were live and the switch was still ahead: turning it on replaced where
 * every new deposit address came from, and that should not arrive with a
 * deploy.
 *
 * The switch has happened. The HD and gas-pump wallets are deleted. So an
 * opt-in default now means a deploy that forgets the variable silently
 * RECREATES the addresses that were just purged — wrong data, written
 * quietly, discovered later. Defaulting on turns that into a loud failure
 * instead: if KMS is not reachable on a host, provisioning throws where
 * someone can see it, rather than handing out an HD address nothing else in
 * the system expects.
 *
 * It is now an escape hatch. SMARTWALLET_ENABLED=false falls back to the
 * legacy path, and should only be set by someone who means it.
 *
 * Read per call, not once at import: a flag frozen at module load cannot be
 * turned off without a restart, and the point of an escape hatch is that it
 * works when you are in a hurry.
 */
export function smartWalletsEnabled(): boolean {
    const raw = (env('SMARTWALLET_ENABLED') ?? '').trim().toLowerCase();
    /**
     * An explicit DENY list, and not Boolean(raw) inverted: Boolean('0') and
     * Boolean('false') are both true, which is the exact bug that once
     * marked forty unfunded gas allowances as configured. Anything else —
     * unset, empty, 'true', a typo — leaves it on.
     */
    return !(raw === 'false' || raw === '0' || raw === 'no' || raw === 'off');
}

export async function smartWalletStack(): Promise<SmartWalletStack> {
    if (cached) return cached;

    cached = (async (): Promise<SmartWalletStack> => {
        if (!env('DATABASE_URL')) {
            throw new SmartWalletError('INVALID_REQUEST',
                'DATABASE_URL is not set, so the share and client stores cannot be reached.',
                { step: 'bootstrap' });
        }

        /**
         * The app's own Prisma client, imported dynamically.
         *
         * Not `new PrismaClient()`: Prisma 7 refuses one without a driver
         * adapter, and a second client would open a second pool and bypass
         * the configured one. Dynamic so importing this module does not drag
         * a database connection into every script that touches it.
         */
        const prismaMod = (await import('../config/prisma.client')) as unknown as { default: unknown };
        const ports = prismaPorts(prismaMod.default as never);

        /**
         * KMS first, falling back to SMARTWALLET_KEYS only if it is set.
         *
         * keyProviderFromEnv does the choosing; it is given envKeyProvider as
         * the fallback. On the live account SMARTWALLET_KEYS is deliberately
         * UNSET, so this is KMS-only and a missing KMS grant is a hard
         * failure rather than a silent downgrade to a weaker key source.
         */
        const keys = await keyProviderFromEnv({ envProvider: () => envKeyProvider() });

        const clients = clientStore(ports.clients, keys);
        const shares = shareStore(ports.shares, keys);
        const locks = lockStore({
            port: ports.locks,
            // Names the holder in a contention error, so a stuck lock can be
            // traced to a host rather than guessed at.
            holder: `${env('HOSTNAME') ?? 'host'}:${nodeProcess.pid ?? 0}`,
        });

        const prov = provisioner({
            // tatumWalletApi needs BOTH: createClient is a custodian call,
            // everything after it is authenticated as the client itself.
            api: tatumWalletApi({ custodian, forClient } as never),
            clients,
            shares,
            locks,
        });

        const send = sender({
            api: tatumSendApi(forClient as never),
            clients,
            shares,
            ids: idempotency(ports.idempotency),
            apiKey: tatumApiKey,
            /**
             * Left at its default of true: refuse to sign for a wallet with
             * no recorded backup. A sweep moving funds out of a wallet whose
             * shares cannot be rebuilt would be moving them out of something
             * already unrecoverable, which is the moment to stop rather than
             * to carry on.
             */
        });

        return {
            keys,
            clients,
            shares,
            sender: send,
            provisioner: prov,
            addresses: smartWalletAddresses({ provisioner: prov, clients }),
        };
    })().catch((err) => {
        // Do not cache a failure: see the header.
        cached = null;
        throw err;
    });

    return cached;
}

/** For tests and probes that need a clean slate. */
export function resetSmartWalletStack(): void {
    cached = null;
}
