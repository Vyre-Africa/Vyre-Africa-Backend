import 'dotenv/config';
/* eslint-disable no-console */
/**
 * The gas reserve arithmetic.
 *
 * Worth testing because every interesting case here is a wrong answer that
 * looks right: an unreadable balance reported as empty, a zero budget
 * dividing to an endless reserve, and a reserve that blocks a sweep it could
 * actually have paid for.
 */
import {
    gasReserve, chainsNeedingReserve, blocksSweep,
    CRITICAL_SWEEPS, LOW_SWEEPS,
} from '../ops/gas-reserve';
import { nodeProcess } from '../core/env';

declare const console: { log(...a: unknown[]): void };

let pass = 0, fail = 0;
const t = (name: string, got: unknown, want: unknown) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    ok ? pass++ : fail++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};

const TRX = 'THuKqGnNj5RwowUSW2VVnSFM34qfD8JZhE';
const at = (balance: number | null, perSweep = 15) =>
    gasReserve({ chain: 'TRON', address: TRX, balance, perSweep });

async function main() {
    {
        t('a healthy reserve counts sweeps', [at(150).sweepsRemaining, at(150).status], [10, 'ok']);
        t('the native coin comes from the chain table', at(150).native, 'TRX');
    }
    {
        /**
         * The three statuses that mean "act". `low` is the one that gives
         * warning; by `critical` the next sweep is the last one.
         */
        t('five sweeps is the low boundary', at(15 * LOW_SWEEPS).status, 'ok');
        t('just under it is low', at(15 * LOW_SWEEPS - 1).status, 'low');
        t('under one sweep is critical', at(14).status, 'critical');
        t('exactly one sweep is not critical', at(15).status, 'low');
        t('zero is empty, not critical', at(0).status, 'empty');
    }
    {
        /**
         * The one that matters most. A node that will not answer is NOT an
         * empty treasury, and conflating them would halt sweeping across the
         * estate on a transient read failure.
         */
        t('an unreadable balance is unknown, not empty', at(null).status, 'unknown');
        t('unknown reports no sweep count rather than zero', at(null).sweepsRemaining, null);
        t('NaN is unknown too', at(NaN).status, 'unknown');
        t('unknown says it is not being treated as empty',
          at(null).summary.includes('Not treated as empty'), true);
    }
    {
        /**
         * A zero budget divides to Infinity. Reporting an endless reserve is
         * the most dangerous wrong answer this file could give.
         */
        t('a zero budget does not report infinite sweeps', at(100, 0).sweepsRemaining, null);
        t('a zero budget is unknown, not ok', at(100, 0).status, 'unknown');
        t('a negative budget is refused the same way', at(100, -5).sweepsRemaining, null);
    }
    {
        /**
         * Only `empty` stops a sweep. Refusing on `critical` would strand a
         * user's funds to protect a threshold, when the reserve still covers
         * the transfer being asked for.
         */
        t('only empty blocks a sweep',
          [blocksSweep(at(0)), blocksSweep(at(14)), blocksSweep(at(null)), blocksSweep(at(150))],
          [true, false, false, false]);
        t('CRITICAL_SWEEPS is below LOW_SWEEPS', CRITICAL_SWEEPS < LOW_SWEEPS, true);
    }
    {
        /**
         * Against the REAL chain table, not a fixture — so that sponsoring a
         * chain at Tatum, or losing sponsorship on one, shows up here rather
         * than as sweeps failing for want of a reserve nobody was watching.
         */
        const need = chainsNeedingReserve();
        t('only Tron needs a reserve today', need, ['TRON']);
        t('no EVM chain needs one', need.includes('BASE'), false);
        t('Solana is sponsored too', need.includes('SOLANA'), false);
    }

    console.log(`\n${pass} passed, ${fail} failed`);
    if (fail) nodeProcess.exit(1);
}

void main();
