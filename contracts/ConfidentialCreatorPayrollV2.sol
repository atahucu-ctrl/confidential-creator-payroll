// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, euint64, ebool, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @notice Minimal ERC-7984 confidential-token surface used for settlement.
/// @dev On BSC testnet this is Zama's official cUSDCMock wrapper
///      (0xbD875FBC6048461f703691793049Da082CeF9e78, underlying USDCMock,
///      6 decimals, rate 1). Amounts are euint64 micro-USD, same unit as
///      this payroll ledger, so no decimal conversion ever happens.
interface IERC7984 {
    function confidentialTransferFrom(address from, address to, euint64 amount) external returns (euint64 transferred);
    function confidentialBalanceOf(address account) external view returns (euint64);
    function setOperator(address operator, uint48 until) external;
    function isOperator(address holder, address spender) external view returns (bool);
}

/// @title Confidential Creator Payroll v2 — ERC-7984 settled payroll
/// @notice v1 proved encrypted amounts + selective disclosure on a ledger.
///         v2 settles for real: a brand wraps USDCMock into cUSDCMock
///         (ERC-7984), authorizes this contract as operator, and every
///         settled payment moves confidential tokens brand -> creator in
///         the same transaction that records the encrypted payment.
///         Batch runs accumulate an encrypted run total on-chain; the brand
///         can disclose ONLY that total to an auditor (sum-check without
///         revealing who got what), mirroring how finance audits payroll.
/// @dev The recorded payment amount is the amount the token actually
///      transferred (ERC-7984 transfers are branchless: insufficient
///      balance moves zero instead of reverting, so observers cannot
///      distinguish success from shortfall). Settled payments do not add
///      to the claimable ledger balance — the creator already holds the
///      confidential tokens. Unsettled pay()/payBatch() keep v1 semantics.
contract ConfidentialCreatorPayrollV2 is ZamaBscConfig {
    struct Payment {
        address brand;
        address creator;
        euint64 amount; // encrypted micro-USD actually recorded/transferred
        bytes32 commitment;
        uint64 timestamp;
        bool disclosedPublic;
        bool settled; // true = ERC-7984 tokens moved in this tx
        uint256 runId; // batch run this payment belongs to (0 = single)
    }

    struct Run {
        address brand;
        euint64 total; // encrypted sum of the run's transferred amounts
        uint256 firstPaymentId;
        uint256 count;
        uint64 timestamp;
        bool settled;
    }

    IERC7984 public immutable settlementToken;

    Payment[] private _payments;
    Run[] private _runs; // run 0 is a sentinel for single payments

    mapping(address => euint64) private _balance; // claimable (unsettled only)
    mapping(address => euint64) private _lifetimeEarned;
    mapping(address => euint64) private _lifetimeSpent;
    mapping(address => uint256) public paymentCountOf;
    mapping(address => bool) public lifetimeEarnedPublic;

    event PaymentMade(uint256 indexed paymentId, address indexed brand, address indexed creator, bytes32 commitment, bool settled, uint256 runId);
    event RunCreated(uint256 indexed runId, address indexed brand, uint256 count, bool settled);
    event RunTotalDisclosed(uint256 indexed runId, address indexed auditor);
    event WithdrawalRequested(address indexed creator, uint256 indexed paymentId);
    event PaymentDisclosed(uint256 indexed paymentId, address indexed auditor);
    event PaymentMadePublic(uint256 indexed paymentId, address indexed creator);
    event LifetimeEarnedMadePublic(address indexed creator);

    error ZeroAddress();
    error NotCreator();
    error NotBrand();
    error BatchTooLarge();
    error LengthMismatch();
    error EmptyBatch();

    uint256 public constant MAX_BATCH = 10;

    constructor(address _settlementToken) {
        if (_settlementToken == address(0)) revert ZeroAddress();
        settlementToken = IERC7984(_settlementToken);
        _runs.push(Run({brand: address(0), total: FHE.asEuint64(0), firstPaymentId: 0, count: 0, timestamp: 0, settled: false}));
    }

    // ---- Settled payments (ERC-7984 token actually moves) ----

    /// @notice Pay one creator and settle in cUSDCMock in the same tx.
    /// @dev Brand must first wrap + `settlementToken.setOperator(this, until)`.
    function paySettled(address creator, externalEuint64 encryptedAmount, bytes calldata inputProof, bytes32 memoHash)
        external
        returns (uint256 paymentId)
    {
        if (creator == address(0)) revert ZeroAddress();
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        euint64 transferred = _settle(creator, amount);
        return _record(creator, transferred, memoHash, true, 0);
    }

    /// @notice Batch payroll with settlement + encrypted run total.
    /// @return runId Id of the run; discloseRunTotal(runId, auditor) lets an
    ///         auditor verify the total without seeing any single amount.
    function payBatchSettled(
        address[] calldata creators,
        externalEuint64[] calldata encryptedAmounts,
        bytes calldata inputProof,
        bytes32 memoHash
    ) external returns (uint256 runId) {
        if (creators.length != encryptedAmounts.length) revert LengthMismatch();
        if (creators.length == 0) revert EmptyBatch();
        if (creators.length > MAX_BATCH) revert BatchTooLarge();

        runId = _runs.length;
        euint64 total = FHE.asEuint64(0);
        uint256 firstId = _payments.length;
        for (uint256 i = 0; i < creators.length; i++) {
            if (creators[i] == address(0)) revert ZeroAddress();
            euint64 amount = FHE.fromExternal(encryptedAmounts[i], inputProof);
            euint64 transferred = _settle(creators[i], amount);
            total = FHE.add(total, transferred);
            _record(creators[i], transferred, memoHash, true, runId);
        }
        _runs.push(Run({brand: msg.sender, total: total, firstPaymentId: firstId, count: creators.length, timestamp: uint64(block.timestamp), settled: true}));
        FHE.allowThis(total);
        FHE.allow(total, msg.sender);
        emit RunCreated(runId, msg.sender, creators.length, true);
    }

    function _settle(address creator, euint64 amount) internal returns (euint64 transferred) {
        // Token contract needs transient ACL on the amount handle to debit.
        FHE.allowTransient(amount, address(settlementToken));
        transferred = settlementToken.confidentialTransferFrom(msg.sender, creator, amount);
    }

    /// @notice Let one auditor decrypt ONLY a run's total. Individual
    ///         payment handles stay sealed to brand + each creator.
    function discloseRunTotal(uint256 runId, address auditor) external {
        Run storage r = _runs[runId];
        if (msg.sender != r.brand) revert NotBrand();
        if (auditor == address(0)) revert ZeroAddress();
        FHE.allow(r.total, auditor);
        emit RunTotalDisclosed(runId, auditor);
    }

    // ---- Unsettled payments (v1 ledger semantics, kept for compatibility) ----

    function pay(address creator, externalEuint64 encryptedAmount, bytes calldata inputProof, bytes32 memoHash)
        external
        returns (uint256 paymentId)
    {
        if (creator == address(0)) revert ZeroAddress();
        euint64 amount = FHE.fromExternal(encryptedAmount, inputProof);
        return _record(creator, amount, memoHash, false, 0);
    }

    function payBatch(address[] calldata creators, externalEuint64[] calldata encryptedAmounts, bytes calldata inputProof, bytes32 memoHash)
        external
        returns (uint256 runId)
    {
        if (creators.length != encryptedAmounts.length) revert LengthMismatch();
        if (creators.length == 0) revert EmptyBatch();
        if (creators.length > MAX_BATCH) revert BatchTooLarge();
        runId = _runs.length;
        euint64 total = FHE.asEuint64(0);
        uint256 firstId = _payments.length;
        for (uint256 i = 0; i < creators.length; i++) {
            if (creators[i] == address(0)) revert ZeroAddress();
            euint64 amount = FHE.fromExternal(encryptedAmounts[i], inputProof);
            total = FHE.add(total, amount);
            _record(creators[i], amount, memoHash, false, runId);
        }
        _runs.push(Run({brand: msg.sender, total: total, firstPaymentId: firstId, count: creators.length, timestamp: uint64(block.timestamp), settled: false}));
        FHE.allowThis(total);
        FHE.allow(total, msg.sender);
        emit RunCreated(runId, msg.sender, creators.length, false);
    }

    function _record(address creator, euint64 amount, bytes32 memoHash, bool settled, uint256 runId)
        internal
        returns (uint256 paymentId)
    {
        paymentId = _payments.length;
        bytes32 commitment = keccak256(abi.encode(creator, msg.sender, paymentId, memoHash));
        _payments.push(
            Payment({
                brand: msg.sender,
                creator: creator,
                amount: amount,
                commitment: commitment,
                timestamp: uint64(block.timestamp),
                disclosedPublic: false,
                settled: settled,
                runId: runId
            })
        );

        if (!settled) {
            _balance[creator] = FHE.add(_balance[creator], amount);
            FHE.allowThis(_balance[creator]);
            FHE.allow(_balance[creator], creator);
        }
        _lifetimeEarned[creator] = FHE.add(_lifetimeEarned[creator], amount);
        _lifetimeSpent[msg.sender] = FHE.add(_lifetimeSpent[msg.sender], amount);
        paymentCountOf[creator] += 1;

        FHE.allowThis(amount);
        FHE.allow(amount, msg.sender);
        FHE.allow(amount, creator);
        FHE.allowThis(_lifetimeEarned[creator]);
        FHE.allow(_lifetimeEarned[creator], creator);
        FHE.allowThis(_lifetimeSpent[msg.sender]);
        FHE.allow(_lifetimeSpent[msg.sender], msg.sender);

        emit PaymentMade(paymentId, msg.sender, creator, commitment, settled, runId);
    }

    /// @notice Branchless claim of unsettled ledger balance (v1 semantics).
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

    // ---- Selective disclosure ----

    function disclosePayment(uint256 paymentId, address auditor) external {
        Payment storage p = _payments[paymentId];
        if (msg.sender != p.creator && msg.sender != p.brand) revert NotCreator();
        if (auditor == address(0)) revert ZeroAddress();
        FHE.allow(p.amount, auditor);
        emit PaymentDisclosed(paymentId, auditor);
    }

    function makePaymentPublic(uint256 paymentId) external {
        Payment storage p = _payments[paymentId];
        if (msg.sender != p.creator) revert NotCreator();
        p.disclosedPublic = true;
        FHE.makePubliclyDecryptable(p.amount);
        emit PaymentMadePublic(paymentId, msg.sender);
    }

    function makeLifetimeEarnedPublic() external {
        lifetimeEarnedPublic[msg.sender] = true;
        FHE.makePubliclyDecryptable(_lifetimeEarned[msg.sender]);
        emit LifetimeEarnedMadePublic(msg.sender);
    }

    // ---- Views (handles only; decryption is ACL-gated off-chain) ----

    function paymentCount() external view returns (uint256) {
        return _payments.length;
    }

    function runCount() external view returns (uint256) {
        return _runs.length;
    }

    function getPayment(uint256 paymentId)
        external
        view
        returns (address brand, address creator, euint64 amount, bytes32 commitment, uint64 timestamp, bool disclosedPublic, bool settled, uint256 runId)
    {
        Payment storage p = _payments[paymentId];
        return (p.brand, p.creator, p.amount, p.commitment, p.timestamp, p.disclosedPublic, p.settled, p.runId);
    }

    function getRun(uint256 runId)
        external
        view
        returns (address brand, euint64 total, uint256 firstPaymentId, uint256 count, uint64 timestamp, bool settled)
    {
        Run storage r = _runs[runId];
        return (r.brand, r.total, r.firstPaymentId, r.count, r.timestamp, r.settled);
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
