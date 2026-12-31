// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {FHE, euint256, externalEuint256} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {MockUSD} from "./MockUSD.sol";
import {PallasCheck} from "./PallasCheck.sol";

/// Stillwater: a saver is paid a fee for offering shielded ZEC for sale at a set price.
///
/// The ZEC sits at a Zcash address whose spend key is split between saver and buyer. This contract never sees a
/// Zcash key or touches ZEC. It escrows dollars and holds each side's key half FHE-encrypted and masked, and it
/// decides which single half is opened to whom.
contract Stillwater is ZamaBscConfig {
    uint256 public constant K = 8;
    uint256 private constant CARD = 65;
    uint8 public constant SAVER = 0;
    uint8 public constant BUYER = 1;

    enum State {
        None,
        Offered,
        Accepted,
        Answered,
        Picked,
        Active,
        Exercised,
        Expired,
        Cancelled,
        Disputed,
        Settled,
        Closed
    }

    struct Terms {
        uint64 zecAmount; // zatoshis
        uint64 price; // token units, paid on exercise
        uint64 fee; // token units, paid for the offer
        uint64 bond; // token units, posted by each side
        uint64 expiry; // unix seconds
        uint32 zcashBirthday; // Zcash height to scan from
    }

    /// One side's 8 candidate halves: affine points and commitments to their masks.
    struct Candidates {
        uint256[16] points;
        bytes32[8] commitments;
    }

    struct Side {
        address who;
        bool bondHeld;
        uint8 sealedIndex; // which of this side's candidates stays sealed
        bool sealedOpen; // the sealed half has been opened to the other side, for good
        uint64 postedBlock; // block of the event carrying the candidates
        bytes32 candidatesRoot;
        bytes card; // secp256k1 key for the pair's shared secret (33 bytes) and the helper's offer nonce (32)
    }

    struct Dispute {
        State resume;
        uint8 accused;
        uint8 index;
        uint64 deadline;
    }

    struct Offer {
        State state;
        uint64 deadline;
        bool feeHeld;
        bool priceHeld;
        Terms terms;
        Dispute dispute;
    }

    MockUSD public immutable token;
    uint64 public immutable stepWindow;
    uint64 public immutable fundWindow;
    uint64 public immutable disputeWindow;
    uint64 public immutable resolveWindow;

    uint256 public offerCount;
    mapping(uint256 => Offer) private offers;
    mapping(uint256 => Side[2]) private sides;
    mapping(uint256 => mapping(uint8 => euint256[8])) private halves;
    mapping(address => uint256) public credit;
    mapping(address => uint256[]) private joined;

    event OfferCreated(uint256 indexed id, address indexed saver, Terms terms, bytes card);
    event Accepted(uint256 indexed id, address indexed buyer, bytes card, Candidates candidates, bytes proofs);
    event Responded(uint256 indexed id, Candidates candidates, bytes proofs, uint8 buyerSealed);
    event Picked(uint256 indexed id, uint8 saverSealed);
    event Confirmed(uint256 indexed id);
    event Cancelled(uint256 indexed id);
    event Exercised(uint256 indexed id);
    event Expired(uint256 indexed id);
    event Disputed(uint256 indexed id, uint8 accused, uint8 index, euint256 handle);
    event Resolved(uint256 indexed id, bool cheated);
    event Lapsed(uint256 indexed id);
    event Settled(uint256 indexed id);
    event Closed(uint256 indexed id);

    error WrongState(State state);
    error NotYourCall();
    error TooEarly();
    error TooLate();
    error BadTerms();
    error BadCandidate();
    error BadMask();
    error NoBond();

    constructor(MockUSD token_, uint64 step, uint64 fund, uint64 disputeFor, uint64 resolveFor) {
        token = token_;
        stepWindow = step;
        fundWindow = fund;
        disputeWindow = disputeFor;
        resolveWindow = resolveFor;
    }

    // ---------------------------------------------------------------- opening

    function offer(Terms calldata terms, bytes calldata card) external returns (uint256 id) {
        if (terms.zecAmount == 0 || terms.price == 0 || terms.bond == 0 || card.length != CARD) revert BadTerms();
        if (terms.expiry <= block.timestamp + 2 * uint256(stepWindow) + fundWindow) revert BadTerms();
        id = ++offerCount;
        Offer storage o = offers[id];
        o.state = State.Offered;
        o.terms = terms;
        Side storage s = sides[id][SAVER];
        s.who = msg.sender;
        s.bondHeld = true;
        s.card = card;
        joined[msg.sender].push(id);
        _take(terms.bond);
        emit OfferCreated(id, msg.sender, terms, card);
    }

    function withdrawOffer(uint256 id) external {
        _require(id, State.Offered);
        _only(id, SAVER);
        _close(id);
    }

    function accept(
        uint256 id,
        bytes calldata card,
        Candidates calldata candidates,
        bytes calldata proofs,
        externalEuint256[8] calldata encrypted,
        bytes calldata inputProof
    ) external {
        Offer storage o = _require(id, State.Offered);
        if (msg.sender == sides[id][SAVER].who || card.length != CARD) revert NotYourCall();
        if (o.terms.expiry <= block.timestamp + 2 * uint256(stepWindow) + fundWindow) revert TooLate();
        Side storage b = sides[id][BUYER];
        b.who = msg.sender;
        b.bondHeld = true;
        b.card = card;
        joined[msg.sender].push(id);
        o.state = State.Accepted;
        o.feeHeld = true;
        o.deadline = uint64(block.timestamp) + stepWindow;
        _take(uint256(o.terms.fee) + o.terms.bond);
        _post(id, BUYER, candidates, encrypted, inputProof);
        emit Accepted(id, msg.sender, card, candidates, proofs);
    }

    /// The saver posts their candidates and seals one of the buyer's. The other 7 open to the saver.
    function respond(
        uint256 id,
        Candidates calldata candidates,
        bytes calldata proofs,
        externalEuint256[8] calldata encrypted,
        bytes calldata inputProof,
        uint8 buyerSealed
    ) external {
        Offer storage o = _require(id, State.Accepted);
        _only(id, SAVER);
        if (block.timestamp > o.deadline) revert TooLate();
        o.state = State.Answered;
        o.deadline = uint64(block.timestamp) + stepWindow;
        _post(id, SAVER, candidates, encrypted, inputProof);
        _openOthers(id, BUYER, buyerSealed, sides[id][SAVER].who);
        emit Responded(id, candidates, proofs, buyerSealed);
    }

    /// The buyer seals one of the saver's candidates. The joint address is now fixed.
    function pick(uint256 id, uint8 saverSealed) external {
        Offer storage o = _require(id, State.Answered);
        _only(id, BUYER);
        if (block.timestamp > o.deadline) revert TooLate();
        uint64 deadline = uint64(block.timestamp) + fundWindow;
        if (deadline >= o.terms.expiry) revert TooLate();
        o.state = State.Picked;
        o.deadline = deadline;
        _openOthers(id, SAVER, saverSealed, msg.sender);
        emit Picked(id, saverSealed);
    }

    /// Nothing is funded yet, so a stalled step refunds everyone.
    function abort(uint256 id) external {
        Offer storage o = offers[id];
        if (o.state != State.Accepted && o.state != State.Answered) revert WrongState(o.state);
        if (msg.sender != sides[id][SAVER].who && msg.sender != sides[id][BUYER].who) revert NotYourCall();
        if (block.timestamp <= o.deadline) revert TooEarly();
        _close(id);
    }

    // ---------------------------------------------------------------- funded

    /// The buyer has seen the ZEC at the joint address. The fee goes to the saver.
    function confirm(uint256 id) external {
        Offer storage o = _require(id, State.Picked);
        _only(id, BUYER);
        // A dispute that resolved late can leave the step open past the date; no fee for a dead option.
        if (block.timestamp > o.deadline || block.timestamp >= o.terms.expiry) revert TooLate();
        o.state = State.Active;
        o.feeHeld = false;
        credit[sides[id][SAVER].who] += o.terms.fee;
        emit Confirmed(id);
    }

    /// The buyer never confirmed. The fee goes back and the buyer's sealed half opens to the saver.
    function cancel(uint256 id) external {
        Offer storage o = _require(id, State.Picked);
        _only(id, SAVER);
        if (block.timestamp <= o.deadline) revert TooEarly();
        o.state = State.Cancelled;
        o.deadline = uint64(block.timestamp) + disputeWindow;
        o.feeHeld = false;
        credit[sides[id][BUYER].who] += o.terms.fee;
        _openSealed(id, BUYER, sides[id][SAVER].who);
        emit Cancelled(id);
    }

    /// The buyer pays the price and the saver's sealed half opens to them.
    function exercise(uint256 id) external {
        Offer storage o = _require(id, State.Active);
        _only(id, BUYER);
        if (block.timestamp >= o.terms.expiry) revert TooLate();
        o.state = State.Exercised;
        o.deadline = uint64(block.timestamp) + disputeWindow;
        o.priceHeld = true;
        _take(o.terms.price);
        _openSealed(id, SAVER, msg.sender);
        emit Exercised(id);
    }

    /// The date passed without a purchase: the buyer's sealed half opens to the saver.
    function expire(uint256 id) external {
        Offer storage o = _require(id, State.Active);
        if (block.timestamp < o.terms.expiry) revert TooEarly();
        o.state = State.Expired;
        o.deadline = uint64(block.timestamp) + disputeWindow;
        _openSealed(id, BUYER, sides[id][SAVER].who);
        emit Expired(id);
    }

    function settle(uint256 id) external {
        Offer storage o = offers[id];
        State s = o.state;
        if (s != State.Exercised && s != State.Expired && s != State.Cancelled) revert WrongState(s);
        if (block.timestamp <= o.deadline) revert TooEarly();
        o.state = State.Settled;
        if (o.priceHeld) {
            o.priceHeld = false;
            credit[sides[id][SAVER].who] += o.terms.price;
        }
        _returnBonds(id);
        emit Settled(id);
    }

    // ---------------------------------------------------------------- disputes

    /// Asks the KMS to decrypt one of the other side's halves publicly. Allowed for the 7 opened candidates
    /// before the deposit is confirmed, and for the sealed half once it has opened to the caller.
    ///
    /// The saver must be able to do this already in `Answered`: the buyer sees there which candidate was sealed,
    /// and could otherwise walk away from a bad one at no cost and try again.
    function dispute(uint256 id, uint8 index) external {
        Offer storage o = offers[id];
        uint8 me = _roleOf(id, msg.sender);
        uint8 accused = 1 - me;
        if (!sides[id][me].bondHeld) revert NoBond();
        if (index >= K) revert BadCandidate();
        bool isSealed = index == sides[id][accused].sealedIndex;
        State s = o.state;
        if (s == State.Picked || (s == State.Answered && accused == BUYER)) {
            if (isSealed) revert BadCandidate();
        } else if (s == State.Exercised || s == State.Expired || s == State.Cancelled) {
            // Exercise opens the saver's half; expiry and cancel open the buyer's.
            if (accused != (s == State.Exercised ? SAVER : BUYER)) revert NotYourCall();
            if (!isSealed) revert BadCandidate();
            if (block.timestamp > o.deadline) revert TooLate();
        } else {
            revert WrongState(s);
        }
        o.state = State.Disputed;
        o.dispute = Dispute(s, accused, index, uint64(block.timestamp) + resolveWindow);
        euint256 handle = halves[id][accused][index];
        FHE.makePubliclyDecryptable(handle);
        emit Disputed(id, accused, index, handle);
    }

    /// Anyone may finish a dispute with the KMS-signed decryption and the mask. The half is `value - mask`.
    function resolve(
        uint256 id,
        uint256 value,
        bytes calldata decryptionProof,
        Candidates calldata candidates,
        uint256 mask
    ) external {
        Offer storage o = _require(id, State.Disputed);
        Dispute memory d = o.dispute;
        Side storage accused = sides[id][d.accused];
        if (keccak256(abi.encode(candidates)) != accused.candidatesRoot) revert BadCandidate();
        if (keccak256(abi.encode(mask)) != candidates.commitments[d.index]) revert BadMask();

        bytes32[] memory handles = new bytes32[](1);
        handles[0] = euint256.unwrap(halves[id][d.accused][d.index]);
        FHE.checkSignatures(handles, abi.encode(value), decryptionProof);

        uint256 q = PallasCheck.Q;
        uint256 half = addmod(value % q, q - (mask % q), q);
        uint256 at = 2 * uint256(d.index);
        bool cheated = !PallasCheck.isMulBase(half, candidates.points[at], candidates.points[at + 1]);
        emit Resolved(id, cheated);

        if (!cheated) {
            _forfeit(id, 1 - d.accused, d.accused);
            _resume(o, d, 0); // the disputer lost their bond, so there is nothing left to wait for
            return;
        }
        _forfeit(id, d.accused, 1 - d.accused);
        // A buyer caught before funding was confirmed must not be able to strand a deposit already made.
        if (d.resume == State.Picked && d.accused == BUYER) _openSealed(id, BUYER, sides[id][SAVER].who);
        _close(id);
    }

    /// No decryption arrived in time: the dispute counts for nothing and can be raised again.
    function lapse(uint256 id) external {
        Offer storage o = _require(id, State.Disputed);
        if (block.timestamp <= o.dispute.deadline) revert TooEarly();
        emit Lapsed(id);
        _resume(o, o.dispute, uint64(block.timestamp) + disputeWindow);
    }

    // ---------------------------------------------------------------- money

    function withdraw() external {
        uint256 amount = credit[msg.sender];
        credit[msg.sender] = 0;
        token.transfer(msg.sender, amount);
    }

    // ---------------------------------------------------------------- views

    function getOffer(uint256 id) external view returns (Offer memory, Side memory saver, Side memory buyer) {
        return (offers[id], sides[id][SAVER], sides[id][BUYER]);
    }

    /// Every offer `who` opened or accepted.
    function offersOf(address who) external view returns (uint256[] memory) {
        return joined[who];
    }

    function halfHandle(uint256 id, uint8 role, uint8 index) external view returns (euint256) {
        return halves[id][role][index];
    }

    // ---------------------------------------------------------------- internals

    function _post(
        uint256 id,
        uint8 role,
        Candidates calldata candidates,
        externalEuint256[8] calldata encrypted,
        bytes calldata inputProof
    ) private {
        Side storage side = sides[id][role];
        side.candidatesRoot = keccak256(abi.encode(candidates));
        side.postedBlock = uint64(block.number);
        for (uint256 i; i < K; ++i) {
            euint256 h = FHE.fromExternal(encrypted[i], inputProof);
            FHE.allowThis(h);
            halves[id][role][i] = h;
        }
    }

    function _openOthers(uint256 id, uint8 role, uint8 sealedIndex, address to) private {
        if (sealedIndex >= K) revert BadCandidate();
        sides[id][role].sealedIndex = sealedIndex;
        for (uint8 i; i < K; ++i) {
            if (i != sealedIndex) FHE.allow(halves[id][role][i], to);
        }
    }

    function _openSealed(uint256 id, uint8 role, address to) private {
        sides[id][role].sealedOpen = true;
        FHE.allow(halves[id][role][sides[id][role].sealedIndex], to);
    }

    function _resume(Offer storage o, Dispute memory d, uint64 newWindow) private {
        o.state = d.resume;
        if (d.resume == State.Picked || d.resume == State.Answered) {
            // Give the honest side a fresh step to act in.
            uint64 extended = uint64(block.timestamp) + stepWindow;
            if (extended > o.deadline) o.deadline = extended;
        } else {
            o.deadline = newWindow;
        }
    }

    function _forfeit(uint256 id, uint8 from, uint8 to) private {
        Side storage loser = sides[id][from];
        if (!loser.bondHeld) return;
        loser.bondHeld = false;
        credit[sides[id][to].who] += offers[id].terms.bond;
    }

    function _returnBonds(uint256 id) private {
        for (uint8 r; r < 2; ++r) {
            Side storage side = sides[id][r];
            if (side.bondHeld) {
                side.bondHeld = false;
                credit[side.who] += offers[id].terms.bond;
            }
        }
    }

    /// Ends an offer: held fee and price go back to the buyer, held bonds to their owners.
    function _close(uint256 id) private {
        Offer storage o = offers[id];
        o.state = State.Closed;
        address buyer = sides[id][BUYER].who;
        if (o.feeHeld) {
            o.feeHeld = false;
            credit[buyer] += o.terms.fee;
        }
        if (o.priceHeld) {
            o.priceHeld = false;
            credit[buyer] += o.terms.price;
        }
        _returnBonds(id);
        emit Closed(id);
    }

    function _take(uint256 amount) private {
        token.transferFrom(msg.sender, address(this), amount);
    }

    function _require(uint256 id, State s) private view returns (Offer storage o) {
        o = offers[id];
        if (o.state != s) revert WrongState(o.state);
    }

    function _only(uint256 id, uint8 role) private view {
        if (msg.sender != sides[id][role].who) revert NotYourCall();
    }

    function _roleOf(uint256 id, address who) private view returns (uint8) {
        if (who == sides[id][SAVER].who) return SAVER;
        if (who == sides[id][BUYER].who) return BUYER;
        revert NotYourCall();
    }
}
