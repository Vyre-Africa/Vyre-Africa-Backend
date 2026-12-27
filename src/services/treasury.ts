/**
 * Resolving the treasury wallet for a currency.
 *
 * ── why this exists ──────────────────────────────────────────────────
 *
 * Four places looked the admin wallet up by hand and threw four different
 * errors when it was missing — one of them the bare string "Admin wallet not
 * found", with no currency, no chain, and nothing to act on.
 *
 * That was tolerable while the admin wallets had existed since before anyone
 * remembered. It is not now: every one of them was deleted in the legacy
 * purge and they are recreated by hand, so a missing treasury wallet is the
 * EXPECTED state of a freshly deployed environment and the first thing a
 * person will hit. It should say which wallet, for which currency, and what
 * to do about it.
 *
 * ── the shape of the pooled model ───────────────────────────────────
 *
 * Nothing sends from a user's address. A withdrawal moves the balance to the
 * admin off-chain and then sends on-chain from the TREASURY's virtual
 * account, and funding arrives at the treasury too. A user's Smart Wallet
 * address exists to receive and be swept, which is why its absence stops
 * deposits, withdrawals and sweeps alike.
 */

import prisma from '../config/prisma.client';
import config from '../config/env.config';

export class TreasuryWalletMissing extends Error {
    readonly code = 'TREASURY_WALLET_MISSING';
    constructor(
        readonly currencyId: string,
        readonly iso: string | null,
        readonly chain: string | null,
        readonly needsAddress: boolean,
    ) {
        super(
            `The treasury has no ${iso ?? 'wallet'}${chain ? ` wallet on ${chain}` : ' wallet'}` +
            (needsAddress ? ' with a deposit address' : '') +
            '. Every admin wallet was deleted in the legacy purge and they are recreated ' +
            'by hand, so this is expected on a fresh deployment. Create it as the admin ' +
            'user, then retry — deposits, withdrawals and sweeps all depend on it.',
        );
        this.name = 'TreasuryWalletMissing';
    }
}

export type TreasuryWallet = {
    id: string;
    depositAddress: string | null;
    /**
     * `Int?` in the schema — an index into a derivation path, not a key.
     *
     * Typed `string | null` here at first, which this sandbox could not
     * catch: without a generated Prisma client every model field resolves to
     * `any`, so the mismatch only appeared on a machine where the client
     * exists. Read the schema, not the name.
     */
    derivationKey: number | null;
    currencyId: string | null;
};

/**
 * What a caller gets back when it asked for an address.
 *
 * The function already guarantees this — it throws when needsAddress is set
 * and the address is missing — but the type did not say so, and a caller
 * assigning depositAddress to a string had to narrow a null that cannot
 * occur. The overloads below put the guarantee in the signature instead.
 */
export type TreasuryWalletWithAddress = TreasuryWallet & { depositAddress: string };

/**
 * The treasury wallet for a currency, or a refusal that says what is missing.
 *
 * `needsAddress` distinguishes the two real cases. A withdrawal sends FROM
 * the treasury's virtual account and needs only its id; funding and sweeping
 * send TO it and need an address. A row that exists without an address
 * satisfies the first and not the second, and conflating them produced an
 * error that pointed at the wrong thing.
 */
export async function requireTreasuryWallet(
    currencyId: string,
    opts: { needsAddress: true },
): Promise<TreasuryWalletWithAddress>;
export async function requireTreasuryWallet(
    currencyId: string,
    opts?: { needsAddress?: boolean },
): Promise<TreasuryWallet>;
export async function requireTreasuryWallet(
    currencyId: string,
    opts?: { needsAddress?: boolean },
): Promise<TreasuryWallet> {
    const needsAddress = opts?.needsAddress ?? false;

    const wallet = await prisma.wallet.findFirst({
        where: { userId: config.Admin_Id, currencyId },
        select: { id: true, depositAddress: true, derivationKey: true, currencyId: true },
    });

    if (!wallet || (needsAddress && !wallet.depositAddress)) {
        // Read the currency only on the failure path — it is for the message,
        // and the happy path should not pay for it.
        const currency = await prisma.currency.findUnique({
            where: { id: currencyId },
            select: { ISO: true, chain: true },
        });
        throw new TreasuryWalletMissing(
            currencyId, currency?.ISO ?? null, currency?.chain ?? null, needsAddress,
        );
    }

    return wallet;
}

/** Whether the treasury can serve this currency, without throwing. */
export async function hasTreasuryWallet(
    currencyId: string,
    opts?: { needsAddress?: boolean },
): Promise<boolean> {
    try {
        await requireTreasuryWallet(currencyId, opts);
        return true;
    } catch {
        return false;
    }
}
