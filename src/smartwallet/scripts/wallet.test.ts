import 'dotenv/config';
/* eslint-disable no-console */
/**
 * Provisioning, addresses, idempotency, sending and confirmation —
 * end to end against fakes. No API key, no network, no database.
 *
 * The fakes are injectable failure points on purpose: the paths that
 * matter here are the partial ones, where a share exists and something
 * after it failed. Those are not things to meet first in production.
 */
import { randomBytes } from 'crypto';
import { envKeyProvider, memoryPort, shareStore } from '../store/shares';
import { clientStore, memoryClientPort } from '../store/clients';
import { provisioner, type GeneratedShares, type WalletApi } from '../wallet/provision';
import { addressBook, type SubscriptionApi } from '../wallet/address';
import { idempotency, memoryIdempotencyPort } from '../tx/idempotency';
import { sender, type SendApi } from '../tx/send';
import { confirmer, isDroppedCompat, type ChainReader } from '../tx/confirm';
import { SmartWalletError } from '../core/errors';
import { healthCheck } from '../ops/health';

declare const console: { log(...a: unknown[]): void };

// Correctly SHAPED addresses. The fixtures used to be '0xdest' and
// 'TRxDest', which the destination shape check now rejects — rightly. It
// found them the moment it was added, which is the check earning its keep
// before it ever saw production.
const EVM_TO = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const TRON_TO = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';
const SOL_TO = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
declare const process: { exit(c?: number): never };

let pass = 0, fail = 0;
const t = (name: string, got: unknown, want: unknown) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    ok ? pass++ : fail++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};
const throwsWith = async (name: string, fn: () => unknown, code: string) => {
    try {
        await fn();
        fail++;
        console.log(`FAIL ${name}  (did not throw)`);
    } catch (e) {
        const got = e instanceof SmartWalletError ? e.code : (e as Error).message;
        const ok = got === code || (e as Error).message.includes(code);
        ok ? pass++ : fail++;
        console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  got=${got} want=${code}`}`);
    }
};

const KEYS = envKeyProvider(`k1:${randomBytes(32).toString('base64')}`);
const SHARES = (): GeneratedShares => ({
    SECP256K1: { share: 'secp-share-' + randomBytes(8).toString('hex'), id: 'sp-secp' },
    ED25519: { share: 'ed-share-' + randomBytes(8).toString('hex'), id: 'sp-ed' },
});

/** A fake Tatum, with every step independently breakable. */
function fakeApi(opts: {
    failAt?: keyof WalletApi; noAddresses?: boolean; noId?: boolean;
    /** Recovery returns a share for this curve only, to test a partial. */
    recoverOnly?: 'SECP256K1' | 'ED25519';
    /** What recoverWallet was handed, so a test can check it got the BACKUP shares. */
    recoveredFrom?: { secp?: string; ed?: string };
} = {}) {
    const calls: string[] = [];
    const boom = (step: keyof WalletApi) => {
        if (opts.failAt === step) throw Object.assign(new Error('upstream'), { name: 'WalletsApiError', status: 500 });
    };
    const api: WalletApi = {
        async createClient({ isAccountAbstracted }) {
            calls.push('createClient'); boom('createClient');
            return { id: opts.noId ? undefined : 'cl-1', clientApiKey: 'cak-1', isAccountAbstracted };
        },
        async generateWallet() { calls.push('generateWallet'); boom('generateWallet'); return SHARES(); },
        async confirmSigningStored() { calls.push('confirmSigningStored'); boom('confirmSigningStored'); },
        async backupWallet() { calls.push('backupWallet'); boom('backupWallet'); return SHARES(); },
        async confirmBackupStored() { calls.push('confirmBackupStored'); boom('confirmBackupStored'); },
        async recoverWallet(_k, backupResponse) {
            calls.push('recoverWallet'); boom('recoverWallet');
            if (opts.recoveredFrom) {
                opts.recoveredFrom.secp = backupResponse.SECP256K1.share;
                opts.recoveredFrom.ed = backupResponse.ED25519.share;
            }
            const full = SHARES();
            if (opts.recoverOnly === 'SECP256K1') return { ...full, ED25519: { share: '', id: '' } };
            if (opts.recoverOnly === 'ED25519') return { ...full, SECP256K1: { share: '', id: '' } };
            return full;
        },

        async addresses(): Promise<Record<string, string>> {
            calls.push('addresses'); boom('addresses');
            // Five namespaces, as a real getClientDetails() returned on
            // 22 Dec — including two we cannot send from.
            return opts.noAddresses ? {} : {
                eip155: '0xEVMADDRESS', solana: 'SoLaNa1', tron: 'TRxAddr1',
                xrpl: 'rXRPADDRESS', stellar: 'GSTELLARADDRESS',
            };
        },
    };
    return { api, calls };
}

const build = (apiOpts: Parameters<typeof fakeApi>[0] = {}) => {
    const sp = memoryPort();
    const cp = memoryClientPort();
    const shares = shareStore(sp, KEYS);
    const clients = clientStore(cp, KEYS);
    const { api, calls } = fakeApi(apiOpts);
    return { shares, clients, sp, cp, calls, prov: provisioner({ api, clients, shares }) };
};

async function main() {
    /* ── provisioning: the happy path ───────────────────────────────── */
    {
        const { prov, calls, shares, clients } = build();
        const ref = await prov.provision('u1');
        t('returns a client id', ref.clientId, 'cl-1');
        t('account abstracted by default', ref.isAccountAbstracted, true);
        t('state is READY', (await prov.status('u1')).state, 'READY');
        t('ready to sign', await prov.isReadyToSign('u1'), true);
        t('both signing shares stored', (await shares.curvesHeld('u1', 'SIGNING')).sort(), ['ED25519', 'SECP256K1']);
        t('both backup shares stored', (await shares.curvesHeld('u1', 'BACKUP')).sort(), ['ED25519', 'SECP256K1']);
        t('addresses cached', (await clients.get('u1'))?.addresses.eip155, '0xEVMADDRESS');
        t('nothing missing', (await prov.status('u1')).missing, []);
        // Backup runs in the SAME flow as generate, not deferred.
        t('backup in the same flow', calls.includes('backupWallet'), true);
        t('order of operations', calls, [
            'createClient', 'generateWallet', 'confirmSigningStored',
            'backupWallet', 'confirmBackupStored', 'addresses',
        ]);

        // Idempotent: a second call touches Tatum not at all.
        const before = calls.length;
        const again = await prov.provision('u1');
        t('second provision is a no-op', calls.length, before);
        t('and returns the same client', again.clientId, 'cl-1');
    }

    /* ── provisioning: partial failures ─────────────────────────────── */
    {
        // Shares are written BEFORE the confirmation call, so a failure
        // there leaves them safe and the next run resumes.
        const { prov, shares } = build({ failAt: 'confirmSigningStored' });
        await throwsWith('confirm failure surfaces', () => prov.provision('u2'), 'PROVIDER_UNAVAILABLE');
        t('but the shares were saved first', (await shares.curvesHeld('u2', 'SIGNING')).sort(), ['ED25519', 'SECP256K1']);
        const s = await prov.status('u2');
        t('state is INCOMPLETE', s.state, 'INCOMPLETE');
        t('missing names the backup', s.missing.some((m) => /backup/i.test(m)), true);
        t('not ready to sign', await prov.isReadyToSign('u2'), false);
    }
    {
        // A backup failure is the dangerous one: the wallet can hold funds
        // and cannot be recovered. It must not read as ready.
        const { prov, shares } = build({ failAt: 'backupWallet' });
        await throwsWith('backup failure surfaces', () => prov.provision('u3'), 'PROVIDER_UNAVAILABLE');
        t('signing shares exist', (await shares.curvesHeld('u3', 'SIGNING')).length, 2);
        t('backup shares do not', (await shares.curvesHeld('u3', 'BACKUP')).length, 0);
        t('not ready to sign without a backup', await prov.isReadyToSign('u3'), false);
    }
    {
        const { prov } = build({ noAddresses: true });
        await throwsWith('no addresses is an error', () => prov.provision('u4'), 'NO_WALLET');
    }
    {
        // CreateClientResponse.id is optional in the SDK types, and a
        // response without one means a client exists at Tatum that can
        // never be recorded — its API key is returned only once and there
        // is no delete. The error has to say that rather than reading like
        // a request that never went out.
        const { prov, calls } = build({ noId: true });
        await throwsWith('a client with no id is refused', () => prov.provision('u5'), 'PROVIDER_UNAVAILABLE');
        t('and the remote call did happen', calls.includes('createClient'), true);
        try {
            await prov.provision('u5b');
        } catch (e) {
            t('the error says the client is stranded',
              (e as SmartWalletError).meta.stranded, true);
            t('and that no funds are at risk',
              /holds no keys and no funds/.test((e as Error).message), true);
            t('and that retrying is safe',
              /Retrying is safe/.test((e as Error).message), true);
        }
        // It never reaches the store, so nothing half-written is left.
        t('nothing was recorded', await prov.status('u5'), { state: 'NONE', signingCurves: [], backupCurves: [], missing: ['No Tatum client yet.'] });
    }
    {
        const { prov } = build({ failAt: 'createClient' });
        await throwsWith('createClient failure surfaces', () => prov.provision('u6'), 'PROVIDER_UNAVAILABLE');
        t('state is NONE after that', (await prov.status('u6')).state, 'NONE');
    }
    {
        // Half the curves stored means a previous run died between two
        // writes. Generating again would mint a DIFFERENT wallet, so it
        // stops for a human instead.
        const { prov, shares } = build();
        await shares.put({ userId: 'u7', curve: 'SECP256K1', kind: 'SIGNING', share: 'x', sharePairId: 'sp' });
        const { clients } = build();
        void clients;
        await throwsWith('half-stored shares refuse to regenerate',
            async () => {
                const b = build();
                await b.shares.put({ userId: 'u7', curve: 'SECP256K1', kind: 'SIGNING', share: 'x', sharePairId: 'sp' });
                await b.clients.put({ userId: 'u7', clientId: 'cl-1', clientApiKey: 'cak', isAccountAbstracted: true });
                return b.prov.provision('u7');
            }, 'SHARE_MISSING');
    }

    /* ── the namespace collapse ─────────────────────────────────────── */
    {
        const { prov, clients } = build();
        await prov.provision('u8');
        const subs: string[] = [];
        const subscriptions: SubscriptionApi = {
            async subscribe(a) { subs.push(`${a.network}|${a.address}|${a.contractAddress ?? 'native'}|${a.webhookUrl}`); return { subscriptionId: 'sub-1' }; },
            async unsubscribe(id) { subs.push(`unsub:${id}`); },
        };
        const book = addressBook({
            clients, subscriptions,
            webhookUrl: 'https://api.vyre.africa/api/v1/webhook/tatum',
            networkFor: (c) => c.toLowerCase() + '-mainnet',
        });

        const evm = await Promise.all(
            (['ETHEREUM', 'POLYGON', 'BSC', 'BASE', 'ARBITRUM', 'OPTIMISM'] as const).map((c) => book.addressFor('u8', c)),
        );
        t('six EVM chains, one address', new Set(evm).size, 1);
        t('and it is the eip155 one', evm[0], '0xEVMADDRESS');
        t('tron differs', await book.addressFor('u8', 'TRON'), 'TRxAddr1');
        t('solana differs', await book.addressFor('u8', 'SOLANA'), 'SoLaNa1');
        await throwsWith('bitcoin is not served',
            () => book.addressFor('u8', 'BTC' as never), 'No Smart Wallets path');
        // Three addresses for eight chains, and the two we cannot send
        // from are FILTERED OUT rather than shown. An XRP deposit to that
        // address is funds with no send path.
        t('only served namespaces are returned',
          Object.keys(await book.allAddresses('u8')).sort(), ['eip155', 'solana', 'tron']);
        t('xrpl is not in the user-facing map', 'xrpl' in await book.allAddresses('u8'), false);
        t('stellar is not either', 'stellar' in await book.allAddresses('u8'), false);
        // Still reachable deliberately, for recovery.
        t('but they are available on purpose',
          Object.keys(await book.unservedAddresses('u8')).sort(), ['stellar', 'xrpl']);

        await book.registerAddress({ userId: 'u8', chain: 'BASE', contractAddress: '0xUSDC' });
        t('subscription carries the one webhook url',
          subs[0], 'base-mainnet|0xEVMADDRESS|0xUSDC|https://api.vyre.africa/api/v1/webhook/tatum');
        await book.unregisterAddress('sub-1');
        t('unsubscribe reaches the api', subs[1], 'unsub:sub-1');
        await throwsWith('unknown user has no address', () => book.addressFor('nobody', 'BASE'), 'NO_WALLET');
        await throwsWith('empty subscription id refused', () => book.unregisterAddress(''), 'INVALID_REQUEST');
    }

    /* ── idempotency ────────────────────────────────────────────────── */
    {
        const ids = idempotency(memoryIdempotencyPort());
        t('first claim succeeds', (await ids.claim('r1', 'BASE')).state, 'claimed');
        t('second claim is in flight', (await ids.claim('r1', 'BASE')).state, 'in_flight');
        const result = {
            hash: '0xabc', hashKind: 'transaction' as const, chain: 'BASE' as const,
            amount: '1', rawAmount: '1000', tokenAddress: 'NATIVE', tokenDecimals: 18,
            reference: 'r1', sponsored: true, submittedAt: new Date(),
        };
        await ids.settle('r1', result);
        const done = await ids.claim('r1', 'BASE');
        t('settled claim returns the first result', done.state, 'done');
        t('and the hash with it', done.state === 'done' ? done.result.hash : null, '0xabc');
        await throwsWith('a reference is required', () => ids.claim('', 'BASE'), 'INVALID_REQUEST');
        await ids.release('r2');
        t('releasing an unknown reference is harmless', await ids.lookup('r2'), null);
    }

    /* ── sending ────────────────────────────────────────────────────── */
    const sendSetup = async (apiBehaviour?: Partial<SendApi>, opts?: { requireBackup?: boolean }) => {
        const b = build();
        await b.prov.provision('su');
        const sent: unknown[] = [];
        const api: SendApi = {
            async sendAssets(_k, body) {
                sent.push(body);
                return {
                    transactionHash: '0xHASH',
                    metadata: { amount: body.amount, rawAmount: '1000', tokenAddress: body.token, tokenDecimals: 18 },
                };
            },
            ...apiBehaviour,
        };
        const ids = idempotency(memoryIdempotencyPort());
        const s = sender({
            api, clients: b.clients, shares: b.shares, ids,
            apiKey: () => 'APIKEY', requireBackup: opts?.requireBackup,
        });
        return { ...b, s, ids, sent };
    };

    {
        const { s, sent } = await sendSetup();
        const r = await s.sendAsset({ userId: 'su', chain: 'BASE', to: EVM_TO, token: 'NATIVE', amount: '0.01', reference: 'ref-1' });
        t('sends', r.hash, '0xHASH');
        // Account-abstracted + EVM = a user operation hash, not a tx hash.
        t('EVM AA returns a userOperation hash', r.hashKind, 'userOperation');
        t('records the reference', r.reference, 'ref-1');
        const body = sent[0] as Record<string, unknown>;
        t('passes the WalletChain value', body.chain, 'eip155:8453');
        t('rpc url carries the key', body.rpcUrl, 'https://base-mainnet.gateway.tatum.io/APIKEY');
        // Sponsored chains leave sponsorGas unset so the API default applies.
        t('sponsorGas omitted on a sponsored chain', 'sponsorGas' in body, false);
        t('reported as sponsored', r.sponsored, true);
    }
    {
        // Tron is not sponsored, so the request says so explicitly rather
        // than letting the API default to true and surprising us.
        const { s, sent } = await sendSetup();
        const r = await s.sendAsset({ userId: 'su', chain: 'TRON', to: TRON_TO, token: 'NATIVE', amount: '1', reference: 'ref-tron' });
        t('tron sends sponsorGas false', (sent[0] as Record<string, unknown>).sponsorGas, false);
        t('tron is not a userOp', r.hashKind, 'transaction');
        t('tron not reported sponsored', r.sponsored, false);
        // Tron used to get a `.invalid` placeholder, on the grounds that the
        // SDK ignores its rpcUrl. It does — until it does not, and then a
        // reserved TLD fails as DNS rather than as configuration. Same
        // authenticated host as every other chain now.
        t('tron gets a resolvable host',
          (sent[0] as Record<string, unknown>).rpcUrl, 'https://tron-mainnet.gateway.tatum.io/APIKEY');
    }
    {
        /**
         * Tron reports NO metadata — measured 2026-12-23 against mainnet on a
         * transfer that succeeded and moved real USDT. The SDK's own type
         * declares `metadata` non-optional, so this case is one the types say
         * cannot happen and the network does anyway.
         *
         * rawAmount must come back null, never ''. An empty string reads as a
         * value we were given, and it printed as `(raw )` for exactly one live
         * send before anyone noticed. null is the only thing that says "the
         * provider did not tell us" out loud.
         */
        const { s } = await sendSetup({
            async sendAssets() { return { transactionHash: '0xNOMETA' }; },
        });
        const r = await s.sendAsset({ userId: 'su', chain: 'TRON', to: TRON_TO, token: 'NATIVE', amount: '1', reference: 'ref-nometa' });
        t('a send with no metadata still succeeds', r.hash, '0xNOMETA');
        t('and rawAmount is null, not empty string', r.rawAmount, null);
        t('rawAmount is not the empty string', (r.rawAmount as unknown) === '', false);
        t('amount falls back to the request', r.amount, '1');
    }
    {
        /**
         * No hash means no way to look the transfer up. Recording it as
         * submitted would leave a row nothing can ever resolve, which is
         * worse than failing — and it MAY have been broadcast, so the error
         * has to say so rather than inviting a blind retry.
         */
        const { s } = await sendSetup({
            async sendAssets() { return { transactionHash: '', metadata: { amount: '1', rawAmount: '1000000', tokenAddress: 'NATIVE', tokenDecimals: 6 } }; },
        });
        await throwsWith('a send with no hash fails loudly',
            () => s.sendAsset({ userId: 'su', chain: 'TRON', to: TRON_TO, token: 'NATIVE', amount: '1', reference: 'ref-nohash' }),
            'PROVIDER_UNAVAILABLE');
    }
    {
        // Solana is ED25519: the other share must be used, or it is a 422.
        const { s } = await sendSetup();
        const r = await s.sendAsset({ userId: 'su', chain: 'SOLANA', to: SOL_TO, token: 'NATIVE', amount: '0.5', reference: 'ref-sol' });
        t('solana sends', r.hash, '0xHASH');
        t('solana is not a userOp', r.hashKind, 'transaction');
    }
    {
        const { s } = await sendSetup();
        await throwsWith('XRP cannot be sent',
            () => s.sendAsset({ userId: 'su', chain: 'XRP' as never, to: EVM_TO, token: 'NATIVE', amount: '1', reference: 'x' }),
            'No Smart Wallets path');
        await throwsWith('zero amount refused',
            () => s.sendAsset({ userId: 'su', chain: 'BASE', to: EVM_TO, token: 'NATIVE', amount: '0', reference: 'z' }),
            'INVALID_REQUEST');
        await throwsWith('negative amount refused',
            () => s.sendAsset({ userId: 'su', chain: 'BASE', to: EVM_TO, token: 'NATIVE', amount: '-1', reference: 'n' }),
            'INVALID_REQUEST');
        await throwsWith('wei-style amount refused',
            () => s.sendAsset({ userId: 'su', chain: 'BASE', to: EVM_TO, token: 'NATIVE', amount: '1e18', reference: 'e' }),
            'INVALID_REQUEST');
        await throwsWith('unprovisioned user refused',
            () => s.sendAsset({ userId: 'ghost', chain: 'BASE', to: EVM_TO, token: 'NATIVE', amount: '1', reference: 'g' }),
            'NO_WALLET');
    }
    {
        // Signing is gated on the backup existing.
        const b = build({ failAt: 'backupWallet' });
        try { await b.prov.provision('nb'); } catch { /* expected */ }
        const ids = idempotency(memoryIdempotencyPort());
        const s = sender({
            api: { async sendAssets() { throw new Error('should not be called'); } },
            clients: b.clients, shares: b.shares, ids, apiKey: () => 'K',
        });
        await throwsWith('no backup, no send',
            () => s.sendAsset({ userId: 'nb', chain: 'BASE', to: EVM_TO, token: 'NATIVE', amount: '1', reference: 'nb1' }),
            'BACKUP_MISSING');
    }

    /* ── the destination shape check ────────────────────────────────── */
    {
        const { s, ids } = await sendSetup();
        // The mistake worth catching: a user holds three addresses and the
        // formats are not interchangeable.
        await throwsWith('an EVM address on TRON is refused',
            () => s.sendAsset({ userId: 'su', chain: 'TRON', to: EVM_TO, token: 'NATIVE', amount: '1', reference: 'x1' }),
            'INVALID_REQUEST');
        await throwsWith('a TRON address on an EVM chain is refused',
            () => s.sendAsset({ userId: 'su', chain: 'BASE', to: TRON_TO, token: 'NATIVE', amount: '1', reference: 'x2' }),
            'INVALID_REQUEST');
        await throwsWith('a Solana address on an EVM chain is refused',
            () => s.sendAsset({ userId: 'su', chain: 'BASE', to: SOL_TO, token: 'NATIVE', amount: '1', reference: 'x3' }),
            'INVALID_REQUEST');
        await throwsWith('a truncated EVM address is refused',
            () => s.sendAsset({ userId: 'su', chain: 'BASE', to: EVM_TO.slice(0, -1), token: 'NATIVE', amount: '1', reference: 'x4' }),
            'INVALID_REQUEST');
        await throwsWith('empty is refused',
            () => s.sendAsset({ userId: 'su', chain: 'BASE', to: '', token: 'NATIVE', amount: '1', reference: 'x5' }),
            'INVALID_REQUEST');
        // Checked BEFORE the reference is claimed, so a wrong-chain paste
        // costs nothing and the reference stays usable.
        t('a refused address claims no reference', await ids.lookup('x1'), null);

        // The message names what the address looks like, because "invalid
        // address" sends someone checking the address rather than the chain.
        try {
            await s.sendAsset({ userId: 'su', chain: 'TRON', to: EVM_TO, token: 'NATIVE', amount: '1', reference: 'x6' });
        } catch (e) {
            t('and says which family it looks like',
              /eip155/.test((e as SmartWalletError).message), true);
        }

        // Lowercase EVM is valid — EIP-55 checksumming is optional.
        const lower = await s.sendAsset({
            userId: 'su', chain: 'BASE', to: EVM_TO.toLowerCase(),
            token: 'NATIVE', amount: '0.01', reference: 'x7',
        });
        t('a lowercase EVM address is accepted', lower.hash, '0xHASH');
    }

    /* ── the reference rule ─────────────────────────────────────────── */
    {
        // A validation failure provably never left, so the reference is
        // released and the caller may retry with it.
        const { s, ids } = await sendSetup({
            async sendAssets() { throw Object.assign(new Error('bad'), { name: 'WalletsApiError', status: 422, body: { message: 'Unsupported chain' } }); },
        });
        await throwsWith('422 surfaces', () => s.sendAsset({ userId: 'su', chain: 'BASE', to: EVM_TO, token: 'NATIVE', amount: '1', reference: 'rel-1' }), 'CHAIN_UNSUPPORTED');
        t('reference released after a pre-flight refusal', await ids.lookup('rel-1'), null);
    }
    {
        // ⚠️ The important one. A network failure may have reached the
        // chain, so the reference STAYS claimed and a retry cannot become a
        // second transfer.
        const { s, ids } = await sendSetup({
            async sendAssets() { throw new TypeError('fetch failed'); },
        });
        await throwsWith('network failure surfaces',
            () => s.sendAsset({ userId: 'su', chain: 'BASE', to: EVM_TO, token: 'NATIVE', amount: '1', reference: 'hold-1' }),
            'PROVIDER_UNAVAILABLE');
        const held = await ids.lookup('hold-1');
        t('reference HELD after a network failure', held?.state, 'in_flight');
        // And a retry is refused rather than sending again.
        await throwsWith('retry refused while held',
            () => s.sendAsset({ userId: 'su', chain: 'BASE', to: EVM_TO, token: 'NATIVE', amount: '1', reference: 'hold-1' }),
            'DUPLICATE_REFERENCE');
    }
    {
        const { s, ids } = await sendSetup({
            async sendAssets() { return { transactionHash: '', metadata: { amount: '1', rawAmount: '1', tokenAddress: 'x', tokenDecimals: 18 } }; },
        });
        await throwsWith('a 2xx with no hash is not success',
            () => s.sendAsset({ userId: 'su', chain: 'BASE', to: EVM_TO, token: 'NATIVE', amount: '1', reference: 'nohash' }),
            'PROVIDER_UNAVAILABLE');
        t('and the reference is held', (await ids.lookup('nohash'))?.state, 'in_flight');
    }
    {
        // A repeat of a settled reference returns the first result.
        const { s } = await sendSetup();
        const a = await s.sendAsset({ userId: 'su', chain: 'BASE', to: EVM_TO, token: 'NATIVE', amount: '1', reference: 'same' });
        const b2 = await s.sendAsset({ userId: 'su', chain: 'BASE', to: EVM_TO, token: 'NATIVE', amount: '1', reference: 'same' });
        t('same reference returns the same result', b2.hash, a.hash);
        t('and does not send twice', b2.submittedAt.getTime(), a.submittedAt.getTime());
    }

    /* ── confirmation ───────────────────────────────────────────────── */
    const reader = (over: Partial<ChainReader>): ChainReader => ({
        async transactionStatus() { return { found: true, confirmations: 3 }; },
        // success is NOT optional: a bare hash was the original interface,
        // and it could not express an operation that reverted inside a
        // bundle transaction that succeeded. chain-reader.test.ts covers
        // that case against a fake RPC.
        async resolveUserOperation() { return { txHash: '0xREAL', success: true }; },
        ...over,
    });
    const noWait = async () => { /* tests do not sleep */ };

    {
        const c = confirmer({ reader: reader({}), wait: noWait });
        t('confirms a plain tx', (await c.confirm({ chain: 'BASE', hash: '0xa', hashKind: 'transaction' })).status, 'confirmed');
        const u = await c.confirm({ chain: 'BASE', hash: '0xuserop', hashKind: 'userOperation' });
        t('resolves a userOp first', u.status, 'confirmed');
        t('and returns the REAL hash', u.txHash, '0xREAL');
    }
    {
        // The bug being fixed: a lookup error must never read as dropped.
        const c = confirmer({
            reader: reader({ async transactionStatus() { throw new Error('429 rate limited'); } }),
            wait: noWait,
        });
        const r = await c.confirm({ chain: 'BASE', hash: '0xa', hashKind: 'transaction', maxAttempts: 3 });
        t('a rate limit is pending, NOT dropped', r.status, 'pending');
        t('and it did retry', r.attempts, 3);
    }
    {
        const c = confirmer({
            reader: reader({ async transactionStatus() { return { found: false, definitelyAbsent: true }; } }),
            wait: noWait,
        });
        t('only a positive absence is dropped',
          (await c.confirm({ chain: 'BASE', hash: '0xa', hashKind: 'transaction' })).status, 'dropped');
    }
    {
        // A userOp the bundler has not included yet is pending, not dropped.
        const c = confirmer({
            reader: reader({ async resolveUserOperation() { return null; } }),
            wait: noWait,
        });
        const r = await c.confirm({ chain: 'BASE', hash: '0xuserop', hashKind: 'userOperation', maxAttempts: 2 });
        t('unresolved userOp is pending', r.status, 'pending');
        t('and has no tx hash yet', r.txHash, undefined);
    }
    {
        const c = confirmer({
            reader: reader({ async transactionStatus() { return { found: true, confirmations: 1 }; } }),
            wait: noWait,
        });
        t('respects minConfirmations',
          (await c.confirm({ chain: 'BASE', hash: '0xa', hashKind: 'transaction', maxAttempts: 2, minConfirmations: 6 })).status,
          'pending');
    }
    {
        // The compat boolean: false where the old code said true.
        const errReader = confirmer({
            reader: reader({ async transactionStatus() { throw new Error('timeout'); } }),
            wait: noWait,
        });
        t('isDropped is false on error (old code said true)',
          await isDroppedCompat(errReader, { chain: 'BASE', hash: '0xa', hashKind: 'transaction' }), false);
        const goneReader = confirmer({
            reader: reader({ async transactionStatus() { return { found: false, definitelyAbsent: true }; } }),
            wait: noWait,
        });
        t('isDropped is true on a real absence',
          await isDroppedCompat(goneReader, { chain: 'BASE', hash: '0xa', hashKind: 'transaction' }), true);
    }
    {
        const c = confirmer({ reader: reader({}), wait: noWait });
        await throwsWith('XRP cannot be confirmed',
            () => c.confirm({ chain: 'XRP' as never, hash: '0xa', hashKind: 'transaction' }), 'No Smart Wallets path');
        await throwsWith('a hash is required',
            () => c.confirm({ chain: 'BASE', hash: '', hashKind: 'transaction' }), 'INVALID_REQUEST');
    }

    /* ── proving the backup ──────────────────────────────────────────── */
    {
        const recoveredFrom: { secp?: string; ed?: string } = {};
        const sp = memoryPort();
        const cp = memoryClientPort();
        const shares = shareStore(sp, KEYS);
        const clients = clientStore(cp, KEYS);
        const { api, calls } = fakeApi({ recoveredFrom });
        const prov = provisioner({ api, clients, shares });
        await prov.provision('vb');

        // What the signing shares are, so we can prove they do not change.
        const signingBefore = await shares.withShare({ userId: 'vb', curve: 'SECP256K1' }, async (x) => x);
        const backupSecp = await shares.withShare({ userId: 'vb', curve: 'SECP256K1', kind: 'BACKUP' }, async (x) => x);

        const before = calls.length;
        const ok = await prov.verifyBackup('vb');
        t('backup verifies', ok.ok, true);
        t('both curves recovered', ok.curves.sort(), ['ED25519', 'SECP256K1']);
        t('it called recoverWallet', calls.slice(before), ['recoverWallet']);
        // It must pass the BACKUP shares, not the signing ones. Handing
        // over the signing shares would "verify" a backup that is empty.
        t('recovery was given the BACKUP share', recoveredFrom.secp, backupSecp);
        t('and not the signing one', recoveredFrom.secp === signingBefore, false);
        // ⚠️ The recovered shares must NOT be stored. Storing them would
        // replace working signing shares to prove a point.
        t('signing shares untouched',
          await shares.withShare({ userId: 'vb', curve: 'SECP256K1' }, async (x) => x), signingBefore);
        t('still exactly four shares', sp.size(), 4);
        t('and still ready to sign', await prov.isReadyToSign('vb'), true);
    }
    {
        // A backup that only half exists cannot rebuild a wallet, and
        // saying "ok" there would be the worst possible answer.
        const b = build({ failAt: 'backupWallet' });
        try { await b.prov.provision('nb2'); } catch { /* expected */ }
        const r = await b.prov.verifyBackup('nb2');
        t('no backup shares, no verification', r.ok, false);
        t('and it says why', /backup shares are stored/.test(r.reason ?? ''), true);
    }
    {
        const b = build({ recoverOnly: 'SECP256K1' });
        await b.prov.provision('vb3');
        const r = await b.prov.verifyBackup('vb3');
        t('a half-recovered wallet is not ok', r.ok, false);
        t('and names the missing curve', /ED25519/.test(r.reason ?? ''), true);
    }
    {
        const b = build({ failAt: 'recoverWallet' });
        await b.prov.provision('vb4');
        const r = await b.prov.verifyBackup('vb4');
        t('a provider failure is reported, not thrown', r.ok, false);
        t('with its code', /PROVIDER_UNAVAILABLE/.test(r.reason ?? ''), true);
        // It returns rather than throwing, so a caller checking many
        // wallets is not stopped by one.
        t('shares still intact after a failed verify', await b.prov.isReadyToSign('vb4'), true);
    }

    /* ── the client api key never escapes ───────────────────────────── */
    {
        const { clients } = build();
        await clients.put({ userId: 'k1', clientId: 'cl', clientApiKey: 'SUPERSECRET', isAccountAbstracted: true });
        const got = await clients.get('k1');
        t('get() omits the blob', 'apiKeyBlob' in (got ?? {}), false);
        t('get() omits the keyId', 'keyId' in (got ?? {}), false);
        t('serialised record holds no secret', JSON.stringify(got).includes('SUPERSECRET'), false);
        let seen = '';
        await clients.withApiKey('k1', async (k) => { seen = k; return null; });
        t('withApiKey sees it', seen, 'SUPERSECRET');
        await clients.markEjected('k1');
        await throwsWith('an ejected wallet cannot sign',
            () => clients.withApiKey('k1', async () => null), 'NO_WALLET');
    }

    /* ── health ─────────────────────────────────────────────────────── */
    {
        const b = build();
        await b.prov.provision('h1');
        const sp = {
            async status() { return []; },
            async setAllowance() { /* unused */ },
            async configuredChains() { return []; },
            async unfundedChains() { return ['BASE', 'eip155:9999'] as string[]; },
            async lowChains() { return [{ chain: 'BASE', used: '9', limit: '10' }]; },
        };
        const ok = await healthCheck({
            keys: async () => KEYS,
            shares: b.sp,
            clients: b.clients,
            sponsorship: sp as never,
            loadSdk: async () => ({}),
            listClients: async () => 3,
        }).run();

        t('healthy when everything resolves', ok.ok, true);
        t('reports the key id', ok.keyProvider.keyId, 'k1');
        t('reports client count', ok.custodian.clients, 3);
        t('counts the wallet', ok.wallets.total, 1);
        t('no wallet without a backup', ok.wallets.withoutCompleteBackup, 0);
        // Only OUR chains. Tatum lists forty; a wall of them buries the few
        // that matter.
        t('unfunded filtered to chains we serve', ok.sponsorship.unfunded, ['BASE']);
        t('low allowances surfaced', ok.sponsorship.low[0].chain, 'BASE');
        // ⚠️ An unfunded allowance is the NORMAL state before one is set.
        // Making it red would train people to ignore the field.
        t('an unfunded allowance alone is not unhealthy', ok.ok, true);
        // 3 at Tatum, 1 tracked: the shape of a createClient that was not
        // recorded, which is how one user ends up with two wallets.
        t('orphaned clients are counted', ok.orphanedClients.difference, 2);
        t('and explained', /no row here/.test(ok.orphanedClients.note ?? ''), true);
        // Informational, not red. The activation client is a known stray
        // and a permanently red field is a field nobody reads.
        t('but do not turn the report red', ok.ok, true);
    }
    {
        const b = build();
        await b.prov.provision('h5');
        const matched = await healthCheck({
            keys: async () => KEYS,
            shares: b.sp, clients: b.clients,
            sponsorship: { async unfundedChains() { return []; }, async lowChains() { return []; } } as never,
            loadSdk: async () => ({}),
            listClients: async () => 1,
        }).run();
        t('matching counts report no difference', matched.orphanedClients.difference, 0);
        t('and carry no note', matched.orphanedClients.note, undefined);
    }
    {
        // The deployment trap: KMS configured in one place, shares read in
        // another. This is what a VM without the env vars looks like.
        const b = build();
        await b.prov.provision('h2');
        const broken = await healthCheck({
            keys: async () => { throw new Error('SMARTWALLET_KEYS is not set'); },
            shares: b.sp, clients: b.clients,
            sponsorship: { async unfundedChains() { return []; }, async lowChains() { return []; } } as never,
            loadSdk: async () => ({}),
            listClients: async () => 1,
        }).run();
        t('a missing key provider is unhealthy', broken.ok, false);
        t('and says so', /SMARTWALLET_KEYS/.test(broken.keyProvider.reason ?? ''), true);
    }
    {
        // A wallet holding signing shares with no complete backup: the one
        // state where funds may already be unreachable.
        const b = build({ failAt: 'backupWallet' });
        try { await b.prov.provision('h3'); } catch { /* expected */ }
        const r = await healthCheck({
            keys: async () => KEYS,
            shares: b.sp, clients: b.clients,
            sponsorship: { async unfundedChains() { return []; }, async lowChains() { return []; } } as never,
            loadSdk: async () => ({}),
            listClients: async () => 1,
        }).run();
        t('a wallet with no backup is counted', r.wallets.withoutCompleteBackup, 1);
        t('and named', r.wallets.withoutCompleteBackupUserIds, ['h3']);
        t('and that alone makes it unhealthy', r.ok, false);
    }
    {
        // An SDK that will not load is a per-runtime failure, which is why
        // it is checked live rather than assumed from boot.
        const b = build();
        await b.prov.provision('h4');
        const r = await healthCheck({
            keys: async () => KEYS,
            shares: b.sp, clients: b.clients,
            sponsorship: { async unfundedChains() { return []; }, async lowChains() { return []; } } as never,
            loadSdk: async () => { throw new Error('ERR_PACKAGE_PATH_NOT_EXPORTED'); },
            listClients: async () => 1,
        }).run();
        t('an unloadable sdk is unhealthy', r.ok, false);
        t('with the reason', /NOT_EXPORTED/.test(r.sdk.reason ?? ''), true);
    }

    console.log(`\n${pass} passed, ${fail} failed`);
    if (fail) process.exit(1);
}

void main();
