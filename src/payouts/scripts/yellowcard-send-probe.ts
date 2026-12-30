/**
 * Yellow Card — send one payout, or show exactly what would be sent.
 *
 * DRY RUN BY DEFAULT. Nothing is submitted without --send.
 *
 * The dry run is not a formality: it performs every read the real send
 * performs — the channel check, the network lookup, the quote, the
 * settlement decision — and prints the exact body. So the only thing
 * --send adds is the POST, and everything that could be wrong about the
 * request has already been shown.
 *
 * It never invents a destination. An account number has to be supplied,
 * because a plausible-looking one is somebody's real account: a probe
 * against an invented Nigerian number once resolved a stranger's name.
 *
 * Usage
 *   # bank
 *   npx ts-node src/payouts/scripts/yellowcard-send-probe.ts \
 *       --currency NGN --amount 1000 --account 0123456789 --bank FIRSTBANK
 *
 *   # mobile money
 *   npx ts-node src/payouts/scripts/yellowcard-send-probe.ts \
 *       --currency KES --amount 100 --momo +254712345678 --operator MPESA
 *
 *   # multi-country currency
 *   ... --currency XOF --country SN --momo +221771234567 --operator ORANGE
 *
 *   # actually send
 *   ... --send
 *
 *   # look one up afterwards
 *   npx ts-node src/payouts/scripts/yellowcard-send-probe.ts --status vyre-probe-123
 */

import 'dotenv/config';
import type { PayoutRequest } from '../core/types';
import {
    getChannels, getNetworks, isApiUsable, isConfigured, describeYellowCard, call,
    findNetworkIn, limitProblem,
} from '../providers/yellowcard/client';
import { toSendBody, countryFor, toPayoutStatus } from '../providers/yellowcard/mapper';
import { senderMode, buildSender } from '../providers/yellowcard/sender';
import {
    configuredMode, decideSettlement, balancesByCurrency, candidatesFromQuote,
    SettlementUndecidable,
} from '../providers/yellowcard/settlement';
import { getAccounts } from '../providers/yellowcard/client';

const nodeProcess = process as any;
const argv: string[] = nodeProcess.argv.slice(2);

const FLAGS = [
    'currency', 'amount', 'account', 'bank', 'momo', 'operator',
    'country', 'reference', 'narration', 'send', 'status', 'name', 'phone', 'dob', 'address', 'id-number', 'id-type',
    'sender-country',
];

const unknown = argv.filter((a) => a.startsWith('--') && !FLAGS.includes(a.slice(2)));
if (unknown.length) {
    console.log(`\n  ✗ Unknown flag: ${unknown.join(', ')}`);
    console.log(`    Known: ${FLAGS.map((f) => `--${f}`).join(', ')}\n`);
    nodeProcess.exit(2);
}

const has = (f: string) => argv.includes(`--${f}`);
const val = (f: string) => { const i = argv.indexOf(`--${f}`); return i >= 0 ? argv[i + 1] : undefined; };

const line = '─'.repeat(72);
const hr = (title: string) => console.log(`\n${line}\n${title}\n${line}\n`);

async function lookup(reference: string) {
    hr(`STATUS · ${reference}`);
    const found = await call<any>({
        method: 'GET',
        path: `/business/send/sequence-id/${encodeURIComponent(reference)}`,
    });

    console.log(`  yellow card id   ${found?.id ?? '—'}`);
    console.log(`  their status     ${found?.status ?? '—'}`);
    console.log(`  ours             ${toPayoutStatus(found?.status)}`);
    console.log(`  amount           ${found?.convertedAmount ?? '—'} ${found?.currency ?? ''}`);
    console.log(`  USD              ${found?.amount ?? '—'}`);
    console.log(`  rate             ${found?.rate ?? '—'}  (local per 1 USD)`);
    console.log(`  service fee      ${found?.serviceFeeAmountLocal ?? '—'}`);
    console.log(`  network fee      ${found?.networkFeeAmountLocal ?? '—'}`);
    console.log(`  partner fee      ${found?.partnerFeeAmountLocal ?? '—'}  (ours — revenue, not cost)`);
    if (found?.errorCode) console.log(`\n  ✗ errorCode      ${found.errorCode}`);
    if (found?.settlementInfo?.walletAddress) {
        console.log(`\n  crypto leg       ${found.settlementInfo.cryptoAmount} ` +
            `${found.settlementInfo.cryptoCurrency} on ${found.settlementInfo.cryptoNetwork}`);
        console.log(`  to               ${found.settlementInfo.walletAddress}`);
        console.log(`  expires          ${found.settlementInfo.expiresAt ?? '—'}`);
    }
    console.log();
}

async function main() {
    if (!isConfigured()) {
        console.log('\n  ✗ Set YELLOWCARD_PUBLIC_KEY and YELLOWCARD_SECRET_KEY.\n');
        nodeProcess.exit(1);
    }

    const where = describeYellowCard();
    console.log(`\n  ${where.baseUrl}${where.live ? '   ⚠ LIVE' : '   (sandbox)'}`);

    const statusRef = val('status');
    if (statusRef) return lookup(statusRef);

    // ── Build the request ────────────────────────────────────────────

    const currency = (val('currency') ?? '').toUpperCase();
    const amount = val('amount');
    const account = val('account');
    const momo = val('momo');

    if (!currency || !amount || (!account && !momo)) {
        console.log('\n  ✗ Needs --currency, --amount, and one of --account or --momo.\n');
        console.log('    Yellow Card also requires --name: the name on the receiving');
        console.log('    account, as RESOLVED — a mismatch is refused as NAME_MISMATCH.\n');
        console.log('    An account number is never invented here: a plausible one is');
        console.log('    somebody\'s real account.\n');
        nodeProcess.exit(2);
        // `nodeProcess` is `any`, so exit() is not typed `never` and the
        // narrowing below needs this to be reachable-free.
        return;
    }

    const reference = val('reference') ?? `vyre-probe-${Date.now()}`;

    const req: PayoutRequest = {
        reference,
        money: { amount, currency },
        customer: {
            name: process.env.YELLOWCARD_SENDER_NAME || 'Vyre Africa Ltd',
            email: process.env.YELLOWCARD_SENDER_EMAIL || 'payouts@vyre.africa',
            phone: val('phone') || process.env.YELLOWCARD_SENDER_PHONE,
            dob: val('dob') || process.env.YELLOWCARD_SENDER_DOB,
            address: val('address') || process.env.YELLOWCARD_SENDER_ADDRESS,
            country: val('sender-country') || process.env.YELLOWCARD_SENDER_COUNTRY,
            idNumber: val('id-number') || process.env.YELLOWCARD_SENDER_ID_NUMBER,
            idType: val('id-type') || process.env.YELLOWCARD_SENDER_ID_TYPE,
        },
        destination: momo
            ? {
                  kind: 'mobileMoney', mobileNumber: momo, operator: val('operator'),
                  accountName: val('name'),
              } as any
            : {
                  kind: 'bank', bank: val('bank') ?? '', account: account!,
                  accountName: val('name'),
              } as any,
        ...(val('country') ? { country: String(val('country')) } : {}),
        ...(val('narration') ? { narration: String(val('narration')) } : {}),
    };

    const kind = momo ? 'mobileMoney' : 'bank';

    hr('REQUEST');
    const country = countryFor(req);
    console.log(`  reference    ${reference}`);
    console.log(`  corridor     ${currency} / ${country} / ${kind}`);
    console.log(`  amount       ${amount} ${currency}   (sent as localAmount, NOT amount)`);
    console.log(`  destination  ${momo ?? account}`);
    console.log(`  account name ${val('name') ?? '(none — Yellow Card will refuse)'}`);
    /**
     * Built HERE, before any network call.
     *
     * The sender is configuration, not data from the API, so a missing
     * registration number can be caught in a millisecond. The first run
     * of this spent ten seconds on a quote and two other round trips
     * before refusing on something knowable at the start.
     */
    const whoSends = senderMode();
    const sender = buildSender(req.customer, country, whoSends);
    console.log(`  sender mode  ${whoSends}`);
    console.log(`  sender       ${sender.businessName ?? sender.name}` +
        `${sender.businessId ? ` · ${sender.businessId}` : ''} · ${sender.country}`);

    // ── Is there a rail? ─────────────────────────────────────────────

    hr('CHANNEL');
    const channels = await getChannels(country);
    const payout = channels.filter(
        (c) => c.currency?.toUpperCase() === currency && c.rampType === 'withdraw');
    const usable = payout.filter(isApiUsable);

    const n = Number(amount);
    for (const c of payout) {
        const live = isApiUsable(c);
        const problem = live ? limitProblem(c, n) : null;
        const mark = !live ? '✗' : problem ? '⚠' : '✓';
        console.log(`  ${mark} ${c.channelType.padEnd(14)}` +
            `${(c.settlementType ?? '').padEnd(9)}` +
            `${c.apiMin ?? c.min ?? ''}–${c.apiMax ?? c.max ?? ''}` +
            `${problem ? `   ${amount} is ${problem}` : ''}`);
    }
    if (!usable.length) {
        console.log(`\n  ✗ No API-active withdraw rail for ${currency} in ${country}.\n`);
        nodeProcess.exit(1);
    }

    /**
     * Shown here rather than left to the submit: their refusal is a
     * validation error about a channel, this is the number the customer
     * needs. Passes if ANY usable rail takes it.
     */
    if (usable.every((c) => limitProblem(c, n) !== null)) {
        console.log(`\n  ✗ ${amount} ${currency} is ${limitProblem(usable[0], n)} ` +
            `on every available rail.\n`);
        nodeProcess.exit(1);
    }

    // ── Which operator or bank? ──────────────────────────────────────

    hr('NETWORK');
    const hint = (momo ? val('operator') : val('bank'))?.trim().toUpperCase();
    const nets = (await getNetworks(country)).filter((n) => n.status === 'active');
    const wantKind = kind === 'bank' ? 'bank' : 'momo';
    const candidates = nets.filter((n) => !n.channelType || n.channelType === wantKind);

    const net = findNetworkIn(nets, hint, wantKind) ?? undefined;

    if (net) {
        console.log(`  ✓ ${net.name}`);
        console.log(`    id    ${net.id}`);
        console.log(`    code  ${net.code ?? '—'}${net.bankId ? `   bankId ${net.bankId}` : ''}`);
    } else {
        console.log(`  ✗ nothing matched ${hint ? `"${hint}"` : '(no --operator/--bank given)'}`);
        console.log(`\n  ${candidates.length} active ${wantKind} networks in ${country}:`);
        for (const n of candidates.slice(0, 20)) {
            console.log(`    ${(n.code ?? '').padEnd(16)} ${n.name}`);
        }
        if (candidates.length > 20) console.log(`    … and ${candidates.length - 20} more`);
        if (kind === 'mobileMoney') {
            console.log('\n  ✗ Mobile money cannot be submitted without one.\n');
            nodeProcess.exit(1);
        }
        console.log();
    }

    // ── Who pays, and from where? ────────────────────────────────────

    hr('SETTLEMENT');
    const mode = configuredMode();
    console.log(`  mode   ${mode}\n`);

    let directSettlement = mode === 'direct';

    if (mode === 'auto') {
        const quote = await call<any>({
            method: 'POST',
            path: '/business/api/quote',
            body: {
                currency, country,
                channelType: wantKind,
                transactionType: 'Sell',
                directSettlement: false,
                localAmount: Number(amount),
            },
        });

        console.log(`  rate              ${quote?.rateLocal ?? '—'}  (local per 1 USD)`);
        console.log(`  USD              ${quote?.amount ?? '—'}`);
        console.log(`  debited local    ${quote?.amountDebitedLocal ?? '—'}`);
        console.log(`  debited USD      ${quote?.amountDebitedUSD ?? '—'}`);
        console.log(`  limits           ${quote?.transactionLimitMin ?? '?'}–${quote?.transactionLimitMax ?? '∞'}\n`);

        const balances = balancesByCurrency(await getAccounts());
        const candidates = candidatesFromQuote(quote, currency);

        // Both fields come back for the same payment — the quote states
        // two hypotheticals, not which wallet pays. Printed so the choice
        // below is checkable rather than taken on trust.
        console.log('  wallets that could fund it:');
        for (const c of candidates) {
            const held = balances.get(c.currency);
            console.log(`    ${c.currency.padEnd(5)} needs ${String(c.amount).padStart(10)}` +
                `   have ${held ?? '(not returned)'}`);
        }
        console.log();

        try {
            const decision = decideSettlement('auto', { candidates, balances });
            console.log(`  → ${decision.choice.toUpperCase()}   ${decision.reason}`);
            directSettlement = decision.choice === 'direct';
        } catch (err) {
            if (err instanceof SettlementUndecidable) {
                console.log(`  ✗ undecidable: ${err.message}`);
                console.log('\n    Refusing beats guessing — both branches move money.\n');
                nodeProcess.exit(1);
            }
            throw err;
        }
    } else {
        console.log(`  → ${mode.toUpperCase()}   pinned by YELLOWCARD_SETTLEMENT`);
    }

    // ── The body ─────────────────────────────────────────────────────

    const body = toSendBody(req, {
        directSettlement,
        destination: net ? { networkId: net.id, accountBank: net.code } : undefined,
        ...(directSettlement ? {
            coin: process.env.YELLOWCARD_SETTLEMENT_COIN || 'USDT',
            network: process.env.YELLOWCARD_SETTLEMENT_NETWORK || 'TRC20',
        } : {}),
    });

    hr('BODY');
    console.log(JSON.stringify(body, null, 2).split('\n').map((l) => `  ${l}`).join('\n'));

    if (!has('send')) {
        console.log(`\n${line}`);
        console.log('  DRY RUN. Every read the real send performs has run; only the POST');
        console.log('  is missing. Add --send to submit.\n');
        return;
    }

    // ── Send ─────────────────────────────────────────────────────────

    hr('SENDING');
    const sent = await call<any>({ method: 'POST', path: '/business/send', body });

    console.log(`  id            ${sent?.id ?? '—'}`);
    console.log(`  their status  ${sent?.status ?? '—'}`);
    console.log(`  ours          ${toPayoutStatus(sent?.status)}`);
    console.log(`  paid out      ${sent?.convertedAmount ?? '—'} ${sent?.currency ?? ''}`);
    console.log(`  rate          ${sent?.rate ?? '—'}`);

    if (String(sent?.status ?? '').toLowerCase() === 'pending_approval') {
        console.log('\n  ⚠ pending_approval despite forceAccept: true.');
        console.log('    It will NOT move until POST /business/send/{id}/accept is called.');
        console.log('    That flag did not take — worth knowing before any corridor goes live.');
    }

    if (sent?.settlementInfo?.walletAddress) {
        console.log('\n  ⚠ CRYPTO LEG OUTSTANDING — the payout is not funded until this lands:');
        console.log(`    send    ${sent.settlementInfo.cryptoAmount} ${sent.settlementInfo.cryptoCurrency}`);
        console.log(`    on      ${sent.settlementInfo.cryptoNetwork}`);
        console.log(`    to      ${sent.settlementInfo.walletAddress}`);
        console.log(`    before  ${sent.settlementInfo.expiresAt ?? '—'}`);
    }

    console.log(`\n  Look it up:\n    npx ts-node ${'src/payouts/scripts/yellowcard-send-probe.ts'} --status ${reference}\n`);
}

main().catch((err) => {
    console.error(`\n  ✗ ${err?.message ?? err}`);
    if (err?.meta?.detail) console.error(`    ${err.meta.detail}`);
    console.error();
    nodeProcess.exit(1);
});
