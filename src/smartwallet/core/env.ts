/**
 * ═══════════════════════════════════════════════════════════════════════
 *  Node globals, declared once
 * ═══════════════════════════════════════════════════════════════════════
 *
 * This repo runs TypeScript 6.0.3 with @types/node 24.1.0, and ts-node
 * does not resolve the node globals under that pair: ANY file using
 * `process.env` fails with
 *
 *     TS2591: Cannot find name 'process'. Do you need to install type
 *             definitions for node?
 *
 * — even though @types/node is installed. `tsc --noEmit` over the whole
 * project is fine; a single file compiled by ts-node is not, which is why
 * the suites passed under `--transpile-only` and the probe did not.
 *
 * MEASURED 21 Dec 2026: a two-line file whose only content is
 * `process.env.HOME` reproduces it. @types/node 24's `typesVersions` map
 * stops at `<=5.7`, so TS 6 falls through to the root declarations and
 * something in that path does not load for a single-file compile.
 *
 * The repo already works around this per file — `kora-payout-probe.ts:70`
 * carries its own `declare const process`. This file exists so the
 * workaround lives in ONE place instead of in every file that reads an
 * environment variable, and so it can be deleted in one edit when the
 * TypeScript and @types/node versions line up again.
 *
 * Only the members actually used are declared. A fuller shim would drift
 * from the real types and hide a genuine mistake behind a hand-written
 * signature.
 */

declare const process: {
    env: Record<string, string | undefined>;
    argv: string[];
    execPath: string;
    exit(code?: number): never;
    cwd(): string;
    /** Identifies which process holds a provisioning lock. */
    readonly pid: number;
};

/** Read an environment variable. Returns undefined when unset or empty. */
export function env(name: string): string | undefined {
    const value = process.env[name];
    return value === undefined || value === '' ? undefined : value;
}

/**
 * Read the first of several names that is set.
 *
 * The API key is read as TATUM_API_KEY or TATUM_LIVE_KEY because both
 * appear in this codebase's configuration, and a key present under the
 * other name would otherwise look like a missing key.
 */
export function envAny(...names: string[]): string | undefined {
    for (const name of names) {
        const value = env(name);
        if (value !== undefined) return value;
    }
    return undefined;
}

/** Read a variable, or throw with a message that says what to set. */
export function envRequired(name: string, why: string): string {
    const value = env(name);
    if (value === undefined) throw new Error(`${name} is not set. ${why}`);
    return value;
}

/**
 * Explicitly typed, not inferred.
 *
 * For a call to end control-flow analysis — so TypeScript knows nothing
 * after `nodeProcess.exit(1)` runs — the target must be a dotted name
 * whose CONTAINING declaration carries an explicit type annotation. With
 * the type merely inferred from the object literal, `exit` is still
 * `(code?: number) => never` but calls to it do not narrow, and every
 * variable assigned after an early exit reads as "used before assigned".
 * Six such errors, all from the missing annotation below.
 */
interface NodeProcessShim {
    readonly argv: string[];
    readonly execPath: string;
    exit(code?: number): never;
    cwd(): string;
    /** Identifies which process holds a provisioning lock. */
    readonly pid: number;
}

export const nodeProcess: NodeProcessShim = {
    get argv(): string[] { return process.argv; },
    get execPath(): string { return process.execPath; },
    exit: (code?: number): never => process.exit(code),
    cwd: (): string => process.cwd(),
    get pid(): number { return process.pid; },
};
