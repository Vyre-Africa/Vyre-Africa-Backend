/**
 * ═══════════════════════════════════════════════════════════════════════
 *  Idempotency, which Tatum does not provide
 * ═══════════════════════════════════════════════════════════════════════
 *
 * VERIFIED against the installed .d.ts: `SendAssetsBody` is
 *
 *     { share, chain, to, token, amount, rpcUrl, nonce?, metadataStr?,
 *       sponsorGas?, presignature?, presignatureId? }
 *
 * — no reference, no idempotency key. Kora answers 409 on a repeated
 * reference; Tatum will happily send twice. So the guard lives here, and
 * without it no retry anywhere in this module is safe.
 *
 * The rule the whole table exists to enforce: AN UNANSWERED REQUEST IS NOT
 * A FAILED ONE. A send that times out may have reached the chain, so the
 * reference stays claimed and a retry resolves against it rather than
 * firing again.
 */

import { SmartWalletError } from '../core/errors';
import type { ChainKey, SendResult } from '../core/types';

export type ClaimState =
    /** Nobody has used this reference. Proceed. */
    | 'claimed'
    /** A send is in flight. Do NOT send; it may already be on chain. */
    | 'in_flight'
    /** Already sent. Return the first result instead of sending again. */
    | 'done';

export interface ClaimRecord {
    reference: string;
    chain: ChainKey;
    state: Exclude<ClaimState, 'claimed'>;
    result: SendResult | null;
    claimedAt: Date;
    settledAt: Date | null;
}

export interface IdempotencyPort {
    /**
     * Must be an atomic insert-if-absent — a unique constraint on
     * `reference`, not a read-then-write. Two workers racing the same
     * reference is exactly the case this exists for, and a check followed
     * by an insert loses that race.
     *
     * Returns the existing record when the reference is taken.
     */
    claim(record: ClaimRecord): Promise<ClaimRecord | null>;
    get(reference: string): Promise<ClaimRecord | null>;
    settle(reference: string, result: SendResult): Promise<void>;
    release(reference: string): Promise<void>;
}

export function memoryIdempotencyPort(): IdempotencyPort & { size(): number } {
    const rows = new Map<string, ClaimRecord>();
    return {
        async claim(record) {
            const existing = rows.get(record.reference);
            if (existing) return existing;
            rows.set(record.reference, record);
            return null;
        },
        async get(reference) { return rows.get(reference) ?? null; },
        async settle(reference, result) {
            const r = rows.get(reference);
            if (!r) throw new SmartWalletError('INVALID_REQUEST', 'Settling an unclaimed reference.', { reference });
            r.state = 'done';
            r.result = result;
            r.settledAt = new Date();
        },
        async release(reference) { rows.delete(reference); },
        size: () => rows.size,
    };
}

export interface Idempotency {
    claim(reference: string, chain: ChainKey): Promise<
        | { state: 'claimed' }
        | { state: 'in_flight' }
        | { state: 'done'; result: SendResult }
    >;
    settle(reference: string, result: SendResult): Promise<void>;
    /** ONLY for a send that failed before submission. See the note below. */
    release(reference: string): Promise<void>;
    lookup(reference: string): Promise<ClaimRecord | null>;
}

export function idempotency(port: IdempotencyPort): Idempotency {
    return {
        async claim(reference, chain) {
            if (!reference) {
                throw new SmartWalletError('INVALID_REQUEST', 'A reference is required to send.');
            }
            const existing = await port.claim({
                reference, chain, state: 'in_flight', result: null,
                claimedAt: new Date(), settledAt: null,
            });

            if (!existing) return { state: 'claimed' };

            if (existing.state === 'done' && existing.result) {
                return { state: 'done', result: existing.result };
            }

            // In flight, or done without a stored result — which should not
            // happen, and if it does, the safe reading is "something is out
            // there" rather than "go ahead".
            return { state: 'in_flight' };
        },

        async settle(reference, result) {
            await port.settle(reference, result);
        },

        /**
         * ⚠️ Call this ONLY when the send provably never left: a validation
         * error, an unsupported chain, a missing share. Anything the SDK
         * rejected before a request went out.
         *
         * NEVER after a network failure or a timeout. Releasing there frees
         * the reference for a retry that becomes a second transfer of the
         * same money — the single worst outcome available in this module.
         * `mayHaveExecuted()` in core/errors.ts is the check.
         */
        async release(reference) {
            await port.release(reference);
        },

        async lookup(reference) {
            return port.get(reference);
        },
    };
}
