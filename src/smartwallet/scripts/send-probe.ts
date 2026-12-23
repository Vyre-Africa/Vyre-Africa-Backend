import 'dotenv/config';
/* eslint-disable no-console */
/**
 * ═══════════════════════════════════════════════════════════════════════
 *  Send from a Smart Wallet
 * ═══════════════════════════════════════════════════════════════════════
 *
 *   send-probe.ts <userId> <CHAIN> <to> <amount>              dry run
 *   send-probe.ts <userId> <CHAIN> <to> <amount> --send       TESTNET send
 *   send-probe.ts <userId> <CHAIN> <to> <amount> --send --mainnet   real money
 *   send-probe.ts --balance <userId>                          addresses to fund
 *
 * TESTNET BY DEFAULT. --mainnet is a separate flag from --send on purpose:
 * one of them moving real money by itself is one too many.
 *
 * ── What has to be true first ────────────────────────────────────────
 *
 * The wallet needs something to send. Gas sponsorship covers GAS, never
 * the amount — stated plainly in Tatum's error-handling page — so a wallet
 * with no balance cannot transfer regardless of who pays the fee.
 *
 * And every gas allowance on this account came back as 0, which means
 * sponsorship is configured and funds nothing. Set one first:
 *
 *   sponsorship-probe.ts --set-allowance BASE 0.05
 *
 * ── What this cannot do yet ──────────────────────────────────────────
 *
 * CONFIRM. tx/confirm.ts is written and tested against a fake, but the
 * real ChainReader does not exist — resolving a user operation hash to its
 * onchain transaction hash needs either a bundler call or a Tatum endpoint
 * that has not been found. So this reports the hash and its KIND and stops
 * there, rather than pretending to know the transfer landed.
 *
 * That distinction is the whole reason hashKind is on SendResult: for an
 * account-abstracted client on EVM the hash is a USER OPERATION hash, and
 * looking it up on a block explorer as a transaction finds nothing.
 */

import { chainEntry, isSmartWalletChain, needsNativeForFees } from '../config/chains';
import { forClient, tatumApiKey } from '../core/sdk';
import { classify, redact, SmartWalletError } from '../core/errors';
import { env, nodeProcess } from '../core/env';
import { envKeyProvider, shareStore, type KeyProvider } from '../store/shares';
import { keyProviderFromEnv } from '../store/kms';
import { clientStore } from '../store/clients';
import { prismaPorts } from '../store/prisma';
import { idempotency } from '../tx/idempotency';
import { sender, tatumSendApi } from '../tx/send';
import { sponsorship, tatumSponsorshipApi } from '../tx/sponsorship';
import { custodian } from '../core/sdk';

declare const console: { log(...a: unknown[]): void };

const line = (c = '─') => console.log(c.repeat(72));
const argv = nodeProcess.argv.slice(2);
const SEND = argv.includes('--send');
const MAINNET = argv.includes('--mainnet');
const BALANCE = argv.includes('--balance') ? argv[argv.indexOf('--balance') + 1] : null;
const positional = argv.filter((a) => !a.startsWith('--'));
const TOKEN = argv.includes('--token') ? argv[argv.indexOf('--token') + 1] : null;
const TOKEN_ADDRESS = argv.includes('--token-address') ? argv[argv.indexOf('--token-address') + 1] : null;

/**
 * Resolve a stablecoin symbol to its contract, from the app's OWN config.
 *
 * Reading blockchain.config.ts rather than taking a pasted address is the
 * point: these are the contracts this codebase already credits deposits
 * for, so a send goes to the same token the ledger thinks it is. A pasted
 * address has nothing checking it, and a wrong one on mainnet is tokens
 * gone to something worthless.
 *
 * The probe reaches into the app here; the smartwallet MODULE still does
 * not. A script is allowed to know about the service it probes.
 */
async function resolveToken(symbol: string, chainKey: string): Promise<{
    address: string; decimals: number; configKey: string;
} | null> {
    type Entry = { blockchain?: string; currency?: string; tokenMint?: string; decimals?: number };
    const mod = (await import('../../config/blockchain.config')) as unknown as Record<string, unknown>;

    // CHAIN_CONFIG is the ONLY export, and every coin and token lives
    // inside it. An earlier version did `mod.default ?? mod`, which with no
    // default export iterated { CHAIN_CONFIG: {…} } — one entry, no
    // tokenMint on it, so every lookup reported "no contract configured"
    // for tokens that are plainly there.
    const table = (mod.CHAIN_CONFIG ?? mod.default ?? mod) as Record<string, Entry>;

    for (const [key, entry] of Object.entries(table)) {
        if (!entry || typeof entry !== 'object') continue;
        if (!entry.tokenMint) continue;
        const sameChain = entry.blockchain === chainKey;
        const sameSymbol = (entry.currency ?? '').toUpperCase() === symbol.toUpperCase()
            || key.toUpperCase().startsWith(symbol.toUpperCase() + '_');
        if (sameChain && sameSymbol) {
            return { address: entry.tokenMint, decimals: entry.decimals ?? 6, configKey: key };
        }
    }
    return null;
}

function report(err: unknown): void {
    console.log(`  ✗ ${classify(err)}`);
    if (err instanceof SmartWalletError) {
        for (const k of ['providerStatus', 'detail', 'referenceHeld'] as const) {
            if (err.meta[k] !== undefined) console.log(`    ${k.padEnd(14)} ${String(err.meta[k])}`);
        }
    } else {
        console.log(`    ${redact((err as Error).message).slice(0, 240)}`);
    }
}

async function main() {
    const network: 'mainnet' | 'testnet' = MAINNET ? 'mainnet' : 'testnet';

    line();
    console.log(`SMART WALLET SEND — ${SEND ? (MAINNET ? '🔴 MAINNET, REAL MONEY' : '⚠️  TESTNET SEND') : 'DRY RUN'}`);
    line();

    // Checked FIRST, before any env read or database connection. Usage and
    // a bad chain name need neither, and an earlier version made someone
    // with no DATABASE_URL read a Prisma error instead of the usage line.
    const [userId, chainArg, to, amount] = positional;
    if (!BALANCE && (!userId || !chainArg || !to || !amount)) {
        console.log('  usage: send-probe.ts <userId> <CHAIN> <to> <amount> [options]');
        console.log('         send-probe.ts --balance <userId>');
        console.log();
        console.log('  options:');
        console.log('    --token <SYMBOL>        USDT, USDC — resolved from blockchain.config');
        console.log('    --token-address <addr>  an explicit contract, unchecked');
        console.log('    --send                  actually send');
        console.log('    --mainnet               real money');
        console.log();
        console.log('  e.g.   send-probe.ts swprobe-123 BASE 0xRecipient 0.001');
        console.log('         send-probe.ts swprobe-123 TRON TRecipient 1 --token USDT');
        console.log();
        console.log('  Testnet unless --mainnet. --send and --mainnet are separate flags on');
        console.log('  purpose: one of them moving real money by itself is one too many.');
        line();
        return;
    }
    if (!BALANCE && !isSmartWalletChain(chainArg)) {
        console.log(`  ✗ ${chainArg} is not a chain we serve.`);
        console.log('    XRP and Stellar have addresses but NO send path; Bitcoin and');
        console.log('    Litecoin were dropped from scope.');
        nodeProcess.exit(1);
    }

    try { tatumApiKey(); } catch (e) {
        console.log(`  ✗ ${(e as Error).message}`);
        nodeProcess.exit(1);
    }
    if (!env('DATABASE_URL')) {
        console.log('  ✗ DATABASE_URL is not set.');
        nodeProcess.exit(1);
    }

    let keys: KeyProvider;
    try {
        keys = await keyProviderFromEnv({ envProvider: () => envKeyProvider() });
    } catch (e) {
        console.log(`  ✗ ${(e as Error).message}`);
        nodeProcess.exit(1);
    }

    const prismaMod = (await import('../../config/prisma.client')) as unknown as { default: unknown };
    const ports = prismaPorts(prismaMod.default as never);
    const shares = shareStore(ports.shares, keys);
    const clients = clientStore(ports.clients, keys);

    // ── where to send funds to ───────────────────────────────────────
    if (BALANCE) {
        const record = await clients.get(BALANCE);
        if (!record) {
            console.log(`  ✗ no wallet for ${BALANCE}`);
            nodeProcess.exit(1);
        }
        console.log(`  userId  ${BALANCE}`);
        console.log(`  state   ${record.state}`);
        console.log();
        console.log('  Fund these to test a send. Sponsorship covers GAS, never the');
        console.log('  amount, so a wallet with no balance cannot transfer at all.');
        console.log();
        console.log(`    eip155  ${record.addresses.eip155 ?? '—'}`);
        console.log('            Base Sepolia faucet: https://www.alchemy.com/faucets/base-sepolia');
        console.log(`    solana  ${record.addresses.solana ?? '—'}`);
        console.log('            solana airdrop: solana airdrop 1 <addr> --url devnet');
        console.log(`    tron    ${record.addresses.tron ?? '—'}`);
        console.log('            Nile faucet: https://nileex.io/join/getJoinPage');
        console.log();
        console.log('  ⚠️  For an account-abstracted client the eip155 address is an');
        console.log('      ERC-4337 contract account. It can RECEIVE before the contract is');
        console.log('      deployed — deployment happens with its first outgoing operation —');
        console.log('      so an explorer showing "no code at this address" is expected and');
        console.log('      not a reason to think the address is wrong.');
        line();
        return;
    }

    const entry = chainEntry(chainArg as string, network);
    const record = await clients.get(userId);
    if (!record) {
        console.log(`  ✗ no wallet for ${userId}. Provision one first.`);
        nodeProcess.exit(1);
    }

    const from = record.addresses[entry.namespace];
    const willBeUserOp = record.isAccountAbstracted && entry.namespace === 'eip155';

    console.log(`  userId      ${userId}`);
    console.log(`  network     ${network}`);
    console.log(`  chain       ${entry.key}  (${entry.walletChain})`);
    console.log(`  from        ${from ?? '— NONE'}`);
    console.log(`  to          ${to}`);
    // Deliberately NOT entry.nativeToken: a token send printed "1 TRX"
    // while sending USDT, which is exactly the line someone reads to
    // sanity-check before a mainnet transfer.
    const unitLabel = TOKEN ? TOKEN.toUpperCase() : TOKEN_ADDRESS ? 'token units' : entry.nativeToken;
    console.log(`  amount      ${amount} ${unitLabel}`);
    console.log(`  curve       ${entry.curve}`);
    console.log(`  abstracted  ${record.isAccountAbstracted}`);
    console.log();

    // ── what is being sent ───────────────────────────────────────────
    let token = 'NATIVE';
    let tokenLabel = `${entry.nativeToken} (native)`;
    /**
     * The TOKEN's decimals, not the chain's. USDT is 6 everywhere; ETHEREUM
     * is 18. Using the chain's for a token send would make the raw-amount
     * cross-check compare against a number 10^12 out and flag every correct
     * transfer as a mismatch.
     *
     * --token-address is deliberately left at the chain's: that path takes a
     * contract we have NOT looked up, so its decimals are genuinely unknown
     * and the check reports the disagreement rather than pretending to pass.
     */
    let sendDecimals = entry.decimals;

    if (TOKEN_ADDRESS) {
        token = TOKEN_ADDRESS;
        tokenLabel = `${TOKEN_ADDRESS} (given directly — NOT checked against config)`;
    } else if (TOKEN) {
        const resolved = await resolveToken(TOKEN, entry.key);
        if (!resolved) {
            console.log(`  ✗ no ${TOKEN.toUpperCase()} contract configured for ${entry.key}.`);
            console.log('    blockchain.config.ts has the tokens this codebase credits deposits');
            console.log('    for. If it is not there, sending it would credit nothing.');
            console.log('    Use --token-address to override, knowingly.');
            nodeProcess.exit(1);
        }
        token = resolved.address;
        sendDecimals = resolved.decimals;
        tokenLabel = `${TOKEN.toUpperCase()} — ${resolved.address}`;
        console.log(`  token       ${tokenLabel}`);
        console.log(`              from config key ${resolved.configKey}, ${resolved.decimals} decimals`);
        if (network === 'testnet') {
            console.log('  ⚠️  These contracts are MAINNET addresses. On a testnet that address');
            console.log('      holds a different token or nothing at all, so a token send here');
            console.log('      will fail or do something meaningless. Token tests belong on');
            console.log('      mainnet with a tiny amount.');
        }
        console.log();
    }

    if (token === 'NATIVE') {
        console.log(`  token       ${tokenLabel}`);
        console.log();
    }

    // ── who pays the gas, read live ──────────────────────────────────
    console.log('  gas:');
    if (needsNativeForFees(entry.key)) {
        console.log(`    NOT sponsored. The wallet pays its own fee in ${entry.nativeToken},`);
        console.log('    so it needs a balance for the amount AND the fee.');
    } else {
        try {
            const sp = sponsorship({ api: tatumSponsorshipApi(custodian as never) });
            const rows = await sp.status([entry.key]);
            const row = rows[0];
            if (!row) {
                console.log('    not in the sponsorship configuration.');
            } else if (row.configured) {
                console.log(`    sponsored. allowance=${row.allowanceLimit} used=${row.used}`);
            } else {
                console.log(`    listed with a ZERO allowance (limit=${row.allowanceLimit ?? '0'}).`);
                console.log('    This does NOT mean sponsorship is unfunded. Measured on BASE');
                console.log('    mainnet 2026-12-23: a wallet holding ZERO native token sent');
                console.log('    1 USDC at limit=0, and the ERC-4337 account deployment plus');
                console.log('    the transfer were BOTH paid by Tatum. A zero limit reads as');
                console.log('    "no cap set", not "no funding".');
                console.log('    To impose a ceiling of your own:');
                console.log(`      sponsorship-probe.ts --set-allowance ${entry.key} 0.05`);
            }
        } catch (err) {
            console.log(`    could not read the configuration: ${classify(err)}`);
        }
    }
    console.log();

    if (!SEND) {
        console.log('  Dry run. Add --send for testnet, --send --mainnet for real money.');
        line();
        return;
    }

    if (MAINNET) {
        console.log('  🔴 MAINNET. This moves real funds and cannot be undone.');
        console.log();
        if (willBeUserOp) {
            console.log('  ⚠️  FIRST SEND FROM THIS ADDRESS COSTS MORE GAS THAN LATER ONES.');
            console.log('      An ERC-4337 account contract is DEPLOYED by its first outgoing');
            console.log('      operation, and that deployment is paid for out of the same gas.');
            console.log('      An allowance sized for an ordinary transfer can be enough for');
            console.log('      every send except the one that matters here.');
            console.log();
            console.log('      If this fails for gas, raise the allowance rather than assuming');
            console.log('      the wallet or the token is wrong.');
            console.log();
        }
        console.log('  Check the token address above against a block explorer before');
        console.log('  continuing. A wrong contract sends real value to the wrong asset.');
        console.log();
    }

    // ── send ─────────────────────────────────────────────────────────
    const reference = `swprobe-send-${Date.now()}`;
    const ids = idempotency(ports.idempotency);
    const send = sender({
        api: tatumSendApi(forClient as never),
        clients, shares, ids,
        apiKey: () => tatumApiKey(),
        network,
    });

    console.log(`  reference   ${reference}`);
    console.log('  sending…');
    try {
        const result = await send.sendAsset({
            userId, chain: entry.key, to, token, amount, reference,
        });
        console.log();
        console.log(`  ✓ submitted`);
        console.log(`    hash       ${result.hash}`);
        console.log(`    hashKind   ${result.hashKind}`);
        console.log(`    sponsored  ${result.sponsored} (requested — Tatum reports none; the native balance on chain is the proof)`);
        console.log(`    amount     ${result.amount} ${token}`);

        /**
         * The raw amount is the ONE field here that Tatum alone can tell us:
         * base units as it actually built the transfer. Comparing it against
         * amount x 10^decimals is the only check that catches a decimals
         * mismatch between our config and Tatum's before the chain does.
         *
         * It used to print as `(raw )` when absent, which read like a value
         * of nothing rather than an answer we never got.
         */
        if (result.rawAmount === null) {
            console.log(`    raw        not reported — Tatum sent no metadata`);
            console.log(`               Measured on TRON 2026-12-23: it reports none even on a`);
            console.log(`               transfer that SUCCEEDS, so this is not a failure signal`);
            console.log(`               and the decimals cross-check below cannot run.`);
        } else {
            const want = (BigInt(Math.round(Number(amount) * 10 ** sendDecimals))).toString();
            const match = result.rawAmount === want;
            console.log(`    raw        ${result.rawAmount} ${match ? '✓' : '✗'} expected ${want}`);
            if (!match) {
                console.log();
                console.log(`  ⚠️  TATUM BUILT A DIFFERENT AMOUNT THAN WE ASKED FOR.`);
                console.log(`      Our decimals for ${token} may disagree with Tatum's. Check the`);
                console.log(`      chain NOW — the transfer is already broadcast.`);
            }
        }
        console.log();

        if (result.hashKind === 'userOperation') {
            console.log('  ⚠️  That is a USER OPERATION hash, not a transaction hash.');
            console.log('      Looking it up on a block explorer as a transaction will find');
            console.log('      NOTHING — which is correct, not a failure. It resolves to an');
            console.log('      onchain hash once the bundler includes it.');
            console.log();
            console.log('      Resolving it is what the real ChainReader must do, and that is');
            console.log('      not built. Check the FROM address on an explorer instead: the');
            console.log('      balance moving is the proof.');
        } else {
            console.log('  This is a real transaction hash and can be looked up directly.');
        }
        console.log();
        console.log('  Submitted is not confirmed. Tatum says so explicitly, and it is true');
        console.log('  of both hash kinds.');
    } catch (err) {
        console.log();
        report(err);
        console.log();
        const claim = await ids.lookup(reference);
        if (claim?.state === 'in_flight') {
            console.log('  ⚠️  The reference is STILL CLAIMED, which is deliberate: the request');
            console.log('      got no clear answer, so the transfer may be on chain. Do not');
            console.log('      retry with a fresh reference — check the from address first.');
        } else if (!claim) {
            console.log('  The reference was released: the request provably never left, so');
            console.log('  retrying is safe.');
        }
        nodeProcess.exit(1);
    }
    line();
}

void main().catch((err) => {
    console.log(`\nunexpected: ${classify(err)} — ${redact((err as Error).message).slice(0, 200)}`);
    nodeProcess.exit(1);
});
