import { useState } from 'react';
import * as flow from './lib/protocol.ts';
import { dollars, short, until, zec } from './format.ts';

type Props = {
  offer: flow.Offer;
  session: flow.Session;
  now: bigint;
  local: boolean;
  busy: boolean;
  /** Runs one action, showing its progress and any error. */
  run: (label: string, action: () => Promise<string | void>) => void;
  fund?: (address: string, zatoshis: bigint) => Promise<string>;
  zecDestination: () => Promise<string>;
};

type Seen = {
  opened?: number[]; // wrong indexes among the other side's opened halves
  address?: string;
  deposit?: { zatoshis: number; confirmations: number };
  sealedBad?: boolean;
};

const HEADLINE: Record<flow.State, string> = {
  None: '',
  Offered: 'Waiting for a buyer',
  Accepted: 'Buyer is in. The saver posts their halves',
  Answered: 'Halves posted. The buyer picks one of the saver’s',
  Picked: 'Address fixed. The saver funds it, the buyer confirms',
  Active: 'Live: the buyer may buy until the date',
  Exercised: 'Bought. The saver’s half is open to the buyer',
  Expired: 'Expired. The buyer’s half is open to the saver',
  Cancelled: 'Cancelled. The buyer’s half is open to the saver',
  Disputed: 'In dispute: one half is being decrypted publicly',
  Settled: 'Settled',
  Closed: 'Closed',
};

export function OfferCard({ offer, session, now, local, busy, run, fund, zecDestination }: Props) {
  const [seen, setSeen] = useState<Seen>({});
  const { id, state, terms, deadline } = offer;
  const role = flow.roleIn(session, offer);
  const isSaver = role === flow.SAVER;
  const isBuyer = role === flow.BUYER;
  const minConfirmations = local ? 1 : 3;
  const past = now > deadline;
  const verified = seen.opened !== undefined && seen.opened.length === 0;
  const windowOpen = !past;

  const button = (label: string, action: () => Promise<string | void>, disabled = false, quiet = false) => (
    <button key={label} className={quiet ? 'quiet' : ''} disabled={busy || disabled} onClick={() => run(label, action)}>
      {label}
    </button>
  );
  const update = (patch: Seen) => setSeen((s) => ({ ...s, ...patch }));

  const verify = () =>
    button('Check their 7 opened halves', async () => {
      const bad = await flow.verifyOpened(session, id);
      update({ opened: bad });
      return bad.length ? `Wrong halves: ${bad.join(', ')}. Dispute one.` : 'All 7 opened halves are correct.';
    });
  const disputeOpened = seen.opened?.length
    ? button(`Dispute candidate ${seen.opened[0]}`, async () => {
        await flow.dispute(session, id, seen.opened![0]);
      })
    : null;
  const sweep = (label: string) =>
    button(label, async () => {
      if (!(await flow.sealedIsHonest(session, id))) {
        update({ sealedBad: true });
        return disputable
          ? 'The half you were given is wrong. Dispute it before the window closes.'
          : 'The half you were given is wrong, so the ZEC cannot be moved with it.';
      }
      const result = await flow.sweep(session, id, await zecDestination());
      return `Swept ${zec(BigInt(result.zatoshis))} ZEC, less the Zcash fee. Transaction ${result.txids.join(', ')}`;
    });
  // Once opened to this wallet the other half stays readable, so sweeping must stay possible in every later state.
  const mayTake = role !== undefined && offer.sides[1 - role].sealedOpen;
  const disputable = state === 'Exercised' || state === 'Expired' || state === 'Cancelled';
  const disputeSealed =
    seen.sealedBad && disputable && windowOpen
      ? button('Dispute their half', async () => {
          await flow.dispute(session, id, offer.sides[1 - role!].sealedIndex);
        })
      : null;
  const settle = button('Settle', async () => void (await flow.settle(session, id)), !past, true);

  let actions: React.ReactNode[] = [];
  let note = '';
  switch (state) {
    case 'Offered':
      if (isSaver) actions = [button('Withdraw offer', async () => void (await flow.withdrawOffer(session, id)), false, true)];
      else {
        note = `You pay ${dollars(terms.fee)} now (returned if the saver never delivers) and post a ${dollars(terms.bond)} bond.`;
        actions = [button('Accept as buyer', async () => void (await flow.acceptOffer(session, id)))];
      }
      break;
    case 'Accepted':
      if (isSaver) {
        actions = [
          button('Check buyer and post my halves', async () => {
            const bad = await flow.respond(session, id);
            if (bad === undefined) return 'Posted. Check their opened halves now, before this step ends.';
            return bad.length ? 'The buyer sent wrong halves. Disputed: resolve it to take their bond.' : 'Posted, and their 7 opened halves are correct.';
          }),
        ];
      }
      if (role !== undefined && past) actions.push(button('Abort', async () => void (await flow.abort(session, id)), false, true));
      break;
    case 'Answered':
      if (isBuyer) {
        actions = [
          button('Check saver and pick', async () => {
            const bad = await flow.pick(session, id);
            if (bad === undefined) return 'Picked. Check their opened halves now.';
            return bad.length ? 'The saver sent wrong halves. Disputed: resolve it to take their bond.' : 'Picked, and their 7 opened halves are correct.';
          }),
        ];
      }
      if (isSaver) {
        note = 'If any of the buyer’s opened halves is wrong, dispute it before this step ends.';
        actions = [verify(), disputeOpened];
      }
      if (role !== undefined && past) actions.push(button('Abort', async () => void (await flow.abort(session, id)), false, true));
      break;
    case 'Picked':
      if (role === undefined) break;
      actions = [verify(), disputeOpened];
      if (isSaver) {
        note = past
          ? 'Too late to fund: do not send ZEC now. Cancel instead.'
          : seen.address
            ? 'Send the offered ZEC to this address in one payment. Neither of you can spend it alone.'
            : 'Check the buyer’s halves before you send any ZEC.';
        actions.push(
          button('Show the joint address', async () => update({ address: await flow.jointAddress(session, id) }), !verified || past),
        );
        if (seen.address && fund) {
          actions.push(
            button(local ? 'Send ZEC (local test wallet)' : 'Send with NoirWallet', async () => {
              const txid = await fund(seen.address!, terms.zecAmount);
              return `Sent. Zcash transaction ${txid}`;
            }, past),
          );
        }
        actions.push(button('Cancel: buyer never confirmed', async () => void (await flow.cancel(session, id)), !past, true));
      } else {
        note = 'Confirm only after you see the ZEC at the address. Confirming releases the fee to the saver.';
        actions.push(
          button('Check the deposit', async () => {
            const deposit = await flow.deposit(session, id);
            update({ deposit });
            return `${zec(BigInt(deposit.zatoshis))} ZEC, ${deposit.confirmations} confirmation(s)`;
          }),
          button(
            'Confirm deposit',
            async () => void (await flow.confirm(session, id, minConfirmations)),
            !verified || past || now >= terms.expiry || BigInt(seen.deposit?.zatoshis ?? 0) < terms.zecAmount,
          ),
        );
      }
      break;
    case 'Active':
      if (isBuyer) actions = [button(`Buy for ${dollars(terms.price)}`, async () => void (await flow.exercise(session, id)), now >= terms.expiry)];
      if (now >= terms.expiry) actions.push(button('Expire', async () => void (await flow.expire(session, id))));
      if (isSaver) note = 'Nothing to do. Your ZEC cannot move without the buyer’s half.';
      break;
    case 'Exercised':
    case 'Expired':
    case 'Cancelled':
      if (mayTake) {
        actions = [sweep(isSaver ? 'Take my ZEC back' : 'Take the ZEC'), disputeSealed];
        note = past
          ? 'The dispute window has passed. The half is still yours to use.'
          : `Take the ZEC now: if the half is wrong, you can only claim their bond ${until(deadline, now)} from now.`;
      } else if (isSaver && state === 'Exercised') {
        note = 'The price is held for you until the dispute window ends.';
      }
      actions.push(settle);
      break;
    case 'Settled':
    case 'Closed':
      if (mayTake) {
        actions = [sweep(isSaver ? 'Take my ZEC back' : 'Take the ZEC')];
        note = 'The other half stays open to you. Take the ZEC if you have not yet.';
      }
      break;
    case 'Disputed':
      if (role !== undefined) actions = [button('Resolve with the KMS proof', async () => void (await flow.resolve(session, id)))];
      if (now > offer.dispute.deadline) actions.push(button('Lapse', async () => void (await flow.lapse(session, id)), false, true));
      note = `Candidate ${offer.dispute.index} of the ${offer.dispute.accused === flow.SAVER ? 'saver' : 'buyer'}.`;
      break;
  }

  const timed: flow.State[] = ['Accepted', 'Answered', 'Picked', 'Exercised', 'Expired', 'Cancelled'];
  return (
    <article className={`offer ${state.toLowerCase()}`}>
      <header>
        <h3>
          #{id.toString()} · {zec(terms.zecAmount)} ZEC for {dollars(terms.price)}
        </h3>
        <span className="state">{state}</span>
      </header>
      <p className="headline">{HEADLINE[state]}</p>
      <dl>
        <div>
          <dt>Fee to the saver</dt>
          <dd>{dollars(terms.fee)}</dd>
        </div>
        <div>
          <dt>Bond, each side</dt>
          <dd>{dollars(terms.bond)}</dd>
        </div>
        <div>
          <dt>Buy before</dt>
          <dd>{until(terms.expiry, now)}</dd>
        </div>
        {timed.includes(state) && (
          <div>
            <dt>This step ends</dt>
            <dd>{until(deadline, now)}</dd>
          </div>
        )}
        <div>
          <dt>Saver</dt>
          <dd>{short(offer.sides[0].who)}{isSaver && ' (you)'}</dd>
        </div>
        <div>
          <dt>Buyer</dt>
          <dd>{/^0x0{40}$/.test(offer.sides[1].who) ? '—' : short(offer.sides[1].who)}{isBuyer && ' (you)'}</dd>
        </div>
      </dl>
      {note && <p className="note">{note}</p>}
      {seen.address && state === 'Picked' && !past && <code className="address">{seen.address}</code>}
      <div className="actions">{actions}</div>
    </article>
  );
}
