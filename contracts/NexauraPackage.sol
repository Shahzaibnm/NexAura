// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IStakingForPackage {
    function packageUser(address user) external view returns (bool joined, address referral);
    function packageMint(uint256 usdAmount) external;
    function packageWithdraw(address to, uint256 capitalUsd, uint256 incomeUsd) external;
}

interface IUSDT {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

// Package sale for users already registered in the staking contract.
// USDT goes to the staking contract, which splits and mints exactly like a stake; every payout
// is credited in USD to the user's withdrawal wallet here and paid out in tokens at the live
// rate (by the staking contract) when the user withdraws.
//
// - Referral: the buyer's referrer gets 5% of the package at once.
// - 3x line: packages queue in purchase order. Each purchase fills the first unfilled package
//   toward 3x its amount; any excess over that 3x is not counted for anyone.
// - Claim: once a package is filled to 3x, or 45 days after it was bought if it never fills,
//   it pays its amount back + 15%, or + 20% if its owner brought 2 new directs within 4 days
//   of their own first purchase.
// - Earnings cap: referral + 15%/20% per user stops at 50% of everything they invested
//   (e.g. $100 + $50 invested -> $75 income, $225 out in total with the $150 back).
//   Income over the cap is not paid; the principal is always returned in full.
// - Withdrawal fee: same as staking (5% creator + 5% spot pool), on the income part only.
contract NexauraPackage {
    uint256 public constant PACKAGE_STEP = 10e18; // any amount that is a multiple of $10
    uint256 public constant LOCK_PERIOD = 45 days;
    uint256 public constant QUICK_WINDOW = 4 days;
    uint256 public constant QUICK_DIRECTS = 2;
    uint256 public constant FILL_MULT = 3;
    uint256 public constant REFERRAL_BP = 500; // 5%
    uint256 public constant YIELD_BP = 1500; // 15%
    uint256 public constant QUICK_YIELD_BP = 2000; // 20% with 2 directs inside QUICK_WINDOW
    uint256 public constant EARN_CAP_BP = 5000; // 50% of total invested
    uint256 internal constant BP_DENOM = 10000;

    struct Package {
        address user;
        uint256 amount; // USD paid
        uint256 filled; // USD from later purchases counted toward 3x amount
        uint256 buyTime;
        bool claimed;
    }

    address public owner;
    IUSDT public immutable usdToken;
    IStakingForPackage public immutable staking;

    Package[] public packages;
    uint256 public fillIndex; // first package in the line not yet filled to 3x
    mapping(address => uint256[]) internal userPackages;
    mapping(uint256 => uint256) internal claimedAmount; // package id => USD credited on claim (capital + income)
    mapping(uint256 => address[]) internal fillers; // package id => buyers whose purchase filled it, in order
    mapping(address => uint256) public firstBuyTime;
    mapping(address => uint256) public quickDirects; // directs whose first purchase was in the window
    mapping(address => uint256) public totalInvested; // USD, all packages bought
    mapping(address => uint256) public totalEarned; // USD, referral + 15%/20% income paid
    mapping(address => uint256) internal referralEarned; // USD, the 5% referral part of totalEarned
    mapping(address => uint256) public withdrawalWallet; // USD credited, not yet withdrawn
    mapping(address => uint256) public walletCapital; // capital part of withdrawalWallet (no fee on it)

    bool private locked;

    event PackageBought(address indexed user, uint256 indexed id, uint256 amount);
    event ReferralPaid(address indexed referrer, address indexed buyer, uint256 usdAmount);
    event PackageFilled(uint256 indexed id);
    event Claimed(address indexed user, uint256 indexed id, uint256 principal, uint256 income);
    event Withdrawn(address indexed user, uint256 capitalUsd, uint256 incomeUsd);

    modifier nonReentrant() {
        require(!locked, "Reentrant call");
        locked = true;
        _;
        locked = false;
    }

    constructor(address _owner, address _usdt, address _staking) {
        require(_owner != address(0) && _usdt != address(0) && _staking != address(0), "Zero address");
        owner = _owner;
        usdToken = IUSDT(_usdt);
        staking = IStakingForPackage(_staking);
    }

    // `price` in USD with 18 decimals: any multiple of $10 ($10, $30, $250, ...), no min or max.
    function buyPackage(uint256 price) external nonReentrant {
        require(price > 0 && price % PACKAGE_STEP == 0, "Amount must be a multiple of $10");
        (bool joined, address referrer) = staking.packageUser(msg.sender);
        require(joined, "User not Registered");

        require(usdToken.transferFrom(msg.sender, address(staking), price), "USDT transfer failed");
        staking.packageMint(price);

        // Quick-start: count this buyer once, if it is within 4 days of the referrer's first purchase.
        if (firstBuyTime[msg.sender] == 0) {
            firstBuyTime[msg.sender] = block.timestamp;
            uint256 refStart = firstBuyTime[referrer];
            if (refStart != 0 && block.timestamp <= refStart + QUICK_WINDOW) {
                quickDirects[referrer]++;
            }
        }

        totalInvested[msg.sender] += price;
        _fillLine(price);

        uint256 id = packages.length;
        packages.push(Package(msg.sender, price, 0, block.timestamp, false));
        userPackages[msg.sender].push(id);
        emit PackageBought(msg.sender, id, price);

        if (referrer != address(0)) {
            uint256 refAmt = _capped(referrer, (price * REFERRAL_BP) / BP_DENOM);
            if (refAmt > 0) {
                referralEarned[referrer] += refAmt;
                withdrawalWallet[referrer] += refAmt;
                emit ReferralPaid(referrer, msg.sender, refAmt);
            }
        }
    }

    // Counts `amount` toward the first unfilled package only; any excess over its 3x is not counted.
    function _fillLine(uint256 amount) internal {
        if (fillIndex >= packages.length) return;
        Package storage p = packages[fillIndex];
        uint256 need = p.amount * FILL_MULT - p.filled;
        p.filled += amount < need ? amount : need;
        fillers[fillIndex].push(msg.sender);
        if (p.filled == p.amount * FILL_MULT) {
            emit PackageFilled(fillIndex);
            fillIndex++;
        }
    }

    // Income credited so far, split for display (both after the 50% cap).
    function getIncome(
        address user
    ) external view returns (uint256 referralIncome, uint256 packageIncome) {
        referralIncome = referralEarned[user];
        packageIncome = totalEarned[user] - referralIncome;
    }

    // Users whose purchases filled package `id`, in order; the last one completed it if it is filled.
    function getFillers(uint256 id) external view returns (address[] memory) {
        return fillers[id];
    }

    // Income room left before the user hits 50% of what they invested.
    function capRoom(address user) public view returns (uint256) {
        uint256 cap = (totalInvested[user] * EARN_CAP_BP) / BP_DENOM;
        return cap > totalEarned[user] ? cap - totalEarned[user] : 0;
    }

    // Trims `amount` to the user's cap room and records it as earned.
    function _capped(address user, uint256 amount) internal returns (uint256) {
        uint256 room = capRoom(user);
        if (amount > room) amount = room;
        totalEarned[user] += amount;
        return amount;
    }

    // 15%, or 20% with quick-start, before the cap.
    function incomeOf(uint256 id) public view returns (uint256) {
        Package storage p = packages[id];
        uint256 bp = quickDirects[p.user] >= QUICK_DIRECTS ? QUICK_YIELD_BP : YIELD_BP;
        return (p.amount * bp) / BP_DENOM;
    }

    // Open once the package is filled to 3x (after the owner's 4-day quick-start window, so an
    // early claim cannot lock in 15% when 20% was still reachable), or 45 days after it was bought.
    function canClaim(uint256 id) public view returns (bool) {
        Package storage p = packages[id];
        if (p.claimed) return false;
        bool filled = p.filled == p.amount * FILL_MULT &&
            block.timestamp > firstBuyTime[p.user] + QUICK_WINDOW;
        return filled || block.timestamp >= p.buyTime + LOCK_PERIOD;
    }

    function claim(uint256 id) external nonReentrant {
        Package storage p = packages[id];
        require(p.user == msg.sender, "Not your package");
        require(canClaim(id), "Not claimable yet");
        p.claimed = true;
        uint256 income = _capped(msg.sender, incomeOf(id));
        claimedAmount[id] = p.amount + income;
        withdrawalWallet[msg.sender] += p.amount + income;
        walletCapital[msg.sender] += p.amount;
        emit Claimed(msg.sender, id, p.amount, income);
    }

    // Pays the whole wallet in tokens at the live rate. The 10% fee (5% creator + 5% spot pool,
    // taken by the staking contract) is charged on the income part only, never on the capital.
    function withdraw() external nonReentrant {
        uint256 amount = withdrawalWallet[msg.sender];
        require(amount > 0, "Nothing to withdraw");
        uint256 capital = walletCapital[msg.sender];
        withdrawalWallet[msg.sender] = 0;
        walletCapital[msg.sender] = 0;
        staking.packageWithdraw(msg.sender, capital, amount - capital);
        emit Withdrawn(msg.sender, capital, amount - capital);
    }

    function packagesOf(address user) external view returns (uint256[] memory) {
        return userPackages[user];
    }

    struct PackageView {
        uint256 id;
        address user;
        uint256 amount; // USD paid (capital)
        uint256 filled; // USD counted toward the 3x target
        uint256 target; // 3x amount
        uint256 buyTime;
        uint256 unlockTime; // buyTime + 45 days: claimable from here even if never filled
        bool isFilled;
        bool claimed;
        bool claimable; // canClaim right now
        uint256 income; // 15% or 20% on claim, before the cap
        uint256 cappedIncome; // what a claim right now would add, after the 50% cap
        uint256 claimableAmount; // capital + cappedIncome if claimable now, else 0
        uint256 claimedAmount; // capital + income actually credited when it was claimed, else 0
    }

    // Full stats of one package: fill, claim status, claimable and claimed amounts.
    function getPackage(uint256 id) public view returns (PackageView memory v) {
        Package storage p = packages[id];
        uint256 room = capRoom(p.user);
        v.id = id;
        v.user = p.user;
        v.amount = p.amount;
        v.filled = p.filled;
        v.target = p.amount * FILL_MULT;
        v.buyTime = p.buyTime;
        v.unlockTime = p.buyTime + LOCK_PERIOD;
        v.isFilled = p.filled == v.target;
        v.claimed = p.claimed;
        v.claimable = canClaim(id);
        v.income = incomeOf(id);
        v.cappedIncome = p.claimed ? 0 : (v.income < room ? v.income : room);
        v.claimableAmount = v.claimable ? p.amount + v.cappedIncome : 0;
        v.claimedAmount = claimedAmount[id];
    }

    // Every package of `user`, same stats as getPackage, for the dashboard.
    function getUserPackages(address user) external view returns (PackageView[] memory list) {
        uint256[] storage ids = userPackages[user];
        list = new PackageView[](ids.length);
        for (uint256 i; i < ids.length; i++) list[i] = getPackage(ids[i]);
    }

    function packagesLength() external view returns (uint256) {
        return packages.length;
    }
}