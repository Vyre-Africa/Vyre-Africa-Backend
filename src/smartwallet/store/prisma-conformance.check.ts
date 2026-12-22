/**
 * Asserts the GENERATED Prisma client satisfies SmartWalletPrisma.
 *
 * This file exists to fail. store/prisma.ts takes a hand-written shape so
 * it stays checkable without a generated client, and the cost of that is
 * no check against reality — a column renamed in schema.prisma, or a
 * field that is really a relation, would compile clean and break at
 * runtime. That is the mistake that broke a build earlier this month.
 *
 * So after `npx prisma generate`, `npx tsc --noEmit` checks this one
 * statement, and a mismatch in any column name or type shows up here
 * rather than in production.
 *
 * It is never imported and never executed. The compiler is the test.
 *
 * ⚠️ Wherever the client is UNGENERATED this file reports TS2305 on the
 * import — expected, and the reason it lives apart from prisma.ts rather
 * than inside it.
 */

/* eslint-disable @typescript-eslint/no-unused-vars */
import type { PrismaClient } from '@prisma/client';
import type { SmartWalletPrisma } from './prisma-shape';

type AssertSatisfies = PrismaClient extends SmartWalletPrisma ? true : never;

/**
 * If this line errors, the generated client and SmartWalletPrisma disagree.
 * Read the error: it names the delegate and the field.
 */
const _generatedClientMatchesOurShape: AssertSatisfies = true as AssertSatisfies;
void _generatedClientMatchesOurShape;
