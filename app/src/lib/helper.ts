import type { Hex } from 'viem';

/** Client for the local `stillwater-signer serve` process, which holds the Zcash seed. */
export type Helper = ReturnType<typeof helperClient>;

export type OfferRef = {
  me: Hex;
  peer: Hex;
  ctx: { chainId: number; contract: Hex; offerId: number };
};
export type Posted = { points: Hex[]; commitments: Hex[]; proofs: Hex; values: Hex[] };
export type Points = { saverPoint: [Hex, Hex]; buyerPoint: [Hex, Hex]; fromHeight: number };

export function helperClient(url: string, token: string) {
  async function call<T>(path: string, body: unknown = {}): Promise<T> {
    const response = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => {
      const origin = typeof location === 'undefined' ? '' : ` with --origin ${location.origin}`;
      throw new Error(`Cannot reach the helper at ${url}. Start it${origin}, and if your browser asks to let this page reach apps on your device, click Allow.`);
    });
    const reply = (await response.json()) as T & { error?: string };
    if (!response.ok) throw new Error(`Helper: ${reply.error ?? response.status}`);
    return reply;
  }
  return {
    info: () => call<{ network: 'regtest' | 'testnet'; tip: number }>('/info'),
    newCard: () => call<{ card: Hex }>('/new').then((r) => r.card),
    candidates: (req: OfferRef & { role: number; poster: Hex }) => call<Posted>('/candidates', req),
    checkCandidates: (
      req: OfferRef & { peerRole: number; poster: Hex; points: Hex[]; commitments: Hex[]; proofs: Hex },
    ) => call<{ ok: true }>('/check-candidates', req),
    checkHalf: (req: OfferRef & { peerRole: number; index: number; value: Hex; point: [Hex, Hex] }) =>
      call<{ honest: boolean; mask: Hex }>('/check-half', req),
    address: (req: OfferRef & Points) => call<{ address: string }>('/address', req),
    deposit: (req: OfferRef & Points) => call<{ zatoshis: number; confirmations: number }>('/deposit', req),
    sweep: (
      req: OfferRef &
        Points & { role: number; myIndex: number; peerIndex: number; peerValue: Hex; to: string },
    ) => call<{ txids: string[]; zatoshis: number }>('/sweep', req),
    devAddress: (label: string) => call<{ address: string }>('/dev/address', { label }),
    // A demo wallet inside the helper (test chains only). On testnet, say where to start scanning.
    devBalance: (label: string, fromHeight?: number) =>
      call<{ zatoshis: number }>('/dev/balance', { label, fromHeight }),
    devFund: (address: string, amount: number, label?: string, fromHeight?: number) =>
      call<{ txid: string }>('/dev/fund', { address, amount, label, fromHeight }),
  };
}
