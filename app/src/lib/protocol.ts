/**
 * The offer flow, shared by the web app and the local end-to-end run.
 *
 * Everything needed to resume an offer is read from the chain. The Zcash key material stays in the
 * local helper and derives from its seed.
 */
import { parseEventLogs, type Address, type Hex, type PublicClient, type WalletClient } from 'viem';
import type { Fhe } from './fhe.ts';
import type { Helper, OfferRef, Points } from './helper.ts';
import { mockUSDAbi } from './mockusd.abi.ts';
import { stillwaterAbi } from './stillwater.abi.ts';

export const SAVER = 0;
export const BUYER = 1;
export const STATES = [
  'None', 'Offered', 'Accepted', 'Answered', 'Picked', 'Active',
  'Exercised', 'Expired', 'Cancelled', 'Disputed', 'Settled', 'Closed',
] as const;
export type State = (typeof STATES)[number];

export type Terms = {
  zecAmount: bigint;
  price: bigint;
  fee: bigint;
  bond: bigint;
  expiry: bigint;
  zcashBirthday: number;
};

export type Session = {
  publicClient: PublicClient;
  wallet: WalletClient;
  account: Address;
  contract: Address;
  token: Address;
  fhe: Fhe;
  helper: Helper;
  /** Which of the other side's candidates to seal. Random unless a test forces the unlucky case. */
  choose?: () => number;
};

type Side = {
  who: Address;
  bondHeld: boolean;
  sealedIndex: number;
  sealedOpen: boolean;
  postedBlock: bigint;
  candidatesRoot: Hex;
  card: Hex;
};

export type Offer = {
  id: bigint;
  state: State;
  deadline: bigint;
  terms: Terms;
  dispute: { resume: State; accused: number; index: number; deadline: bigint };
  sides: [Side, Side];
};

type Candidates = { points: readonly bigint[]; commitments: readonly Hex[] };

const word = (v: bigint): Hex => `0x${v.toString(16).padStart(64, '0')}`;
const point = (c: Candidates, i: number): [Hex, Hex] => [word(c.points[2 * i]), word(c.points[2 * i + 1])];
/** The seven of eight candidates that are opened to the other side. */
const opened = (sealed: number) => [0, 1, 2, 3, 4, 5, 6, 7].filter((i) => i !== sealed);
const randomIndex = () => crypto.getRandomValues(new Uint8Array(1))[0] % 8;

export async function readOffer(s: Session, id: bigint): Promise<Offer> {
  const [o, saver, buyer] = await s.publicClient.readContract({
    address: s.contract,
    abi: stillwaterAbi,
    functionName: 'getOffer',
    args: [id],
  });
  return {
    id,
    state: STATES[o.state],
    deadline: o.deadline,
    terms: o.terms,
    dispute: { ...o.dispute, resume: STATES[o.dispute.resume] },
    sides: [saver, buyer] as [Side, Side],
  };
}

export async function offerCount(s: Session): Promise<bigint> {
  return s.publicClient.readContract({ address: s.contract, abi: stillwaterAbi, functionName: 'offerCount' });
}

/** This wallet's offers, however old, followed by the newest of everyone else's. Newest first. */
export async function listOffers(s: Session, newest = 10): Promise<Offer[]> {
  const [count, own] = await Promise.all([
    offerCount(s),
    s.publicClient.readContract({
      address: s.contract, abi: stillwaterAbi, functionName: 'offersOf', args: [s.account],
    }),
  ]);
  const mine = [...own].reverse();
  const recent: bigint[] = [];
  for (let id = count; id > 0n && recent.length < newest; id--) {
    if (!mine.includes(id)) recent.push(id);
  }
  return Promise.all([...mine, ...recent].map((id) => readOffer(s, id)));
}

/** Which side of `offer` this wallet is, if either. */
export function roleIn(s: Session, offer: Offer): number | undefined {
  const me = s.account.toLowerCase();
  if (offer.sides[SAVER].who.toLowerCase() === me) return SAVER;
  if (offer.sides[BUYER].who.toLowerCase() === me) return BUYER;
  return undefined;
}

async function send(s: Session, functionName: string, args: unknown[], contract = s.contract, abi: unknown = stillwaterAbi) {
  // Simulating first turns a revert into a readable error before the wallet is asked to sign.
  const { request } = await s.publicClient.simulateContract({
    account: s.wallet.account ?? s.account,
    address: contract,
    abi: abi as typeof stillwaterAbi,
    functionName: functionName as 'settle',
    args: args as [bigint],
  });
  const hash = await s.wallet.writeContract(request);
  const receipt = await s.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${functionName} reverted: ${hash}`);
  return receipt;
}

const approve = (s: Session, amount: bigint) => send(s, 'approve', [s.contract, amount], s.token, mockUSDAbi);

async function ref(s: Session, offer: Offer, role: number, me?: Hex, peer?: Hex): Promise<OfferRef> {
  return {
    me: me ?? offer.sides[role].card,
    peer: peer ?? offer.sides[1 - role].card,
    ctx: { chainId: await s.publicClient.getChainId(), contract: s.contract, offerId: Number(offer.id) },
  };
}

/** The candidates and proofs a side posted, from the event of the block that carried them. */
async function postedBy(s: Session, offer: Offer, role: number) {
  const block = offer.sides[role].postedBlock;
  const events = await s.publicClient.getContractEvents({
    address: s.contract,
    abi: stillwaterAbi,
    eventName: role === BUYER ? 'Accepted' : 'Responded',
    args: { id: offer.id },
    fromBlock: block,
    toBlock: block,
  });
  const args = events[0]?.args as { candidates?: Candidates; proofs?: Hex } | undefined;
  if (!args?.candidates || !args.proofs) throw new Error('Candidate event not found');
  return { candidates: args.candidates, proofs: args.proofs };
}

/** Refuses to go further unless the other side's points, proofs and commitments are sound. */
async function checkPosted(s: Session, offer: Offer, role: number, me?: Hex) {
  const peerRole = 1 - role;
  const { candidates, proofs } = await postedBy(s, offer, peerRole);
  await s.helper.checkCandidates({
    ...(await ref(s, offer, role, me)),
    peerRole,
    poster: offer.sides[peerRole].who,
    points: candidates.points.map(word),
    commitments: [...candidates.commitments],
    proofs,
  });
  return candidates;
}

/** This side's eight candidates, encrypted for the contract. */
async function makeCandidates(s: Session, req: OfferRef, role: number) {
  const posted = await s.helper.candidates({ ...req, role, poster: s.account });
  const encrypted = await s.fhe.encrypt(posted.values.map(BigInt), s.contract, s.account);
  return {
    candidates: { points: posted.points.map(BigInt), commitments: posted.commitments },
    proofs: posted.proofs,
    ...encrypted,
  };
}

// ------------------------------------------------------------------ the flow

export async function createOffer(s: Session, terms: Terms): Promise<bigint> {
  const card = await s.helper.newCard();
  await approve(s, terms.bond);
  const receipt = await send(s, 'offer', [terms, card]);
  const [created] = parseEventLogs({ abi: stillwaterAbi, eventName: 'OfferCreated', logs: receipt.logs });
  return created.args.id;
}

/** About 15 days of Zcash blocks. */
const OLDEST_BIRTHDAY = 17_280;

export async function acceptOffer(s: Session, id: bigint) {
  const offer = await readOffer(s, id);
  // The saver sets the height to scan from. Far in the past it costs hours; in the future it hides deposits.
  const { tip } = await s.helper.info();
  const birthday = offer.terms.zcashBirthday;
  if (birthday > tip + 2 || birthday < tip - OLDEST_BIRTHDAY) {
    throw new Error(`This offer scans Zcash from block ${birthday}, but the chain is at ${tip}. Do not accept it`);
  }
  const card = await s.helper.newCard();
  const posted = await makeCandidates(s, await ref(s, offer, BUYER, card, offer.sides[SAVER].card), BUYER);
  await approve(s, offer.terms.fee + offer.terms.bond);
  await send(s, 'accept', [id, card, posted.candidates, posted.proofs, posted.handles, posted.inputProof]);
}

/**
 * Disputes a wrong opened half at once. Returns the wrong indexes, or `undefined` if the check could not run
 * yet (decryption permissions can take a moment to reach Zama's gateway); the caller can run it again.
 */
async function checkAndDispute(s: Session, id: bigint): Promise<number[] | undefined> {
  let bad: number[];
  try {
    bad = await verifyOpened(s, id);
  } catch {
    return undefined;
  }
  if (bad.length) await dispute(s, id, bad[0]);
  return bad;
}

/**
 * Saver: check the buyer's candidates, post their own, seal one of the buyer's at random, then check the seven
 * that opened. A wrong one must be disputed now, before the buyer can walk away from the offer.
 */
export async function respond(s: Session, id: bigint) {
  const offer = await readOffer(s, id);
  await checkPosted(s, offer, SAVER);
  const posted = await makeCandidates(s, await ref(s, offer, SAVER), SAVER);
  await send(s, 'respond', [
    id, posted.candidates, posted.proofs, posted.handles, posted.inputProof, (s.choose ?? randomIndex)(),
  ]);
  return checkAndDispute(s, id);
}

/** Buyer: check the saver's candidates, seal one of them at random, and check the seven that opened. */
export async function pick(s: Session, id: bigint) {
  const offer = await readOffer(s, id);
  await checkPosted(s, offer, BUYER);
  await send(s, 'pick', [id, (s.choose ?? randomIndex)()]);
  return checkAndDispute(s, id);
}

async function handleOf(s: Session, id: bigint, role: number, index: number): Promise<Hex> {
  return s.publicClient.readContract({
    address: s.contract,
    abi: stillwaterAbi,
    functionName: 'halfHandle',
    args: [id, role, index],
  });
}

/**
 * Decrypts the seven candidates the other side had to open and checks each against its point.
 * Returns the indexes that are wrong; any of them is grounds for a dispute.
 */
export async function verifyOpened(s: Session, id: bigint): Promise<number[]> {
  const offer = await readOffer(s, id);
  const role = roleIn(s, offer);
  if (role === undefined) throw new Error('Not your offer');
  const peerRole = 1 - role;
  const candidates = await checkPosted(s, offer, role);
  const indexes = opened(offer.sides[peerRole].sealedIndex);
  const handles = await Promise.all(indexes.map((i) => handleOf(s, id, peerRole, i)));
  const values = await s.fhe.decrypt(handles, s.contract, s.account);
  const req = await ref(s, offer, role);
  const bad: number[] = [];
  for (let k = 0; k < indexes.length; k++) {
    const index = indexes[k];
    const { honest } = await s.helper.checkHalf({
      ...req, peerRole, index, value: word(values[k]), point: point(candidates, index),
    });
    if (!honest) bad.push(index);
  }
  return bad;
}

/** The two points that form the joint address, once both sides have picked. */
async function sealedPoints(s: Session, offer: Offer): Promise<Points> {
  const saver = (await postedBy(s, offer, SAVER)).candidates;
  const buyer = (await postedBy(s, offer, BUYER)).candidates;
  return {
    saverPoint: point(saver, offer.sides[SAVER].sealedIndex),
    buyerPoint: point(buyer, offer.sides[BUYER].sealedIndex),
    fromHeight: offer.terms.zcashBirthday,
  };
}

async function mine(s: Session, id: bigint) {
  const offer = await readOffer(s, id);
  const role = roleIn(s, offer);
  if (role === undefined) throw new Error('Not your offer');
  return { offer, role };
}

/** The Zcash address the saver funds. Both sides derive it independently. */
export async function jointAddress(s: Session, id: bigint): Promise<string> {
  const { offer, role } = await mine(s, id);
  await checkPosted(s, offer, role);
  const { address } = await s.helper.address({ ...(await ref(s, offer, role)), ...(await sealedPoints(s, offer)) });
  return address;
}

/** Unspent ZEC at the joint address. */
export async function deposit(s: Session, id: bigint) {
  const { offer, role } = await mine(s, id);
  return s.helper.deposit({ ...(await ref(s, offer, role)), ...(await sealedPoints(s, offer)) });
}

export async function confirm(s: Session, id: bigint, minConfirmations: number) {
  const offer = await readOffer(s, id);
  const seen = await deposit(s, id);
  if (BigInt(seen.zatoshis) < offer.terms.zecAmount) {
    throw new Error(
      `The largest payment to the joint address is ${seen.zatoshis} zatoshis; one of ${offer.terms.zecAmount} is needed`,
    );
  }
  if (seen.confirmations < minConfirmations) {
    throw new Error(`Deposit has ${seen.confirmations} of ${minConfirmations} confirmations`);
  }
  await send(s, 'confirm', [id]);
}

export async function exercise(s: Session, id: bigint) {
  const offer = await readOffer(s, id);
  await approve(s, offer.terms.price);
  await send(s, 'exercise', [id]);
}

export const cancel = (s: Session, id: bigint) => send(s, 'cancel', [id]);
export const expire = (s: Session, id: bigint) => send(s, 'expire', [id]);
export const settle = (s: Session, id: bigint) => send(s, 'settle', [id]);
export const abort = (s: Session, id: bigint) => send(s, 'abort', [id]);
export const withdrawOffer = (s: Session, id: bigint) => send(s, 'withdrawOffer', [id]);
export const lapse = (s: Session, id: bigint) => send(s, 'lapse', [id]);
export const withdraw = (s: Session) => send(s, 'withdraw', []);
export const mintTestDollars = (s: Session, amount: bigint) =>
  send(s, 'mint', [s.account, amount], s.token, mockUSDAbi);

/** After the other side's sealed half has opened to this wallet: move the ZEC to `to`. */
export async function sweep(s: Session, id: bigint, to: string) {
  const { offer, role } = await mine(s, id);
  const peerRole = 1 - role;
  const handle = await handleOf(s, id, peerRole, offer.sides[peerRole].sealedIndex);
  const [value] = await s.fhe.decrypt([handle], s.contract, s.account);
  return s.helper.sweep({
    ...(await ref(s, offer, role)),
    ...(await sealedPoints(s, offer)),
    role,
    myIndex: offer.sides[role].sealedIndex,
    peerIndex: offer.sides[peerRole].sealedIndex,
    peerValue: word(value),
    to,
  });
}

/** Is the other side's sealed half, now opened to this wallet, the right one? */
export async function sealedIsHonest(s: Session, id: bigint): Promise<boolean> {
  const { offer, role } = await mine(s, id);
  const peerRole = 1 - role;
  const index = offer.sides[peerRole].sealedIndex;
  const { candidates } = await postedBy(s, offer, peerRole);
  const [value] = await s.fhe.decrypt([await handleOf(s, id, peerRole, index)], s.contract, s.account);
  const { honest } = await s.helper.checkHalf({
    ...(await ref(s, offer, role)), peerRole, index, value: word(value), point: point(candidates, index),
  });
  return honest;
}

/** Ask the KMS to decrypt one of the other side's halves publicly. */
export const dispute = (s: Session, id: bigint, index: number) => send(s, 'dispute', [id, index]);

/** Finish a dispute this wallet is party to: submit the signed decryption and the agreed mask. */
export async function resolve(s: Session, id: bigint) {
  const { offer, role } = await mine(s, id);
  const { accused, index } = offer.dispute;
  const { candidates } = await postedBy(s, offer, accused);
  const { value, proof } = await s.fhe.decryptPublic(await handleOf(s, id, accused, index));
  // Both sides can derive the mask; the accused computes it as the disputer would.
  const { mask } = await s.helper.checkHalf({
    ...(await ref(s, offer, role)),
    peerRole: accused,
    index,
    value: word(value),
    point: point(candidates, index),
  });
  await send(s, 'resolve', [id, value, proof, candidates, BigInt(mask)]);
}
