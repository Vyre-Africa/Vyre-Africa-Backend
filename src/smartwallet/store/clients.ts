/**
 * The userId ↔ Tatum clientId mapping, and the client's own API key.
 *
 * The `clientApiKey` is a long-lived credential that authorises every
 * operation on one user's wallet, so it is encrypted at rest with the same
 * machinery as the shares. It is not a share — it cannot sign by itself —
 * but anything holding it can ask Tatum to sign, which is close enough to
 * deserve the same handling.
 *
 * Persistence is a port, as in shares.ts, so provisioning logic is testable
 * without a database.
 */

import { SmartWalletError } from '../core/errors';
import { decryptShare, encryptShare, type KeyProvider } from './shares';
import type { ProvisionState } from '../core/types';

export interface ClientRecord {
    userId: string;
    clientId: string;
    /** Encrypted. Never the plaintext key. */
    apiKeyBlob: string;
    keyId: string;
    isAccountAbstracted: boolean;
    state: ProvisionState;
    /** CAIP-2 namespace → address, cached from getClientDetails(). */
    addresses: Record<string, string>;
    ejectedAt: Date | null;
    createdAt: Date;
}

export interface ClientPort {
    /** Must fail on a duplicate userId, not upsert. See shares.ts. */
    insert(record: ClientRecord): Promise<void>;
    byUserId(userId: string): Promise<ClientRecord | null>;
    setState(userId: string, state: ProvisionState): Promise<void>;
    setAddresses(userId: string, addresses: Record<string, string>): Promise<void>;
    markEjected(userId: string, at: Date): Promise<void>;
    countByState(state: ProvisionState): Promise<number>;
}

export function memoryClientPort(): ClientPort & { all(): ClientRecord[] } {
    const rows = new Map<string, ClientRecord>();
    const need = (userId: string) => {
        const r = rows.get(userId);
        if (!r) throw new SmartWalletError('NO_WALLET', 'This wallet is not set up yet.', { userId });
        return r;
    };
    return {
        async insert(record) {
            if (rows.has(record.userId)) {
                throw new SmartWalletError('INVALID_REQUEST',
                    'A Smart Wallet client already exists for this user.', { userId: record.userId });
            }
            rows.set(record.userId, record);
        },
        async byUserId(userId) { return rows.get(userId) ?? null; },
        async setState(userId, state) { need(userId).state = state; },
        async setAddresses(userId, addresses) { need(userId).addresses = addresses; },
        async markEjected(userId, at) {
            const r = need(userId);
            r.ejectedAt = at;
            r.state = 'EJECTED';
        },
        async countByState(state) {
            return [...rows.values()].filter((r) => r.state === state).length;
        },
        all: () => [...rows.values()],
    };
}

export interface ClientStore {
    put(args: {
        userId: string; clientId: string; clientApiKey: string;
        isAccountAbstracted: boolean;
    }): Promise<void>;

    get(userId: string): Promise<Omit<ClientRecord, 'apiKeyBlob' | 'keyId'> | null>;

    /**
     * Like `withShare`: the plaintext API key goes to a callback and is
     * never returned. Everything that needs a client-scoped SDK goes
     * through here, so the key has one read path.
     */
    withApiKey<T>(userId: string, use: (apiKey: string) => Promise<T>): Promise<T>;

    setState(userId: string, state: ProvisionState): Promise<void>;
    setAddresses(userId: string, addresses: Record<string, string>): Promise<void>;
    markEjected(userId: string): Promise<void>;
    counts(): Promise<Record<ProvisionState, number>>;
}

export function clientStore(port: ClientPort, keys: KeyProvider): ClientStore {
    const need = async (userId: string): Promise<ClientRecord> => {
        const r = await port.byUserId(userId);
        if (!r) throw new SmartWalletError('NO_WALLET', 'This wallet is not set up yet.', { userId });
        return r;
    };

    return {
        async put({ userId, clientId, clientApiKey, isAccountAbstracted }) {
            if (!clientId) {
                // CreateClientResponse.id is optional in the SDK types, so a
                // missing id is a real possibility rather than paranoia.
                throw new SmartWalletError('INVALID_REQUEST',
                    'Tatum returned a client without an id.', { userId });
            }
            if (!clientApiKey) {
                throw new SmartWalletError('INVALID_REQUEST',
                    'Tatum returned a client without an API key.', { userId, clientId });
            }
            const { blob, keyId } = encryptShare(clientApiKey, keys);
            await port.insert({
                userId, clientId, apiKeyBlob: blob, keyId, isAccountAbstracted,
                state: 'INCOMPLETE', addresses: {}, ejectedAt: null, createdAt: new Date(),
            });
        },

        async get(userId) {
            const r = await port.byUserId(userId);
            if (!r) return null;
            // apiKeyBlob and keyId deliberately stripped: nothing outside
            // this file has a reason to hold either.
            const { apiKeyBlob: _b, keyId: _k, ...safe } = r;
            void _b; void _k;
            return safe;
        },

        async withApiKey(userId, use) {
            const r = await need(userId);
            if (r.state === 'EJECTED') {
                throw new SmartWalletError('NO_WALLET',
                    'This wallet has been ejected and can no longer sign through Tatum.',
                    { userId, ejectedAt: r.ejectedAt?.toISOString() });
            }
            return use(decryptShare(r.apiKeyBlob, keys));
        },

        async setState(userId, state) { await need(userId); await port.setState(userId, state); },
        async setAddresses(userId, addresses) { await need(userId); await port.setAddresses(userId, addresses); },
        async markEjected(userId) { await need(userId); await port.markEjected(userId, new Date()); },

        async counts() {
            const states: ProvisionState[] = ['NONE', 'INCOMPLETE', 'READY', 'EJECTED'];
            const out = {} as Record<ProvisionState, number>;
            for (const s of states) out[s] = await port.countByState(s);
            return out;
        },
    };
}
