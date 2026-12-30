/**
 * Yellow Card — what can this account actually do?
 *
 * Read-only. Creates nothing, moves nothing, and is safe to run against
 * live credentials.
 *
 * It answers two questions that have to be settled before any adapter is
 * worth writing:
 *
 *   1. Does our signature construction work? The message is
 *      timestamp+path+method — method LAST, which is not the usual order —
 *      and a wrong one returns only "invalid apiKey signature combination".
 *      The first 200 from any endpoint settles it.
 *
 *   2. Which corridors are OURS? Yellow Card's documentation lists the
 *      currencies the API supports in general; /channels lists the ones
 *      this partner can use, with a live status per rail. Those are not
 *      the same list, and building against the first would mean enabling
 *      corridors that refuse at submit.
 *
 * Usage:
 *   npx ts-node src/payouts/scripts/yellowcard-probe.ts
 *   npx ts-node src/payouts/scripts/yellowcard-probe.ts --country NG
 *   npx ts-node src/payouts/scripts/yellowcard-probe.ts --signature-only
 */

import 'dotenv/config';
import {
    getChannels, getNetworks, getAccounts, getRates,
    isApiUsable, isConfigured, describeYellowCard,
    signingMessage, sign,
    type YcChannel,
} from '../providers/yellowcard/client';

const nodeProcess = process as any;
const argv: string[] = nodeProcess.argv.slice(2);

const KNOWN = ['country', 'signature-only', 'networks'];
const bad = argv.filter((a, i) =>
    a.startsWith('--') && !KNOWN.includes(a.slice(2)) && !argv[i - 1]?.startsWith('--'));
if (bad.length) {
    console.log(`\n  ✗ Unknown flag: ${bad.join(', ')}\n    Known: ${KNOWN.map((k) => `--${k}`).join(', ')}\n`);
    nodeProcess.exit(2);
}

const has = (f: string) => argv.includes(`--${f}`);
const val = (f: string) => { const i = argv.indexOf(`--${f}`); return i >= 0 ? argv[i + 1] : undefined; };

const line = '─'.repeat(72);

/**
 * Show the signing construction without the network and without the
 * secret.
 *
 * This runs even with no credentials, because when a 401 arrives the first
 * question is always "what exactly did we sign", and reconstructing that
 * from the code at 2am is how people end up rotating a working key.
 */
function showSignature() {
    console.log(`\n${line}\nSIGNATURE CONSTRUCTION\n${line}\n`);

    const ts = '2026-12-30T00:00:00.000Z';
    const getMsg = signingMessage(ts, '/business/channels', 'GET');
    const body = JSON.stringify({ sequenceId: 'demo-1', currency: 'NGN' });
    const postMsg = signingMessage(ts, '/business/send', 'POST', body);

    console.log('  message = timestamp + path + METHOD  (+ base64(sha256(body)) on POST/PUT)\n');
    console.log(`  GET   ${JSON.stringify(getMsg)}`);
    console.log(`  POST  ${JSON.stringify(postMsg)}`);

    // A fixed secret, so the digest is reproducible and comparable against
    // any reference implementation Yellow Card provides.
    const demo = sign(getMsg, 'test-secret');
    console.log(`\n  HMAC of the GET message under the secret "test-secret":\n    ${demo}`);
    console.log('\n  If Yellow Card supply a reference vector, it should match this exactly.');
    console.log('  If it does not, the ORDER is what to question first.\n');
}

function group(channels: YcChannel[]) {
    const byCountry = new Map<string, YcChannel[]>();
    for (const c of channels) {
        const key = `${c.country}_${c.currency}`;
        const at = byCountry.get(key);
        if (at) at.push(c); else byCountry.set(key, [c]);
    }
    return byCountry;
}

async function main() {
    showSignature();

    if (has('signature-only')) return;

    if (!isConfigured()) {
        console.log(`${line}\n  ✗ No credentials.\n`);
        console.log('    Set YELLOWCARD_PUBLIC_KEY and YELLOWCARD_SECRET_KEY to go further.');
        console.log('    Everything below needs a signed request.\n');
        nodeProcess.exit(1);
    }

    const where = describeYellowCard();
    console.log(`${line}\nACCOUNT\n${line}\n`);
    console.log(`  ${where.baseUrl}${where.live ? '  ⚠ LIVE' : '  (sandbox)'}\n`);

    // Balances first: the cheapest signed call, so it is the one that
    // proves the signature before anything larger is attempted.
    try {
        const accounts = await getAccounts();
        if (!accounts.length) {
            console.log('  No balances returned — the call was ACCEPTED, so the signature works.\n');
        }
        for (const a of accounts) {
            console.log(`  ${a.currency.padEnd(6)} ${String(a.available).padStart(14)}   ${a.currencyType}`);
        }
        console.log('\n  ✓ signature accepted\n');
    } catch (err: any) {
        console.log(`  ✗ ${err?.message}\n`);
        console.log('    Nothing below can run until this returns 200.\n');
        nodeProcess.exit(1);
    }

    const country = val('country');

    console.log(`${line}\nCHANNELS${country ? ` · ${country}` : ''}\n${line}\n`);
    const channels = await getChannels(country);

    if (!channels.length) {
        console.log('  None returned. This account has no channels enabled yet.\n');
        return;
    }

    const grouped = group(channels);
    const payoutCorridors: string[] = [];

    for (const [key, list] of [...grouped.entries()].sort()) {
        const [cc, ccy] = key.split('_');
        const usable = list.filter(isApiUsable);
        const out = usable.filter((c) => c.rampType === 'withdraw');
        const inn = usable.filter((c) => c.rampType === 'deposit');

        const mark = usable.length ? '✓' : '✗';
        console.log(`  ${mark} ${cc} ${ccy}   ${usable.length}/${list.length} usable   ` +
            `pay-out ${out.length}  collect ${inn.length}`);

        for (const c of list) {
            const live = isApiUsable(c);
            const limits = c.apiMin || c.apiMax
                ? `  ${c.apiMin ?? 0}–${c.apiMax === 0 ? '∞' : c.apiMax ?? '?'}`
                : '';
            console.log(`      ${live ? '·' : '✗'} ${c.rampType.padEnd(8)} ${c.channelType.padEnd(14)}` +
                `${(c.settlementType ?? '').padEnd(8)}${limits}`);
        }

        if (out.length) payoutCorridors.push(`${ccy} (${cc})`);
    }

    console.log(`\n${line}\nPAYOUT CORRIDORS AVAILABLE TO THIS ACCOUNT\n${line}\n`);
    console.log(payoutCorridors.length
        ? `  ${payoutCorridors.join(', ')}\n`
        : '  None — no withdraw channel is API-active.\n');

    console.log('  These are what Yellow Card will ACCEPT. Enabling one in');
    console.log('  payouts.config.ts is still a separate, deliberate decision:');
    console.log('  a live channel is not the same as a tested corridor.\n');

    // Rates, so the direction of the number is visible rather than assumed.
    try {
        const rates = await getRates(country ? undefined : undefined);
        if (rates.length) {
            console.log(`${line}\nRATES · local units per 1 USD\n${line}\n`);
            for (const r of rates.slice(0, 15)) {
                console.log(`  ${r.code.padEnd(6)} buy ${String(r.buy).padStart(12)}   sell ${String(r.sell).padStart(12)}`);
            }
            console.log('\n  A number far above 1 confirms the direction: LOCAL per USD.');
            console.log('  Reading this inverted is what zeroed every fiat balance on 2026-12-29.\n');
        }
    } catch (err: any) {
        console.log(`  rates unavailable: ${err?.message}\n`);
    }

    if (has('networks') && country) {
        console.log(`${line}\nNETWORKS · ${country}\n${line}\n`);
        const nets = await getNetworks(country);
        const live = nets.filter((n) => n.status === 'active');
        console.log(`  ${live.length} active of ${nets.length}\n`);
        for (const n of live.slice(0, 40)) {
            console.log(`  ${(n.channelType ?? '?').padEnd(6)} ${(n.code ?? '').padEnd(14)} ${n.name}`);
        }
        if (live.length > 40) console.log(`  … and ${live.length - 40} more`);
        console.log();
    } else if (country) {
        console.log('  Pass --networks to list this country\'s banks and operators.\n');
    }
}

main().catch((err) => {
    console.error('\n  ✗', err?.message ?? err, '\n');
    nodeProcess.exit(1);
});
