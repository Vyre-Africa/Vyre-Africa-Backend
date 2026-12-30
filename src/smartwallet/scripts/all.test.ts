import 'dotenv/config';
/* eslint-disable no-console */
/**
 * Every offline suite, one command:
 *
 *     npx ts-node src/smartwallet/scripts/all.test.ts
 *
 * No API key, no network, no database. The only thing it needs installed
 * is @tatumio/wallet-sdk, and only so chains.test.ts can check our chain
 * table against the real enum instead of against itself — it says so
 * loudly when the SDK is absent rather than quietly passing.
 *
 * Exits non-zero if anything fails, so it can gate a deploy.
 */
import { spawnSync } from 'child_process';
import * as path from 'path';

declare const console: { log(...a: unknown[]): void };
declare const process: { exit(c?: number): never; cwd(): string; execPath: string };

const SUITES = ['chains', 'errors', 'shares', 'kms', 'wallet', 'ports', 'chain-reader', 'locks', 'compat', 'gas-reserve', 'log-meta', 'contracts', 'balance', 'yellowcard'] as const;

const here = __dirname;
let totalPass = 0, totalFail = 0;
const failed: string[] = [];

console.log('─'.repeat(72));
console.log('SMART WALLET — offline suites');
console.log('─'.repeat(72));

for (const suite of SUITES) {
    const file = path.join(here, `${suite}.test.ts`);
    // process.execPath, NOT argv[0]: under ts-node argv[0] is the ts-node
    // bin, so spawning it runs ts-node-as-node and exits 0 with no output —
    // which this runner would have reported as four silent failures.
    const run = spawnSync(
        process.execPath,
        [path.join(process.cwd(), 'node_modules', 'ts-node', 'dist', 'bin.js'), file],
        { encoding: 'utf8', cwd: process.cwd() },
    );

    const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
    const summary = out.match(/(\d+) passed, (\d+) failed/);
    const p = summary ? Number(summary[1]) : 0;
    const f = summary ? Number(summary[2]) : 0;
    totalPass += p;
    totalFail += f;

    if (!summary) {
        // A suite that did not even reach its summary line is a failure,
        // not a zero. Silence here would read as "nothing to report".
        failed.push(suite);
        console.log(`  ✗ ${suite.padEnd(10)} did not run to completion`);
        console.log(out.split('\n').filter(Boolean).slice(-6).map((l) => `      ${l}`).join('\n'));
        continue;
    }

    const skipped = /skipped: @tatumio\/wallet-sdk not installed/.test(out);
    if (f > 0) failed.push(suite);
    const mark = f > 0 ? '✗' : '✓';
    console.log(`  ${mark} ${suite.padEnd(10)} ${String(p).padStart(3)} passed  ${f} failed${skipped ? '   ⚠️  SDK checks skipped' : ''}`);

    if (f > 0) {
        for (const l of out.split('\n').filter((l) => l.startsWith('FAIL'))) console.log(`      ${l}`);
    }
}

console.log('─'.repeat(72));
console.log(`  ${totalPass} passed, ${totalFail} failed across ${SUITES.length} suites`);
if (failed.length) console.log(`  failing: ${failed.join(', ')}`);
console.log('─'.repeat(72));
console.log();
console.log('  Needs the live account (not run here):');
console.log('    sponsorship-probe.ts   read-only; reads the sponsorship configuration');
console.log('    activate-probe.ts      dry run by default; --activate WRITES one client');
console.log();
console.log('  Needs a database (not run here):');
console.log('    ports.test.ts --db     the same contract against the Prisma adapters');
console.log();

if (totalFail > 0 || failed.length) process.exit(1);
