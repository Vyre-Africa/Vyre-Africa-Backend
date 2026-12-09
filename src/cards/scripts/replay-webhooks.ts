// Side-effect import, first — a standalone script loads no .env on its own.
import 'dotenv/config';

/* eslint-disable no-console */
// src/cards/scripts/replay-webhooks.ts
//
// Replays card webhooks that did not land, and reports the ones that have
// given up.
//
//   npx ts-node src/cards/scripts/replay-webhooks.ts            # dry run
//   npx ts-node src/cards/scripts/replay-webhooks.ts --run
//   npx ts-node src/cards/scripts/replay-webhooks.ts --stuck    # needs a human
//
// Safe to run twice: replay is idempotent through the same two mechanisms the
// live path uses — the compound unique on CardTransaction, and a
// provider-supplied post-event balance that corrects rather than adjusts.

import { registerCardProviders } from '../index';
import { exhaustedWebhooks, replayStuckWebhooks } from '../webhook/replay';

declare const process: {
    argv: string[];
    env: Record<string, string | undefined>;
    exit(code?: number): never;
};
declare const console: { log(...a: unknown[]): void; error(...a: unknown[]): void };

const argv = process.argv.slice(2);
const has = (f: string) => argv.includes(f);

function valueAfter(flag: string): string | undefined {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const next = argv[i + 1];
    return next && !next.startsWith('--') ? next : undefined;
}

async function main(): Promise<void> {
    registerCardProviders();

    const limit = Number(valueAfter('--limit') ?? 50);
    const maxAttempts = Number(valueAfter('--max-attempts') ?? 5);
    const maxAgeHours = Number(valueAfter('--max-age-hours') ?? 72);

    console.log();

    if (has('--stuck')) {
        const stuck = await exhaustedWebhooks(maxAttempts);

        console.log(`Webhooks that have exhausted ${maxAttempts} attempts: ${stuck.length}`);
        console.log();

        // This is the list worth alerting on. Each row is a card whose
        // balance or status is wrong and will stay wrong until somebody acts.
        for (const row of stuck) {
            console.log(
                `  ${row.provider.padEnd(10)} ${(row.eventType ?? '-').padEnd(26)} ` +
                    `${row.eventId.slice(0, 28).padEnd(30)} ${row.error ?? ''}`,
            );
        }

        console.log();
        process.exit(stuck.length ? 1 : 0);
    }

    if (!has('--run')) {
        /**
         * A dry run shows the count and changes nothing.
         *
         * Deliberate: replay writes to card balances, and the first thing
         * anybody reaching for this script wants to know is how much is
         * waiting — not to have it applied because they forgot a flag.
         */
        const stuck = await exhaustedWebhooks(maxAttempts);
        console.log('Dry run. Nothing was applied.');
        console.log();
        console.log(`  replay window        last ${maxAgeHours}h`);
        console.log(`  attempt ceiling      ${maxAttempts}`);
        console.log(`  batch size           ${limit}`);
        console.log(`  already exhausted    ${stuck.length}  (--stuck to list them)`);
        console.log();
        console.log('  Add --run to replay.');
        console.log();
        return;
    }

    const outcome = await replayStuckWebhooks({ limit, maxAttempts, maxAgeHours });

    console.log('Replay finished');
    console.log();
    console.log(`  examined       ${outcome.examined}`);
    console.log(`  applied        ${outcome.applied}`);
    console.log(`  still no card  ${outcome.stillNoCard}`);
    console.log(`  failed         ${outcome.failed}`);
    console.log(`  exhausted      ${outcome.exhausted}`);
    console.log();

    if (outcome.exhausted) {
        console.log('  Some rows have stopped being retried. --stuck lists them.');
        console.log();
    }
}

main().catch((e: any) => {
    console.error(`replay failed: ${String(e?.message ?? e)}`);
    process.exit(1);
});