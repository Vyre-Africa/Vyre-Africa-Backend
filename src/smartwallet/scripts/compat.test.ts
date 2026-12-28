import 'dotenv/config';
/* eslint-disable no-console */
/**
 * The compatibility layer: what the existing wallet-creation code will call.
 *
 * The currency groups are checked against the REAL CHAIN_CONFIG, not a
 * fixture. A fixture would keep passing after someone adds a token to the
 * config, and the symptom of that drift is a currency a user can see in the
 * app and cannot deposit to — which looks like a backend outage, not a
 * missing list entry.
 */
import {
    firstWalletCurrencies, currenciesInNamespace, unservedCurrencies,
    groupFor, isServed, onDemandNamespaces, currenciesToCreateFor,
} from '../compat/currencies';
import { smartWalletAddresses } from '../compat/address';
import { smartWalletSweeper, canSweepWithoutGas } from '../compat/sweep';
import { walletKind, isSmartWallet } from '../compat/wallet-kind';
import { clientStore, memoryClientPort } from '../store/clients';
import { envKeyProvider } from '../store/shares';
import { SmartWalletError } from '../core/errors';
import { nodeProcess } from '../core/env';
import { randomBytes } from 'crypto';
import type { Provisioner } from '../wallet/provision';

declare const console: { log(...a: unknown[]): void };

let pass = 0, fail = 0;
const t = (name: string, got: unknown, want: unknown) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    ok ? pass++ : fail++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`);
};
const refuses = async (name: string, fn: () => unknown, needle: string) => {
    try {
        await fn();
        fail++;
        console.log(`FAIL ${name}  (did not throw)`);
    } catch (e) {
        const msg = e instanceof SmartWalletError ? `${e.code} ${e.message}` : (e as Error).message;
        const ok = msg.includes(needle);
        ok ? pass++ : fail++;
        console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  got=${msg.slice(0, 110)}`}`);
    }
};

const EVM  = '0x46862B23412C10Bb282E8b629161a03fd6E9740B';
const TRX  = 'THuKqGnNj5RwowUSW2VVnSFM34qfD8JZhE';
const SOL  = 'GyyLnMtftEu3cR8n2oz2RaoExD9PJHSFQxyZVvkeuQqW';
const KEYS = envKeyProvider(`k1:${randomBytes(32).toString('base64')}`);

async function seeded(opts: {
    addresses?: Record<string, string>; state?: 'READY' | 'INCOMPLETE';
    ejected?: boolean;
} = {}) {
    const port = memoryClientPort();
    const clients = clientStore(port, KEYS);
    await clients.put({
        userId: 'u1', clientId: 'cl-1', clientApiKey: 'cak-1', isAccountAbstracted: true,
    });
    await clients.setAddresses('u1', opts.addresses ?? { eip155: EVM, tron: TRX, solana: SOL });
    await clients.setState('u1', opts.state ?? 'READY');
    if (opts.ejected) await clients.markEjected('u1');
    return clients;
}

function fakeProvisioner(onProvision: () => Promise<void>): Provisioner {
    return {
        async provision(userId) {
            await onProvision();
            return { userId, clientId: 'cl-1', isAccountAbstracted: true };
        },
        async status() { return { state: 'READY', signingCurves: [], backupCurves: [], missing: [] } as never; },
        async isReadyToSign() { return true; },
        async verifyBackup() { return { ok: true, curves: [] as never }; },
    };
}

async function main() {
    /* ── grouping, against the real config ──────────────────────────── */
    {
        const evm = firstWalletCurrencies();
        t('first wallet creation covers all 18 EVM currencies', evm.length, 18);
        t('six of them are natives', evm.filter((c) => !c.isToken).length, 6);
        t('twelve are tokens', evm.filter((c) => c.isToken).length, 12);
        t('natives come first', evm[0].isToken, false);
        t('every one is eip155', evm.every((c) => c.namespace === 'eip155'), true);
        t('and the chains are the six EVM ones',
          [...new Set(evm.map((c) => c.chain))].sort(),
          ['ARBITRUM', 'BASE', 'BSC', 'ETHEREUM', 'OPTIMISM', 'POLYGON']);
    }
    {
        t('tron is on demand, not first', currenciesInNamespace('tron').map((c) => c.chainKey),
          ['TRON', 'USDC_TRON', 'USDT_TRON']);
        t('solana too', currenciesInNamespace('solana').map((c) => c.chainKey),
          ['SOLANA', 'USDC_SOL', 'USDT_SOL']);
        t('and those are exactly the on-demand namespaces', onDemandNamespaces(), ['tron', 'solana']);
        t('no EVM currency leaks into either',
          [...currenciesInNamespace('tron'), ...currenciesInNamespace('solana')]
              .every((c) => c.namespace !== 'eip155'), true);
    }
    {
        /**
         * BTC and LTC would share one bip122 address, and live provisioning
         * returns no bip122 namespace at all. XRP gets an xrpl address with
         * no send path. All three must REFUSE, not return an address.
         */
        t('three currencies are unserved',
          unservedCurrencies().map((u) => u.chainKey).sort(), ['BTC', 'LTC', 'XRP']);
        for (const c of ['BTC', 'LTC', 'XRP']) {
            t(`${c} is not served`, isServed(c), false);
            await refuses(`${c} refuses with a reason`, () => groupFor(c), 'CHAIN_UNSUPPORTED');
        }
        await refuses('a currency not in the config says so',
            () => groupFor('DOGECOIN'), 'not in CHAIN_CONFIG');
    }

    /* ── what one request expands to ────────────────────────────────── */
    {
        /**
         * Asking for a currency creates its whole NAMESPACE, because the
         * address is per namespace. Creating one currency alone would leave
         * the user an address that already works for assets they have no
         * wallet row for — a USDT deposit to an address held only for USDC
         * arrives, matches no subscription, and is credited to nobody.
         */
        t('asking for USDC_BASE creates all 18 EVM',
          currenciesToCreateFor('USDC_BASE').length, 18);
        t('asking for a native EVM currency does the same',
          currenciesToCreateFor('ETH').length, 18);
        t('asking for USDT_TRON creates the three Tron rows and nothing else',
          currenciesToCreateFor('USDT_TRON').map((c) => c.chainKey),
          ['TRON', 'USDC_TRON', 'USDT_TRON']);
        t('no EVM is dragged in by a Tron request',
          currenciesToCreateFor('USDT_TRON').some((c) => c.namespace === 'eip155'), false);
        t('solana likewise',
          currenciesToCreateFor('SOLANA').map((c) => c.chainKey),
          ['SOLANA', 'USDC_SOL', 'USDT_SOL']);
        t('and the requested currency is always in its own set',
          currenciesToCreateFor('USDC_MATIC').some((c) => c.chainKey === 'USDC_MATIC'), true);
        await refuses('an unserved currency expands to nothing, loudly',
            () => currenciesToCreateFor('BTC'), 'CHAIN_UNSUPPORTED');
    }

    /* ── the address shim ───────────────────────────────────────────── */
    {
        const clients = await seeded();
        let provisions = 0;
        const a = smartWalletAddresses({
            clients, provisioner: fakeProvisioner(async () => { provisions += 1; }),
        });
        const got = await a.forCurrency('u1', 'USDC_BASE');
        t('a READY wallet returns its address', got.address, EVM);
        t('without provisioning again', provisions, 0);
        t('and reports it did not provision', got.provisioned, false);
        t('derivationKey is null, never an index', got.derivationKey, null);
    }
    {
        /**
         * The property the whole change rests on: one address for all of
         * EVM. If any currency returned a different one, deposits would
         * arrive at addresses nothing is watching.
         */
        const clients = await seeded();
        const a = smartWalletAddresses({ clients, provisioner: fakeProvisioner(async () => {}) });
        const addrs = new Set<string>();
        for (const c of firstWalletCurrencies()) {
            addrs.add((await a.forCurrency('u1', c.chainKey)).address);
        }
        t('all 18 EVM currencies share ONE address', addrs.size, 1);
        t('and it is the eip155 one', [...addrs][0], EVM);
    }
    {
        const clients = await seeded();
        const a = smartWalletAddresses({ clients, provisioner: fakeProvisioner(async () => {}) });
        t('tron currencies get the tron address',
          (await a.forCurrency('u1', 'USDT_TRON')).address, TRX);
        t('solana currencies get the solana address',
          (await a.forCurrency('u1', 'USDC_SOL')).address, SOL);
        t('and they are not the EVM one',
          (await a.forCurrency('u1', 'USDT_TRON')).address !== EVM, true);
    }
    {
        // Nothing provisioned yet: the shim must do it, not fail.
        const port = memoryClientPort();
        const clients = clientStore(port, KEYS);
        let provisions = 0;
        const a = smartWalletAddresses({
            clients,
            provisioner: {
                ...fakeProvisioner(async () => { provisions += 1; }),
                async provision(userId) {
                    provisions += 1;
                    await clients.put({
                        userId, clientId: 'cl-new', clientApiKey: 'cak', isAccountAbstracted: true,
                    });
                    await clients.setAddresses(userId, { eip155: EVM, tron: TRX, solana: SOL });
                    await clients.setState(userId, 'READY');
                    return { userId, clientId: 'cl-new', isAccountAbstracted: true };
                },
            },
        });
        const got = await a.forCurrency('fresh', 'USDC_BASE');
        t('an unprovisioned user is provisioned on demand', provisions, 1);
        t('and gets an address', got.address, EVM);
        t('and the slow path is reported', got.provisioned, true);
    }

    /* ── refusals that protect funds ────────────────────────────────── */
    {
        const clients = await seeded({ ejected: true });
        const a = smartWalletAddresses({ clients, provisioner: fakeProvisioner(async () => {}) });
        await refuses('an ejected wallet does not hand out an address',
            () => a.forCurrency('u1', 'USDC_BASE'), 'NO_WALLET');
        await refuses('and says the keys left our custody',
            () => a.forCurrency('u1', 'USDC_BASE'), 'ejected');
    }
    {
        /**
         * A READY client whose address cache never filled. Returning '' here
         * would let a wallet row be created with no deposit address, which
         * looks correct until a user sends funds to an empty string.
         */
        const clients = await seeded({ addresses: { tron: TRX } });
        const a = smartWalletAddresses({ clients, provisioner: fakeProvisioner(async () => {}) });
        await refuses('a missing namespace address is an error, not an empty string',
            () => a.forCurrency('u1', 'USDC_BASE'), 'NO_WALLET');
        // The cached namespaces go in meta, not the message — same convention
        // as wrap(), which moves a provider's own words to meta.detail so the
        // message can stay the one a human reads first.
        let cached: unknown;
        try { await a.forCurrency('u1', 'USDC_BASE'); }
        catch (e) { cached = (e as SmartWalletError).meta?.cached; }
        t('and meta names what IS cached', cached, ['tron']);
        t('while the namespace it does have still works',
          (await a.forCurrency('u1', 'USDT_TRON')).address, TRX);
    }
    {
        const clients = await seeded();
        const a = smartWalletAddresses({ clients, provisioner: fakeProvisioner(async () => {}) });
        await refuses('an empty userId is refused', () => a.forCurrency('', 'USDC_BASE'), 'INVALID_REQUEST');
        await refuses('an unserved currency is refused before anything else',
            () => a.forCurrency('u1', 'BTC'), 'CHAIN_UNSUPPORTED');
    }

    /* ── sweeping ───────────────────────────────────────────────────── */
    {
        const sent: any[] = [];
        const sweeper = smartWalletSweeper({
            send: async (r) => { sent.push(r); return { hash: '0xSWEPT' } as never; },
        });

        const got = await sweeper.sweep({
            userId: 'u1', chain: 'BASE', token: '0xUSDC', amount: '10',
            treasury: '0xTREASURY', reference: 'sweep-1',
        });
        t('a sponsored chain sweeps without funding', got.swept, true);
        t('to the treasury', sent[0].to, '0xTREASURY');
        t('and does not touch sponsorGas, so the default applies',
          'sponsorGas' in sent[0], false);
        t('the reference is passed through, not regenerated',
          sent[0].reference, 'sweep-1');
    }
    {
        /**
         * The one that protects treasury. Tron is not sponsored, so a sweep
         * must be REFUSED rather than attempted — attempting it burns the
         * fee limit and fails, leaving the deposit where it was and the
         * wallet poorer.
         */
        const sent: any[] = [];
        const sweeper = smartWalletSweeper({
            send: async (r) => { sent.push(r); return { hash: 'TRONHASH' } as never; },
        });
        const got = await sweeper.sweep({
            userId: 'u1', chain: 'TRON', token: 'TR7NHq', amount: '5',
            treasury: 'TTREASURY', reference: 'sweep-2',
        });
        t('tron is deferred, not swept', got.swept, false);
        t('and nothing was sent', sent.length, 0);
        t('with a code the caller can act on', got.deferred?.code, 'GAS_NOT_SPONSORED');
        t('and a reason naming the native token',
          got.deferred?.reason.includes('TRX'), true);
    }
    {
        // Once funded, the same sweep goes out with sponsorship OFF.
        const sent: any[] = [];
        const sweeper = smartWalletSweeper({
            send: async (r) => { sent.push(r); return { hash: 'TRONHASH' } as never; },
        });
        const got = await sweeper.sweep({
            userId: 'u1', chain: 'TRON', token: 'TR7NHq', amount: '5',
            treasury: 'TTREASURY', reference: 'sweep-2', gasFunded: true,
        });
        t('a funded tron wallet sweeps', got.swept, true);
        t('with sponsorGas explicitly false', sent[0].sponsorGas, false);
        t('because asking Tatum to sponsor Tron fails after we have paid',
          sent.length, 1);
    }
    {
        const sweeper = smartWalletSweeper({ send: async () => ({ hash: 'x' } as never) });
        await refuses('a missing treasury refuses rather than guessing',
            () => sweeper.sweep({
                userId: 'u1', chain: 'BASE', token: 'NATIVE', amount: '1',
                treasury: '', reference: 'sweep-3',
            }), 'No treasury address');
        await refuses('an unserved chain is refused',
            () => sweeper.sweep({
                userId: 'u1', chain: 'BTC', token: 'NATIVE', amount: '1',
                treasury: 'bc1q', reference: 'sweep-4',
            }), 'CHAIN_UNSUPPORTED');
    }
    {
        t('sponsorship comes from the chain table, not a list here',
          [canSweepWithoutGas('BASE'), canSweepWithoutGas('SOLANA'), canSweepWithoutGas('TRON')],
          [true, true, false]);
    }

    {
        /**
         * The treasury discriminator. Index 0 is the case that matters: it is
         * a VALID HD index and it is falsy, so `!derivationKey` would call the
         * oldest address on an xpub a Smart Wallet and sign it with a share
         * that does not exist.
         */
        t('derivationKey 0 is HD, not smart', walletKind({ derivationKey: 0 }), 'hd');
        t('a positive index is HD', walletKind({ derivationKey: 7 }), 'hd');
        t('null is a Smart Wallet', walletKind({ derivationKey: null }), 'smart');
        t('isSmartWallet agrees across all three',
          [isSmartWallet({ derivationKey: 0 }),
           isSmartWallet({ derivationKey: 7 }),
           isSmartWallet({ derivationKey: null })],
          [false, false, true]);
        t('the falsy trap would have inverted index 0',
          [!({ derivationKey: 0 }).derivationKey, isSmartWallet({ derivationKey: 0 })],
          [true, false]);
    }

    console.log(`\n${pass} passed, ${fail} failed`);
    if (fail) nodeProcess.exit(1);
}

void main();
