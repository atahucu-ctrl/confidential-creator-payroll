// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, euint64, ebool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title Confidential Creator Payroll
/// @notice Brands pay creators on BNB Smart Chain with amounts that stay
///         encrypted on-chain (Zama FHE). The public chain only sees that a
///         payment happened, who the parties are, and a commitment hash.
///         Creators selectively disclose a single payment (or their lifetime
///         total) to an auditor / future sponsor for a rate-card proof,
///         without exposing the rest of their history.
/// @dev Amounts are micro-USD (6 decimals) in euint64 handles.
///      ACL note: FHE.allow() grants are additive and cannot be revoked for a
///      handle, so disclosure is per-payment-snapshot: granting an auditor
///      access to payment #7 never grants access to payment #8 or to the
///      live balance handle (which rotates on every update).
contract ConfidentialCreatorPayroll is ZamaBscConfig {
    struct Payment {
        address brand;
        address creator;
        euint64 amount; // encrypted micro-USD
        bytes32 commitment; // keccak256(creator, brand, nonce, memoHash)
        uint64 timestamp;
        bool disclosedPublic; // creator opted to make this amount publicly decryptable
    }

    Payment[] private _payments;

    /// @dev Encrypted claimable balance per creator. Handle rotates per update.
    mapping(address => euint64) private _balance;
    /// @dev Encrypted lifetime earnings per creator (rate-card proof source).
    mapping(address => euint64) private _lifetimeEarned;
    /// @dev Encrypted lifetime spend per brand.
    mapping(address => euint64) private _lifetimeSpent;
    mapping(address => uint256) public paymentCountOf;
    mapping(address => bool) public lifetimeEarnedPublic;

    event PaymentMade(uint256 indexed paymentId, address indexed brand, address indexed creator, bytes32 commitment);
    event WithdrawalRequested(address indexed creator, uint256 indexed paymentId);
    event PaymentDisclosed(uint256 indexed paymentId, address indexed auditor);
    event PaymentMadePublic(uint256 indexed paymentId, address indexed creator);
    event LifetimeEarnedMadePublic(address indexed creator);

    error ZeroAddress();
    error NotCreator();
    error BatchTooLarge();
    error LengthMismatch();

    uint256 public constant MAX_BATCH = 10;

    /// @notice Pay one creator an encrypted amount.
    /// @param creator Recipient creator wallet.
    /// @param encryptedAmount External encrypted micro-USD amount.
    /// @param inputProof ZK proof binding the ciphertext to msg.sender + this contract.
    /// @param memoHash Hash of the off-chain memo (campaign, deliverable). Never the memo itself.
    function pay(
        address creator,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof,
        bytes32 memoHash
    ) external returns (uint256 paymentId) {
        if (creator == address(0)) revert ZeroAddress();
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        return _pay(creator, amount, memoHash);
    }

    /// @notice Batch payroll: pay up to MAX_BATCH creators in one transaction.
    ///         Each amount is independently encrypted; observers cannot tell
    ///         who got more.
    function payBatch(
        address[] calldata creators,
        externalEuint64[] calldata encryptedAmounts,
        bytes calldata inputProof,
        bytes32 memoHash
    ) external returns (uint256 firstPaymentId) {
        if (creators.length != encryptedAmounts.length) revert LengthMismatch();
        if (creators.length > MAX_BATCH) revert BatchTooLarge();
        firstPaymentId = _payments.length;
        for (uint256 i = 0; i < creators.length; i++) {
            if (creators[i] == address(0)) revert ZeroAddress();
            euint64 amount = FHE.fromExternal(encryptedAmounts[i], inputProof);
            _pay(creators[i], amount, memoHash);
        }
    }

    function _pay(address creator, euint64 amount, bytes32 memoHash) internal returns (uint256 paymentId) {
        paymentId = _payments.length;
        bytes32 commitment = keccak256(abi.encode(creator, msg.sender, paymentId, memoHash));

        _payments.push(
            Payment({
                brand: msg.sender,
                creator: creator,
                amount: amount,
                commitment: commitment,
                timestamp: uint64(block.timestamp),
                disclosedPublic: false
            })
        );

        _balance[creator] = FHE.add(_balance[creator], amount);
        _lifetimeEarned[creator] = FHE.add(_lifetimeEarned[creator], amount);
        _lifetimeSpent[msg.sender] = FHE.add(_lifetimeSpent[msg.sender], amount);
        paymentCountOf[creator] += 1;

        // ACL: contract reuses handles; each party can decrypt only their own view.
        FHE.allowThis(amount);
        FHE.allow(amount, msg.sender);
        FHE.allow(amount, creator);
        FHE.allowThis(_balance[creator]);
        FHE.allow(_balance[creator], creator);
        FHE.allowThis(_lifetimeEarned[creator]);
        FHE.allow(_lifetimeEarned[creator], creator);
        FHE.allowThis(_lifetimeSpent[msg.sender]);
        FHE.allow(_lifetimeSpent[msg.sender], msg.sender);

        emit PaymentMade(paymentId, msg.sender, creator, commitment);
    }

    /// @notice Creator withdraws an encrypted amount from their claimable
    ///         balance. If the amount exceeds the balance, zero is deducted
    ///         (branchless FHE.select — the chain cannot tell which happened).
    /// @dev Settlement leg (confidential token transfer / unshield) is wired
    ///      to the ERC-7984 wrapper in production; this ledger debit is the
    ///      authorization record and emits the withdrawal commitment.
    function withdraw(externalEuint64 encryptedAmount, bytes calldata inputProof) external {
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        ebool enough = FHE.le(amount, _balance[msg.sender]);
        euint64 debit = FHE.select(enough, amount, FHE.asEuint64(0));
        _balance[msg.sender] = FHE.sub(_balance[msg.sender], debit);
        FHE.allowThis(_balance[msg.sender]);
        FHE.allow(_balance[msg.sender], msg.sender);
        FHE.allowThis(debit);
        FHE.allow(debit, msg.sender);
        emit WithdrawalRequested(msg.sender, _payments.length);
    }

    /// @notice Selective disclosure: let one auditor decrypt ONE payment
    ///         amount. Nothing else becomes visible to them.
    function disclosePayment(uint256 paymentId, address auditor) external {
        Payment storage p = _payments[paymentId];
        if (msg.sender != p.creator && msg.sender != p.brand) revert NotCreator();
        if (auditor == address(0)) revert ZeroAddress();
        FHE.allow(p.amount, auditor);
        emit PaymentDisclosed(paymentId, auditor);
    }

    /// @notice Creator opts to make one payment amount publicly decryptable
    ///         (e.g. a public rate-card proof for a flagship deal).
    function makePaymentPublic(uint256 paymentId) external {
        Payment storage p = _payments[paymentId];
        if (msg.sender != p.creator) revert NotCreator();
        p.disclosedPublic = true;
        FHE.makePubliclyDecryptable(p.amount);
        emit PaymentMadePublic(paymentId, msg.sender);
    }

    /// @notice Creator opts to publish their lifetime earnings total while
    ///         every individual payment stays encrypted.
    function makeLifetimeEarnedPublic() external {
        lifetimeEarnedPublic[msg.sender] = true;
        FHE.makePubliclyDecryptable(_lifetimeEarned[msg.sender]);
        emit LifetimeEarnedMadePublic(msg.sender);
    }

    // ---- Views (handles only; decryption is ACL-gated off-chain) ----

    function paymentCount() external view returns (uint256) {
        return _payments.length;
    }

    function getPayment(uint256 paymentId)
        external
        view
        returns (address brand, address creator, euint64 amount, bytes32 commitment, uint64 timestamp, bool disclosedPublic)
    {
        Payment storage p = _payments[paymentId];
        return (p.brand, p.creator, p.amount, p.commitment, p.timestamp, p.disclosedPublic);
    }

    function balanceOf(address creator) external view returns (euint64) {
        return _balance[creator];
    }

    function lifetimeEarnedOf(address creator) external view returns (euint64) {
        return _lifetimeEarned[creator];
    }

    function lifetimeSpentOf(address brand) external view returns (euint64) {
        return _lifetimeSpent[brand];
    }
}
