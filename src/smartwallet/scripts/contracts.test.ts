import 'dotenv/config';
/* eslint-disable no-console */
/**
 * Contract addresses, checked against each other and against their chains.
 *
 * The same address is written down in three places:
 *
 *   CHAIN_CONFIG[key].tokenMint          what the SUBSCRIPTION is created with
 *   SUPPORTED_CONTRACTS                  what validateContract compares against
 *   STABLECOIN_CONTRACTS                 what the minimum-amount check reads
 *
 * Nothing makes them agree. A deposit could arrive through a subscription
 * created for a contract the gate has never heard of — filtered IN by Tatum
 * and filtered OUT by us, which looks exactly like a chain that is broken.
 *
 * These are read out of the source rather than imported, because two of them
 * are private class fields. Parsing is fragile, so a parse that finds
 * nothing FAILS rather than passing an empty comparison — an empty list
 * agrees with everything.
 */
import { readFileSync } from 'fs';
import { CHAIN_CONFIG } from '../../config/blockchain.config';
import { nodeProcess } from '../core/env';

declare const console: { log(...a: unknown[]): void };

let pass = 0, fail = 0;
const t = (name: string, got: unknown, want: unknown) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    ok ? pass++ : fail++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};

const SRC = readFileSync('src/services/event.service.ts', 'utf8');

function parseRecord(declaration: RegExp): Record<string, string> {
    const m = declaration.exec(SRC);
    const out: Record<string, string> = {};
    if (!m) return out;
    for (const line of m[1].split('\n')) {
        const p = /'([^']+)':\s*'([^']+)'/.exec(line);
        if (p) out[p[1]] = p[2];
    }
    return out;
}

function parseSet(name: string): string[] {
    const m = new RegExp(`${name}\\s*=\\s*new Set\\(\\[([\\s\\S]*?)\\]\\)`).exec(SRC);
    if (!m) return [];
    return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

/** EVM: 0x + 40 hex. Tron: T + 33 base58. Solana: 32–44 base58. */
function wellFormed(contract: string, chain: string): boolean {
    if (chain === 'TRON') return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(contract);
    if (chain === 'SOLANA') return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(contract);
    return /^0x[0-9a-fA-F]{40}$/.test(contract);
}

async function main() {
    const supported = parseRecord(/SUPPORTED_CONTRACTS: Record<string, string> = \{([\s\S]*?)\n  \}/);
    const stablecoins = parseSet('STABLECOIN_CONTRACTS');
    const solMints = parseSet('SOLANA_STABLECOIN_MINTS');

    {
        /**
         * If the parse breaks, every comparison below silently passes. Fail
         * here instead — a test that cannot see its subject is not a test.
         */
        t('SUPPORTED_CONTRACTS parsed', Object.keys(supported).length > 0, true);
        t('STABLECOIN_CONTRACTS parsed', stablecoins.length > 0, true);
        t('SOLANA_STABLECOIN_MINTS parsed', solMints.length > 0, true);
    }

    const tokens = Object.entries(CHAIN_CONFIG as Record<string, any>)
        .filter(([, c]) => c?.isToken && c?.tokenMint);

    {
        t('CHAIN_CONFIG has token entries', tokens.length > 0, true);

        const malformed = tokens
            .filter(([, c]) => !wellFormed(String(c.tokenMint), String(c.blockchain)))
            .map(([k, c]) => `${k}=${c.tokenMint}`);
        t('every tokenMint is well formed for its chain', malformed, []);
    }

    {
        /**
         * Two chain keys sharing one contract on one chain makes the lookup
         * ambiguous: the index is keyed `CHAIN:contract`, so the second
         * would overwrite the first and one asset would resolve as the
         * other.
         */
        const seen = new Map<string, string>();
        const clashes: string[] = [];
        for (const [key, c] of tokens) {
            const k = `${c.blockchain}:${String(c.tokenMint).toLowerCase()}`;
            const prior = seen.get(k);
            if (prior && prior !== key) clashes.push(`${prior} and ${key} share ${k}`);
            seen.set(k, key);
        }
        t('no two chain keys share a contract on a chain', clashes, []);
    }

    {
        /** The drift check this file exists for. */
        const drift: string[] = [];
        for (const [, c] of tokens) {
            const lookup = `${c.currency}_${c.blockchain}`;
            const listed = supported[lookup];
            if (!listed) continue;   // absence is the next test, not this one
            const same = c.blockchain === 'SOLANA'
                ? listed === c.tokenMint
                : listed.toLowerCase() === String(c.tokenMint).toLowerCase();
            if (!same) drift.push(`${lookup}: config=${c.tokenMint} allowlist=${listed}`);
        }
        t('CHAIN_CONFIG and SUPPORTED_CONTRACTS agree where both have an entry', drift, []);
    }

    {
        /**
         * A contract in SUPPORTED_CONTRACTS with no CHAIN_CONFIG entry can
         * never be subscribed to, so a deposit for it cannot arrive. Noise,
         * not danger — reported, not failed.
         */
        const configLookups = new Set(tokens.map(([, c]) => `${c.currency}_${c.blockchain}`));
        const unreachable = Object.keys(supported).filter((k) => !configLookups.has(k));
        console.log(unreachable.length
            ? `note  ${unreachable.length} allowlist entr(ies) have no CHAIN_CONFIG: ${unreachable.join(', ')}`
            : 'note  every allowlist entry has a CHAIN_CONFIG entry');

        const notListed = [...configLookups].filter((k) => !(k in supported));
        console.log(notListed.length
            ? `note  ${notListed.length} config token(s) not in SUPPORTED_CONTRACTS: ${notListed.join(', ')}`
            : 'note  every config token is in SUPPORTED_CONTRACTS');
    }

    {
        /**
         * The minimum-amount sets are a third copy. They decide whether a
         * token is treated as a stablecoin, so a contract missing from them
         * gets the wrong threshold.
         */
        const known = new Set([
            ...stablecoins.map((c) => c.toLowerCase()),
            ...solMints,
        ]);
        const absent = tokens
            .filter(([, c]) => {
                const v = String(c.tokenMint);
                return !(known.has(v) || known.has(v.toLowerCase()));
            })
            .map(([k]) => k);
        t('every config token is in the stablecoin sets', absent, []);
    }

    console.log(`\n${pass} passed, ${fail} failed`);
    if (fail) nodeProcess.exit(1);
}

void main();
