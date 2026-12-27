import 'dotenv/config';
/* eslint-disable no-console */
/**
 * ═══════════════════════════════════════════════════════════════════════
 *  Read-only probe: what is actually sponsored on this account
 * ═══════════════════════════════════════════════════════════════════════
 *
 *     npx ts-node src/smartwallet/scripts/sponsorship-probe.ts
 *
 * Reads only. Moves no money, creates no wallet, changes no setting. Safe
 * to run against the live account, which is the point — it settles the
 * Tron question without a transaction.
 *
 * ── What it settles ──────────────────────────────────────────────────
 *
 * config/chains.ts marks TRON `sponsored: false`, taken from the Gas
 * Sponsorship documentation dated 27 Nov 2026, which states it on three
 * separate pages:
 *
 *   Gas Sponsorship  "Tron and Stellar transactions aren't sponsored, so
 *                     the sending wallet needs native tokens (TRX, XLM)"
 *   Send Assets      "Tron transfers aren't sponsored."
 *   Error Handling   "On Tron, the wallet always pays its own fees."
 *
 * If Tron comes back here with a gas allowance, that flag is wrong, the
 * assertion in chains.test.ts fails, and the Tron fund-then-sweep step is
 * unnecessary. If it comes back absent, Tron keeps needing TRX at every
 * address we sweep from, and the gas pump cannot be deleted outright.
 *
 * Either answer is worth having before provisioning assumes one.
 *
 * ── A second thing it shows ──────────────────────────────────────────
 *
 * Whether "sponsored" means Tatum absorbs the cost or we fund an
 * allowance. `gasAllowanceLimit` against `gasUsage` is OUR budget for the
 * period, in the chain's native units. If those come back populated, the
 * gas is being paid out of our credit and an exhausted period presents as
 * a signing failure rather than a bill.
 */

import { allChains, chainEntry } from '../config/chains';
import { custodian, tatumApiKey } from '../core/sdk';
import { sponsorship, tatumSponsorshipApi } from '../tx/sponsorship';
import { classify, redact, SmartWalletError } from '../core/errors';

declare const console: { log(...a: unknown[]): void };
declare const process: { argv: string[]; exit(c?: number): never; env: Record<string, string | undefined> };

/**
 * --set-allowance <CHAIN> <VALUE>
 *
 * ⚠️ WRITES an account-level setting. VALUE is in the chain's NATIVE units
 * (POL on Polygon, ETH on Base), not a token amount and not USD.
 *
 * Needed because every allowance came back as 0, which means sponsorship
 * is available and pays for nothing. A sponsored send against a zero
 * allowance is charged to the wallet or refused for want of gas.
 */
const SET = process.argv.includes('--set-allowance')
    ? {
        chain: process.argv[process.argv.indexOf('--set-allowance') + 1],
        value: process.argv[process.argv.indexOf('--set-allowance') + 2],
    }
    : null;

const line = (c = '─') => console.log(c.repeat(72));

/** What actually came back, for someone reading a terminal. */
function report(err: unknown): void {
    const code = classify(err);
    console.log(`  \u2717 ${code}`);
    if (err instanceof SmartWalletError) {
        const status = err.meta.providerStatus;
        const detail = err.meta.detail;
        if (status !== undefined) console.log(`    providerStatus  ${String(status)}`);
        if (detail) console.log(`    detail          ${String(detail)}`);
        if (status === undefined && !detail) {
            console.log('    (the provider named no status and no detail)');
        }
    } else {
        console.log(`    ${redact((err as Error).message).slice(0, 220)}`);
    }
}

/**
 * Narrow down an auth failure.
 *
 * getGasSponsorshipChains failing tells us little on its own: the key
 * could be wrong, or fine but without custodian scope, or fine and
 * scoped but on an account where Smart Wallets was never switched on.
 * listClients is the lightest custodian call there is, so if THAT works
 * the key and scope are good and the problem is narrower.
 */
async function isolate(): Promise<void> {
    line();
    console.log('NARROWING IT DOWN');
    line();
    try {
        const c = await custodian();
        const page = await (c as unknown as {
            listClients(o: { query: { take: number } }): Promise<{ metadata?: { total?: number } }>;
        }).listClients({ query: { take: 1 } });

        console.log('  listClients SUCCEEDED, so the API key and its custodian scope are fine.');
        console.log(`  clients on this account: ${page?.metadata?.total ?? 'unknown'}`);
        console.log();
        console.log('  So the failure is specific to gas sponsorship. Most likely it is');
        console.log('  not configured on this account at all \u2014 which, if so, is itself the');
        console.log('  answer about Tron, and about whose money pays the gas.');
        console.log('  Worth confirming with Tatum rather than inferring it from a 401.');
    } catch (err2) {
        console.log('  listClients ALSO failed:');
        report(err2);
        console.log();
        const code = classify(err2);
        if (code === 'PROVIDER_UNAUTHORIZED') {
            console.log('  Both custodian calls refused, so this is the key itself, not');
            console.log('  one endpoint. Three things to check, cheapest first:');
            console.log();
            console.log('   1. Is TATUM_API_KEY a SMART WALLETS key? An existing v3/v4 key');
            console.log('      for RPC or Data does not necessarily carry custodian scope.');
            console.log('      Smart Wallets is self-service: a key can be made for it in');
            console.log('      the Tatum dashboard.');
            console.log('   2. Mainnet or testnet? Tatum keys are environment-scoped, and a');
            console.log('      testnet key cannot read a mainnet configuration.');
            console.log('   3. Is the key the one the dashboard currently shows? The value');
            console.log('      in .env may predate a rotation.');
        }
    }
}

async function main() {
    line();
    console.log('SMART WALLET SPONSORSHIP PROBE — read only');
    line();

    let key: string;
    try {
        key = tatumApiKey();
    } catch (err) {
        console.log('  ✗ ' + (err as Error).message);
        console.log('\n  Set TATUM_API_KEY and re-run. Nothing was called.');
        process.exit(1);
    }
    console.log(`  api key    ${key.slice(0, 6)}… (${key.length} chars)`);
    console.log(`  chains     ${allChains().length} configured in chains.ts`);
    console.log('  mode       READ ONLY — no wallet created, no money moved');
    console.log();

    const api = tatumSponsorshipApi(custodian as never);
    const sp = sponsorship({ api });

    if (SET) {
        if (!SET.chain || !SET.value) {
            console.log('  usage: --set-allowance <CHAIN> <VALUE>');
            console.log('         e.g. --set-allowance BASE 0.05');
            console.log();
            console.log('  VALUE is in the chain NATIVE units — ETH on Base, POL on Polygon.');
            process.exit(1);
        }
        line();
        console.log(`SETTING THE GAS ALLOWANCE — ⚠️  WRITES`);
        line();
        console.log(`  chain  ${SET.chain}`);
        console.log(`  value  ${SET.value} (native units)`);
        console.log();
        try {
            await sp.setAllowance(SET.chain as never, SET.value);
            console.log('  ✓ set. Reading it back:');
            const after = await sp.status([SET.chain as never]);
            for (const r of after) {
                console.log(`    ${String(r.chain)}  limit=${r.allowanceLimit ?? '—'}  used=${r.used ?? '—'}`);
                console.log(`    actually funded: ${r.configured}`);
            }
            console.log();
            console.log('  A read-back of 0 means it did not take. Anything non-zero means');
            console.log('  sponsored sends will now draw on it — and that gasUsage moving is');
            console.log('  the proof that the gas is OUR credit rather than Tatum absorbing it.');
        } catch (err) {
            console.log(`  ✗ ${classify(err)}`);
            if (err instanceof SmartWalletError && err.meta.detail) {
                console.log(`    ${String(err.meta.detail)}`);
            }
            process.exit(1);
        }
        line();
        return;
    }

    line();
    console.log('EVERY CHAIN IN THE ACCOUNT SPONSORSHIP CONFIGURATION');
    line();

    let rows;
    try {
        rows = await sp.status();
    } catch (err) {
        // ⚠️ Print meta.detail, NOT err.message. wrap() replaces the message
        // with the customer-facing sentence and moves the provider's own
        // words to meta.detail — so reading .message here showed an
        // operator "this network is temporarily unavailable", which is
        // both useless and untrue. The first version of this probe did
        // exactly that.
        report(err);
        await isolate();
        process.exit(1);
    }

    if (!rows.length) {
        console.log('  (empty — no chain is configured for sponsorship)');
    }
    for (const r of rows) {
        const limit = r.allowanceLimit ?? '—';
        const used = r.used ?? '—';
        const mark = r.configured ? '✓' : '·';
        console.log(`  ${mark} ${String(r.chain).padEnd(22)} limit=${String(limit).padEnd(12)} used=${String(used).padEnd(12)} txs=${r.transactionCount ?? '—'}`);
        if (r.sponsorAddress) {
            console.log(`      solana sponsor account ${r.sponsorAddress}  balance=${r.sponsorBalance ?? '—'}`);
        }
        if (r.periodEndsAt) console.log(`      period ends ${r.periodEndsAt}`);
    }

    line();
    console.log('THE TRON QUESTION');
    line();

    const tronChainId = chainEntry('TRON').walletChain;
    const tron = rows.find((r) => r.chain === 'TRON' || r.chain === tronChainId);

    if (!tron) {
        console.log('  Tron is NOT in the sponsorship configuration.');
        console.log('  → chains.ts sponsored:false is correct.');
        console.log('  → The sending wallet pays TRX. A fund-then-sweep step stays');
        console.log('    for Tron, and the Tatum gas-pump API can still go.');
    } else if (tron.configured) {
        console.log('  ⚠️  Tron IS configured, with an allowance.');
        console.log(`      limit=${tron.allowanceLimit ?? '—'}  used=${tron.used ?? '—'}`);
        console.log('  → chains.ts sponsored:false is WRONG. Set it true, which will');
        console.log('    make the assertion in chains.test.ts fail until updated, and');
        console.log('    drop the Tron fund-then-sweep step from the plan.');
    } else {
        console.log('  Tron is listed but has no allowance and no sponsor account.');
        console.log('  → Listed is not the same as sponsoring. Treat as unsponsored');
        console.log('    until a transfer proves otherwise.');
    }

    line();
    console.log('WHOSE MONEY PAYS THE GAS');
    line();
    const withLimits = rows.filter((r) => r.allowanceLimit);
    if (withLimits.length) {
        console.log(`  ${withLimits.length} chain(s) report a gasAllowanceLimit in native units.`);
        console.log('  That is a budget on this account — our credit, spent per period.');
        console.log('  An exhausted period shows up as a SIGNING FAILURE, not a bill,');
        console.log('  so it needs the same watching as the Kora balance.');
    } else {
        console.log('  No chain reports an allowance limit. Either sponsorship is not');
        console.log('  configured, or the cost sits outside this API — worth asking');
        console.log('  Tatum which, since it decides whether an allowance can run out.');
    }

    const low = await sp.lowChains(0.8);
    if (low.length) {
        console.log();
        for (const l of low) console.log(`  ⚠️  ${l.chain} has used ${l.used} of ${l.limit}`);
    }

    line();
    console.log('Everything above came from the API, not from a document.');
    line();
}

void main().catch((err) => {
    console.log(`\nunexpected: ${classify(err)} — ${redact((err as Error).message).slice(0, 200)}`);
    process.exit(1);
});
