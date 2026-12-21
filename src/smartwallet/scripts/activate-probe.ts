import 'dotenv/config';
/* eslint-disable no-console */
/**
 * ═══════════════════════════════════════════════════════════════════════
 *  Activate Smart Wallets on this account
 * ═══════════════════════════════════════════════════════════════════════
 *
 *     npx ts-node src/smartwallet/scripts/activate-probe.ts            (dry run)
 *     npx ts-node src/smartwallet/scripts/activate-probe.ts --activate (writes)
 *
 * ⚠️ WRITES. The first write of this migration. Dry run by default, in the
 * same shape as kora-disburse-probe.ts, because a flag is cheaper than an
 * undo.
 *
 * ── Why this exists ──────────────────────────────────────────────────
 *
 * MEASURED 21 Dec 2026. getGasSponsorshipChains returned 403:
 *
 *   "Smart Wallets are not activated for this account yet. Activate them
 *    by creating your first client with POST /v4/wallets/clients;
 *    activation is automatic and available on every plan."
 *
 * while listClients succeeded and reported 0 clients. So the API key and
 * its custodian scope are fine and nothing is misconfigured — the product
 * is simply off, and creating a client turns it on.
 *
 * ── What it deliberately does NOT do ─────────────────────────────────
 *
 * It creates a client and stops. It does NOT call generateWallet().
 *
 * generateWallet() returns the client shares ONCE and Tatum never stores
 * them. With the Prisma layer still unwritten there is nowhere to put
 * them, so generating here would mint a wallet whose share is lost the
 * moment this process exits. A client with no wallet holds no keys and
 * can lose nothing.
 *
 * It also does not print the clientApiKey. That key authorises every
 * operation on its client's wallet, and terminal scrollback is not a
 * secret store — a lesson this project has already paid for once.
 */

import { allChains, chainEntry, isSmartWalletChain } from '../config/chains';
import { custodian, rawApi, tatumApiKey } from '../core/sdk';
import { sponsorship, tatumSponsorshipApi } from '../tx/sponsorship';
import { classify, redact, SmartWalletError } from '../core/errors';
import { nodeProcess } from '../core/env';

declare const console: { log(...a: unknown[]): void };

const line = (c = '─') => console.log(c.repeat(72));
const argv = nodeProcess.argv.slice(2);
const DO_IT = argv.includes('--activate');
/**
 * MEASURED 21 Dec 2026: createClient with isAccountAbstracted:true was
 * refused 400 —
 *
 *   "Account abstraction is not enabled for this account. Enable it with
 *    PUT /v4/wallets/enable-account-abstraction, then retry."
 *
 * So there are TWO switches, and account abstraction is the prerequisite
 * for the one we came for. It is an ACCOUNT-LEVEL setting, not per client,
 * which is why it takes a flag of its own rather than riding along with
 * --activate.
 */
const ENABLE_AA = argv.includes('--enable-aa');
/** Activate without account abstraction, deferring that decision. */
const NO_AA = argv.includes('--no-aa');

function report(err: unknown): void {
    console.log(`  ✗ ${classify(err)}`);
    if (err instanceof SmartWalletError) {
        if (err.meta.providerStatus !== undefined) console.log(`    providerStatus  ${String(err.meta.providerStatus)}`);
        if (err.meta.detail) console.log(`    detail          ${String(err.meta.detail)}`);
    } else {
        console.log(`    ${redact((err as Error).message).slice(0, 220)}`);
    }
}

async function readSponsorship(label: string): Promise<boolean> {
    line();
    console.log(label);
    line();
    const sp = sponsorship({ api: tatumSponsorshipApi(custodian as never) });
    try {
        const rows = await sp.status();
        if (!rows.length) {
            console.log('  (empty — no chain is configured for sponsorship)');
            return true;
        }
        // Only the chains we actually run are listed one by one. Tatum
        // returns 40-odd including testnets and chains we do not touch, and
        // a wall of those buries the ones that matter.
        const ours = rows.filter((r) => isSmartWalletChain(String(r.chain)));
        const others = rows.filter((r) => !isSmartWalletChain(String(r.chain)));

        for (const r of ours) {
            const mark = r.configured ? '✓' : (r.listed ? '○' : '·');
            console.log(`  ${mark} ${String(r.chain).padEnd(22)} limit=${String(r.allowanceLimit ?? '—').padEnd(12)} used=${String(r.used ?? '—').padEnd(12)} txs=${r.transactionCount ?? '—'}`);
            if (r.sponsorAddress) console.log(`      solana sponsor ${r.sponsorAddress}  balance=${r.sponsorBalance ?? '—'}`);
        }
        if (others.length) {
            console.log(`  … and ${others.length} other chains we do not run (testnets and chains outside our set)`);
        }
        console.log();
        console.log('  ✓ funded   ○ listed, zero allowance — sponsors nothing   · absent');

        // The question this whole probe chain exists to answer.
        const tronId = chainEntry('TRON').walletChain;
        const tron = rows.find((r) => r.chain === 'TRON' || r.chain === tronId);
        console.log();
        if (!tron) {
            console.log('  TRON: absent from the configuration.');
            console.log('  → chains.ts sponsored:false is correct. The sending wallet pays TRX,');
            console.log('    so a fund-then-sweep step stays for Tron and only Tron.');
        } else if (tron.configured) {
            console.log('  ⚠️  TRON: configured, WITH an allowance.');
            console.log('  → chains.ts sponsored:false is WRONG. Flip it, let the assertion in');
            console.log('    chains.test.ts fail, update it, and drop the Tron step from the plan.');
        } else {
            console.log('  TRON: listed but with no allowance and no sponsor account.');
            console.log('  → Listed is not sponsoring. Treat as unsponsored until a transfer says otherwise.');
        }

        const funded = rows.filter((r) => r.configured);
        const unfunded = rows.filter((r) => r.listed && !r.configured);
        console.log();
        if (funded.length) {
            console.log(`  ${funded.length} chain(s) carry a NON-ZERO allowance, in native units — a budget on`);
            console.log('  this account, spent per period. The gas is our credit, and an exhausted');
            console.log('  period presents as a signing failure, not a bill.');
        }
        if (unfunded.length) {
            console.log(`  ${unfunded.length} chain(s) are listed with a ZERO allowance. Available, sponsoring`);
            console.log('  nothing. This is the default on a fresh account, and it looks exactly');
            console.log('  like "ready" unless you read the number — an earlier version of this');
            console.log('  probe marked all of them ✓ because Boolean("0") is true in JavaScript.');
            console.log();
            console.log('  Nothing is sponsored until an allowance is set:');
            console.log('    updateGasSponsorship({ path: { chain }, body: { value: "50" } })');
            console.log('  So a sponsored send today would still be charged to the wallet, or');
            console.log('  refused for want of gas. Worth setting one small allowance on a');
            console.log('  testnet chain and watching gasUsage move before trusting any of it.');
        }
        if (!funded.length && !unfunded.length) {
            console.log('  No chain is listed for sponsorship at all.');
        }
        return true;
    } catch (err) {
        report(err);
        return false;
    }
}

async function main() {
    line();
    console.log(`SMART WALLET ACTIVATION — ${DO_IT ? '⚠️  WRITES' : 'DRY RUN'}`);
    line();

    let key: string;
    try {
        key = tatumApiKey();
    } catch (err) {
        console.log(`  ✗ ${(err as Error).message}`);
        nodeProcess.exit(1);
    }
    console.log(`  api key    ${key.slice(0, 6)}… (${key.length} chars)`);
    console.log(`  chains     ${allChains().length} in chains.ts`);
    console.log();

    // ── where we stand ───────────────────────────────────────────────
    const c = await custodian();
    const list = c as unknown as {
        listClients(o: { query: { take: number } }): Promise<{ metadata?: { total?: number } }>;
        createClient(o: { body: { isAccountAbstracted: boolean } }): Promise<{
            id?: string; clientApiKey?: string; isAccountAbstracted?: boolean;
        }>;
    };

    let before: number | undefined;
    try {
        before = (await list.listClients({ query: { take: 1 } }))?.metadata?.total;
        console.log(`  clients on this account: ${before ?? 'unknown'}`);
    } catch (err) {
        console.log('  could not list clients:');
        report(err);
        nodeProcess.exit(1);
    }

    if ((before ?? 0) > 0) {
        console.log('  Smart Wallets already has at least one client, so it is activated.');
        console.log('  Nothing to do here — reading the sponsorship configuration instead.');
        console.log();
        console.log('  ⚠️  Whether that client is account-abstracted is NOT shown here, and it');
        console.log('      decides whether sponsorship applies to it at all. getClient on its');
        console.log('      id reports isAccountAbstracted; the probe cannot, because the');
        console.log('      clientApiKey was never stored (no Prisma layer yet).');
        console.log();
        await readSponsorship('SPONSORSHIP CONFIGURATION');
        line();
        return;
    }

    // ── the write ────────────────────────────────────────────────────
    line();
    console.log('WHAT --activate WOULD DO');
    line();

    if (!ENABLE_AA && !NO_AA) {
        console.log('  Two switches, and this needs a choice. Account abstraction is OFF');
        console.log('  on this account, and createClient with it on is refused:');
        console.log();
        console.log('    400  "Account abstraction is not enabled for this account.');
        console.log('          Enable it with PUT /v4/wallets/enable-account-abstraction"');
        console.log();
        console.log('  --enable-aa   PUT /v4/wallets/enable-account-abstraction, then create');
        console.log('                an account-abstracted client.');
        console.log('                ⚠️  ACCOUNT-LEVEL. Every EVM address this account ever');
        console.log('                issues becomes an ERC-4337 contract account rather than');
        console.log('                a plain EOA. It is also the ONLY way to get gas');
        console.log('                sponsorship, which is what retires the gas pump.');
        console.log();
        console.log('  --no-aa       Create a plain client. Activates Smart Wallets now and');
        console.log('                changes no account setting, but there is no sponsorship');
        console.log('                for it — so every address would need its own native gas,');
        console.log('                on every chain, which is the problem we started with.');
        console.log();
        console.log('  Each CLIENT still chooses independently afterwards; enabling it at the');
        console.log('  account only makes the choice available.');
        line();
        return;
    }

    const abstracted = !NO_AA;
    if (ENABLE_AA) {
        console.log('  PUT  /v4/wallets/enable-account-abstraction   (account-level)');
    }
    console.log(`  POST /v4/wallets/clients   { isAccountAbstracted: ${abstracted} }`);
    console.log();
    console.log('  Creates ONE client. Account abstraction on, because that is what');
    console.log('  enables gas sponsorship on EVM — and it also makes every EVM address');
    console.log('  an ERC-4337 contract account rather than a plain EOA.');
    console.log();
    console.log('  It does NOT generate a wallet. generateWallet() shows the shares once');
    console.log('  and Tatum never stores them; with no Prisma layer yet there is nowhere');
    console.log('  to put them, so a wallet made here would lose its share on exit.');
    console.log('  A client with no wallet holds no keys and can lose nothing.');
    console.log();
    console.log('  The clientApiKey will NOT be printed. Terminal scrollback is not a');
    console.log('  secret store.');
    console.log();

    if (!DO_IT) {
        console.log('  Dry run. Re-run with --activate to create it.');
        line();
        return;
    }

    if (ENABLE_AA) {
        console.log('  enabling account abstraction…');
        try {
            const api = await rawApi();
            const putResult = await api.put('/v4/wallets/enable-account-abstraction');
            // ⚠️ A 2xx is NOT evidence the setting changed. An earlier
            // version printed "✓ enabled" purely because this did not
            // throw, and the very next call reported it still disabled.
            // Print what came back and let the reader judge.
            console.log('  PUT returned 2xx. Body:');
            console.log(`    ${JSON.stringify(putResult ?? null)}`);
            console.log('    (a 2xx here does not prove the setting changed — the next call does)');
        } catch (err) {
            console.log();
            report(err);
            console.log();
            console.log('  The endpoint came from Tatum\'s own 400, so if this refuses too');
            console.log('  the path or the plan is the issue — one for support@tatum.io.');
            console.log('  Nothing was created; --no-aa still activates without it.');
            nodeProcess.exit(1);
        }
        console.log();
    }

    // Retried, because an account-level setting may take a moment to
    // apply and one attempt cannot tell a propagation delay from a no-op.
    const ATTEMPTS = 3;
    const GAP_MS = 4000;
    let created: { id?: string; clientApiKey?: string; isAccountAbstracted?: boolean } | null = null;
    let lastErr: unknown = null;

    for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
        console.log(`  creating… (attempt ${attempt} of ${ATTEMPTS})`);
        try {
            created = await list.createClient({ body: { isAccountAbstracted: abstracted } });
            break;
        } catch (err) {
            lastErr = err;
            console.log();
            report(err);
            if (attempt < ATTEMPTS) {
                console.log(`    waiting ${GAP_MS / 1000}s in case the setting is still propagating…`);
                console.log();
                await new Promise<void>((r) => setTimeout(r, GAP_MS));
            }
        }
    }

    if (!created) {
        console.log();
        line();
        console.log('STILL REFUSED AFTER THE SWITCH REPORTED SUCCESS');
        line();
        console.log(`  PUT /v4/wallets/enable-account-abstraction returned 2xx, and ${ATTEMPTS}`);
        console.log(`  attempts over ${((ATTEMPTS - 1) * GAP_MS) / 1000}s still report account abstraction disabled.`);
        console.log();
        console.log('  That is Tatum\'s side, not ours: the endpoint they named accepts the');
        console.log('  call and does not take effect. Two things are worth trying before');
        console.log('  writing to them, in this order:');
        console.log();
        console.log('   1. --no-aa');
        console.log('      Activates Smart Wallets with a plain client, no account setting');
        console.log('      touched. Everything downstream can then be built and tested; only');
        console.log('      gas sponsorship waits. This is the unblocking move.');
        console.log();
        console.log('   2. Ask support@tatum.io, quoting exactly this:');
        console.log();
        console.log('      PUT /v4/wallets/enable-account-abstraction  → 2xx');
        console.log('      POST /v4/wallets/clients {isAccountAbstracted:true} → 400');
        console.log('        "Account abstraction is not enabled for this account."');
        console.log(`      Repeated ${ATTEMPTS}x over ${((ATTEMPTS - 1) * GAP_MS) / 1000}s. listClients works; 0 clients.`);
        console.log('      Does the PUT require a body, or a plan change, or a manual step?');
        console.log();
        void lastErr;
        nodeProcess.exit(1);
    }

    console.log();
    console.log(`  ✓ client created   id=${created.id ?? '(none returned)'}`);
    console.log(`    accountAbstracted=${String(created.isAccountAbstracted)}`);
    console.log(`    clientApiKey      ${created.clientApiKey ? `withheld (${created.clientApiKey.length} chars)` : '(none returned)'}`);
    console.log();
    console.log('  ⚠️  This client is NOT in our database — the Prisma layer is not built.');
    console.log('      It is an activation artifact. Note the id above; when the store');
    console.log('      exists, either adopt it for a test user or leave it unused. It holds');
    console.log('      no wallet and no funds either way.');
    console.log();

    // ── and now the answer ───────────────────────────────────────────
    await readSponsorship('SPONSORSHIP CONFIGURATION, NOW THAT IT IS ACTIVE');
    line();
    console.log('Everything above came from the API, not from a document.');
    line();
}

void main().catch((err) => {
    console.log(`\nunexpected: ${classify(err)} — ${redact((err as Error).message).slice(0, 200)}`);
    nodeProcess.exit(1);
});
