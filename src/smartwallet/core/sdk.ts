/**
 * ═══════════════════════════════════════════════════════════════════════
 *  Loading an ESM-only SDK from a CommonJS build
 * ═══════════════════════════════════════════════════════════════════════
 *
 * MEASURED 20 Dec 2026 against @tatumio/wallet-sdk 0.8.0.
 *
 * The package is ESM-only. Its package.json declares `"type": "module"` and
 * its exports map offers an `import` condition and no `require` one:
 *
 *     "exports": { ".": { "types": "./dist/index.d.ts",
 *                         "import": "./dist/index.js" } }
 *
 * so `require('@tatumio/wallet-sdk')` fails with ERR_PACKAGE_PATH_NOT_EXPORTED.
 * Our tsconfig sets `"module": "commonjs"`, which makes this the first
 * problem to solve rather than a detail.
 *
 * ── Why the plain `await import()` does NOT work ─────────────────────
 *
 * The obvious fix is a dynamic import, and that was the plan. It is wrong.
 * Under `module: commonjs`, TypeScript DOWNLEVELS `await import(x)` into
 *
 *     Promise.resolve().then(() => require(x))
 *
 * — verified by reading tsc's emit — so the dynamic import becomes the
 * exact `require` that cannot work. The failure is quiet: the import
 * rejects, a `catch` reads it as "SDK not installed", and everything
 * downstream looks merely unconfigured.
 *
 * ── What does work ───────────────────────────────────────────────────
 *
 * A dynamic import TypeScript cannot see, so cannot rewrite. Building it
 * with `new Function` puts the import inside a string, which the compiler
 * passes through untouched and Node evaluates as real ESM.
 *
 * Verified: 14 exports, `WalletChain` among them.
 *
 * The alternatives were considered and rejected: moving the whole project
 * to ESM is a large change to a live service for one dependency, and
 * per-file `module: nodenext` does not survive a single `tsc` build. If
 * the project ever does move to ESM, this file is the only one to change.
 */

import { envAny } from './env';
import type {
    TatumWalletsSdk as TatumWalletsSdkType,
    WalletsClient as WalletsClientType,
    CustodianApi as CustodianApiType,
} from '@tatumio/wallet-sdk';

import config from '../../config/env.config';

/**
 * A dynamic import the compiler leaves alone. See the note above — this is
 * not a style preference, it is the only form that survives the build.
 */
const esmImport = new Function('specifier', 'return import(specifier)') as (
    specifier: string,
) => Promise<typeof import('@tatumio/wallet-sdk')>;

let sdkModule: Promise<typeof import('@tatumio/wallet-sdk')> | null = null;

/**
 * The SDK module, loaded once per process.
 *
 * The promise is cached rather than the resolved value, so concurrent
 * callers share one load instead of racing. A rejected load is cleared so a
 * later call retries: caching a rejection would make one transient failure
 * at boot permanent for the life of the process.
 */
export function loadSdk(): Promise<typeof import('@tatumio/wallet-sdk')> {
    if (!sdkModule) {
        sdkModule = esmImport('@tatumio/wallet-sdk').catch((err: unknown) => {
            sdkModule = null;
            throw err;
        });
    }
    return sdkModule;
}

/**
 * The API key, read per call rather than at module load.
 *
 * At module load it would throw on import in any context that has not set
 * it — including the pure unit tests, which have no business needing a
 * key. Read here it fails only when something actually tries to talk to
 * Tatum.
 */
function apiKey(): string {
    // Via core/env.ts, not a bare `process.env`: see that file — ts-node
    // on TS 6.0.3 with @types/node 24 cannot resolve the node globals for
    // a single-file compile, and this exact line was the failure.
    const key = envAny('TATUM_API_KEY', 'TATUM_LIVE_KEY');
    if (!key) {
        throw new Error(
            'TATUM_API_KEY is not set. Smart Wallets custodian operations need it; ' +
            'client-scoped calls authenticate with a client token instead.',
        );
    }
    return key;
}

export { apiKey as tatumApiKey };

let sdkInstance: Promise<TatumWalletsSdkType> | null = null;

/**
 * The custodian-scoped SDK: createClient, listClients, gas sponsorship,
 * enableEject. Everything that is ours rather than one user's.
 */
export async function sdk(): Promise<TatumWalletsSdkType> {
    if (!sdkInstance) {
        sdkInstance = (async () => {
            const mod = await loadSdk();
            return new mod.TatumWalletsSdk({ apiKey: apiKey() });
        })().catch((err: unknown) => {
            sdkInstance = null;
            throw err;
        });
    }
    return sdkInstance;
}

/**
 * The generic authenticated HTTP client, for endpoints the typed surface
 * does not cover.
 *
 * `PUT /v4/wallets/enable-account-abstraction` is one: MEASURED 21 Dec
 * 2026, the SDK has no method for it and no mention of account
 * abstraction anywhere in its declarations beyond the
 * `isAccountAbstracted` flag on createClient. Tatum's own 400 names the
 * endpoint, so it exists and is simply unwrapped.
 *
 * Used sparingly and only where the typed surface has a hole. Anything
 * reachable through `custodian()` goes through `custodian()`.
 */
export async function rawApi(): Promise<{
    get<T = unknown>(path: string): Promise<T>;
    post<T = unknown>(path: string, body?: unknown): Promise<T>;
    put<T = unknown>(path: string, body?: unknown): Promise<T>;
}> {
    const instance = await sdk();
    return (instance as unknown as { api: never }).api;
}

/** Shorthand for the custodian surface. */
export async function custodian(): Promise<CustodianApiType> {
    return (await sdk()).custodian;
}

/**
 * A client-scoped API, for one end user.
 *
 * Takes the client's long-lived `clientApiKey`. Client SESSION tokens are
 * deliberately unsupported here: they exist so a browser or mobile app can
 * sign without the custodian key, and nothing in this backend hands signing
 * to a client. Offering them would invite exactly that.
 *
 * Not cached. Caching per client would hold a token for every user the
 * process has ever served, and the construction is cheap.
 */
export async function forClient(clientApiKey: string): Promise<WalletsClientType> {
    if (!clientApiKey) throw new Error('A client token is required for client-scoped calls.');
    const instance = await sdk();
    return instance.initClient({ token: clientApiKey });
}

/**
 * Whether the SDK can be loaded at all, for the health endpoint.
 *
 * Never throws: a health check that throws cannot report. Returns the
 * reason instead, truncated, because an SDK load error can carry a path.
 */
export async function sdkLoadable(): Promise<{ ok: boolean; reason?: string }> {
    try {
        await loadSdk();
        return { ok: true };
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, reason: msg.slice(0, 200) };
    }
}

/** Test seam: forget the cached module and instance. Not for production use. */
export function resetSdkForTests(): void {
    sdkModule = null;
    sdkInstance = null;
}
