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
import { classify, redact } from '../core/errors';

declare const console: { log(...a: unknown[]): void };
declare const process: { argv: string[]; exit(c?: number): never; env: Record<string, string | undefined> };

const line = (c = '─') => console.log(c.repeat(72));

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

    line();
    console.log('EVERY CHAIN IN THE ACCOUNT SPONSORSHIP CONFIGURATION');
    line();

    let rows;
    try {
        rows = await sp.status();
    } catch (err) {
        console.log(`  ✗ ${classify(err)}`);
        console.log(`    ${redact((err as Error).message).slice(0, 200)}`);
        console.log('\n  Could not read the configuration, so nothing is settled.');
        console.log('  A 401 means the API key is wrong; 403 means it lacks custodian scope.');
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
