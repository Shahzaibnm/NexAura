const { expect } = require("chai");
const { ethers } = require("hardhat");

const e = (n) => ethers.parseEther(String(n));
const DAY = 24 * 60 * 60;
const pass = async (s) => {
  await ethers.provider.send("evm_increaseTime", [Math.floor(s)]);
  await ethers.provider.send("evm_mine");
};

// Users are imported with migrateUsers so a referrer needs no stake of their own.
async function deploy(tree) {
  const signers = await ethers.getSigners();
  const [owner, creatorFee, treasury] = signers;
  const u = signers.slice(3);
  const usdt = await (await ethers.getContractFactory("MockUSDT")).deploy();
  const reserve = await (await ethers.getContractFactory("InsurancePool")).deploy(owner.address);
  const token = await (await ethers.getContractFactory("NexauraTokenV2")).deploy(
    owner.address, await usdt.getAddress(), "Nexaura", "NXA", await reserve.getAddress(), treasury.address
  );
  const staking = await (await ethers.getContractFactory("NexauraStakingV2")).deploy(
    owner.address, await usdt.getAddress(), creatorFee.address
  );
  const pkg = await (await ethers.getContractFactory("NexauraPackage")).deploy(
    owner.address, await usdt.getAddress(), await staking.getAddress()
  );
  await token.setStakingContract(await staking.getAddress());
  await staking.setTokenAddress(await token.getAddress());
  await staking.setPackageContract(await pkg.getAddress());

  // tree: [[userIndex, referrerIndex or -1 for owner], ...] in referral order
  await staking.migrateUsers(
    tree.map(([i]) => u[i].address),
    tree.map(([, r]) => (r < 0 ? owner.address : u[r].address))
  );
  for (const x of u) {
    await usdt.mint(x.address, e(5000));
    await usdt.connect(x).approve(await pkg.getAddress(), e(5000));
  }
  // USD credited to `who`'s withdrawal wallet by one tx
  const paid = async (who, tx) => {
    const before = await pkg.withdrawalWallet(who.address);
    await tx;
    return (await pkg.withdrawalWallet(who.address)) - before;
  };
  return { owner, u, usdt, token, staking, pkg, paid };
}

// Allow 1 wei-per-token rounding when converting USD -> tokens -> USD.
const near = (actual, expected) => expect(actual).to.be.closeTo(expected, 1000n);

describe("NexauraPackage demo", function () {
  it("only staking users can buy; only package 1 ($50) or 2 ($100)", async function () {
    const { u, pkg } = await deploy([[0, -1]]);
    await expect(pkg.connect(u[1]).buyPackage(1)).to.be.revertedWith("User not Registered");
    await expect(pkg.connect(u[0]).buyPackage(3)).to.be.revertedWith("Invalid Package");
    await pkg.connect(u[0]).buyPackage(1);
    await pkg.connect(u[0]).buyPackage(2); // more than one package is fine
    expect(await pkg.packagesOf(u[0].address)).to.deep.equal([0n, 1n]);
    expect(await pkg.totalInvested(u[0].address)).to.equal(e(150));
  });

  it("getUserPackages shows each package: fill, filled, claimed, claimable, income", async function () {
    const { u, pkg } = await deploy([[0, -1], [1, -1], [2, -1]]);
    const [A, B, C] = u;
    await pkg.connect(A).buyPackage(1); // #0 $50, target $150
    await pkg.connect(A).buyPackage(2); // #1 $100: its $100 fills A's #0 to 100
    await pkg.connect(B).buyPackage(1); // fills #0 to 150

    let [p0, p1] = await pkg.getUserPackages(A.address);
    expect([p0.id, p0.amount, p0.filled, p0.target]).to.deep.equal([0n, e(50), e(150), e(150)]);
    expect([p0.isFilled, p0.claimed, p0.claimable]).to.deep.equal([true, false, false]); // 4-day wait
    expect(p0.income).to.equal(e(7.5)); // 15%
    expect(p0.cappedIncome).to.equal(e(7.5)); // cap $75, nothing earned yet
    expect([p1.id, p1.filled, p1.isFilled]).to.deep.equal([1n, 0n, false]);
    expect(p1.unlockTime).to.equal(p1.buyTime + 45n * BigInt(DAY));

    await pass(4 * DAY + 1);
    expect((await pkg.getUserPackages(A.address))[0].claimable).to.equal(true);
    await pkg.connect(A).claim(0);
    [p0, p1] = await pkg.getUserPackages(A.address);
    expect([p0.claimed, p0.claimable, p0.cappedIncome]).to.deep.equal([true, false, 0n]);
    expect(p1.claimable).to.equal(false); // not filled, not 45 days yet
  });

  it("anyone registered can refer; a referrer with no stake / no package earns nothing", async function () {
    const { owner, u, usdt, staking, pkg } = await deploy([]);
    const [A, B, X] = u;
    await staking.connect(A).regUser(owner.address);
    await staking.connect(B).regUser(A.address); // A never staked: now allowed
    expect((await staking.userInfos(B.address)).referral).to.equal(A.address);
    await expect(staking.connect(u[3]).regUser(X.address)).to.be.revertedWith("Referral not registered");

    await pkg.connect(B).buyPackage(2); // A bought no package -> no package referral income
    expect(await pkg.withdrawalWallet(A.address)).to.equal(0n);

    await usdt.connect(B).approve(await staking.getAddress(), e(100));
    await staking.connect(B).makeStake(e(100)); // A never staked -> no direct income
    expect((await staking.bonusInfos(A.address)).referralGains).to.equal(0n);
  });

  it("getFillers: A is filled by B, C, D and B by E, F", async function () {
    const { u, pkg } = await deploy([0, 1, 2, 3, 4, 5].map((i) => [i, -1]));
    const [A, B, C, D, E, F] = u;
    await pkg.connect(A).buyPackage(1); // #0 $50, needs $150
    await pkg.connect(B).buyPackage(1); // #1 $50, needs $150
    await pkg.connect(C).buyPackage(1);
    await pkg.connect(D).buyPackage(1); // completes A
    await pkg.connect(E).buyPackage(2); // B at 100
    await pkg.connect(F).buyPackage(1); // completes B
    expect(await pkg.getFillers(0)).to.deep.equal([B.address, C.address, D.address]);
    expect(await pkg.getFillers(1)).to.deep.equal([E.address, F.address]);
    expect(await pkg.getFillers(2)).to.deep.equal([]); // C's package, nobody yet
  });

  it("A $50, B $100, C $100: A fills to $150, the extra $50 is not counted for B", async function () {
    const { u, pkg } = await deploy([[0, -1], [1, 0], [2, 0]]);
    const [A, B, C] = u;
    await pkg.connect(A).buyPackage(1);
    await pkg.connect(B).buyPackage(2);
    expect((await pkg.packages(0)).filled).to.equal(e(100));
    await pkg.connect(C).buyPackage(2);
    expect((await pkg.packages(0)).filled).to.equal(e(150)); // A filled
    expect((await pkg.packages(1)).filled).to.equal(0n); // B got none of the extra
    expect(await pkg.fillIndex()).to.equal(1n); // next buyer fills B
  });

  it("A filled + 2 directs in 4 days: claims $50 + 20% = $60 after the window, plus $5 referral each", async function () {
    const { u, pkg, paid } = await deploy([[0, -1], [1, 0], [2, 0]]);
    const [A, B, C] = u;
    await pkg.connect(A).buyPackage(1);

    near(await paid(A, pkg.connect(B).buyPackage(2)), e(5)); // 5% of B, at once
    near(await paid(A, pkg.connect(C).buyPackage(2)), e(5)); // 5% of C
    expect(await pkg.quickDirects(A.address)).to.equal(2n);

    // Filled, but the 4-day window is still open: no claim yet so 20% is not lost.
    expect(await pkg.canClaim(0)).to.equal(false);
    await expect(pkg.connect(A).claim(0)).to.be.revertedWith("Not claimable yet");

    await pass(4 * DAY + 1);
    await expect(pkg.connect(B).claim(0)).to.be.revertedWith("Not your package");
    near(await paid(A, pkg.connect(A).claim(0)), e(60));
    expect(await pkg.totalEarned(A.address)).to.equal(e(20)); // $10 referral + $10 yield, cap $25
    const [refInc, pkgInc] = await pkg.getIncome(A.address);
    expect([refInc, pkgInc]).to.deep.equal([e(10), e(10)]);
    await expect(pkg.connect(A).claim(0)).to.be.revertedWith("Not claimable yet");
  });

  it("not filled: claims $100 + 15% = $115 on day 45, not before", async function () {
    const { u, pkg, paid } = await deploy([[0, -1], [1, -1], [2, -1]]);
    const [A, B, C] = u;
    await pkg.connect(A).buyPackage(2);
    await pkg.connect(B).buyPackage(2);
    await pkg.connect(C).buyPackage(2); // A at 200/300, never filled

    await pass(44 * DAY);
    await expect(pkg.connect(A).claim(0)).to.be.revertedWith("Not claimable yet");
    await pass(1 * DAY);
    near(await paid(A, pkg.connect(A).claim(0)), e(115));
  });

  it("50% cap: A invests $50, referrals stop at $25, claim then pays only the $50 back", async function () {
    const tree = [[0, -1]];
    for (let i = 1; i <= 6; i++) tree.push([i, 0]); // six directs under A
    const { u, pkg, paid } = await deploy(tree);
    const A = u[0];
    await pkg.connect(A).buyPackage(1); // cap = $25

    const refs = [];
    for (let i = 1; i <= 6; i++) refs.push(await paid(A, pkg.connect(u[i]).buyPackage(2)));
    for (const r of refs.slice(0, 5)) near(r, e(5)); // 5 x $5 = $25
    expect(refs[5]).to.equal(0n); // the 6th is over the cap
    expect(await pkg.totalEarned(A.address)).to.equal(e(25));
    expect(await pkg.capRoom(A.address)).to.equal(0n);
    const [v] = await pkg.getUserPackages(A.address);
    expect([v.income, v.cappedIncome]).to.deep.equal([e(10), 0n]); // 20% (6 quick directs), cap used up

    await pass(4 * DAY + 1); // A was filled by the first purchases
    near(await paid(A, pkg.connect(A).claim(0)), e(50)); // principal only
  });

  it("$100 + $50 invested: total income across all packages stops at $75 ($225 out in all)", async function () {
    const tree = [[0, -1]];
    for (let i = 1; i <= 16; i++) tree.push([i, 0]);
    const { u, pkg, paid } = await deploy(tree);
    const A = u[0];
    await pkg.connect(A).buyPackage(2);
    await pkg.connect(A).buyPackage(1); // invested $150, cap $75
    let total = 0n;
    for (let i = 1; i <= 16; i++) total += await paid(A, pkg.connect(u[i]).buyPackage(2)); // $80 > cap

    await pass(4 * DAY + 1); // both A packages filled by then
    total += await paid(A, pkg.connect(A).claim(0));
    total += await paid(A, pkg.connect(A).claim(1));
    near(total, e(225));
    expect(await pkg.totalEarned(A.address)).to.equal(e(75));
  });

  it("earnings sit in the withdrawal wallet; withdraw pays it all in tokens at the live rate", async function () {
    const { u, token, pkg } = await deploy([[0, -1], [1, 0], [2, 0]]);
    const [A, B, C] = u;
    await pkg.connect(A).buyPackage(1);
    await pkg.connect(B).buyPackage(2);
    await pkg.connect(C).buyPackage(2);
    expect(await token.balanceOf(A.address)).to.equal(0n); // nothing paid out yet
    expect(await pkg.withdrawalWallet(A.address)).to.equal(e(10)); // two $5 referrals

    await pass(4 * DAY + 1);
    await pkg.connect(A).claim(0);
    expect(await pkg.withdrawalWallet(A.address)).to.equal(e(70)); // + $50 back + $10 (20%)

    const rate = await token.rateInUSDT();
    await pkg.connect(A).withdraw();
    expect(await token.balanceOf(A.address)).to.equal((e(70) * e(1)) / rate);
    expect(await pkg.withdrawalWallet(A.address)).to.equal(0n);
    await expect(pkg.connect(A).withdraw()).to.be.revertedWith("Nothing to withdraw");
  });
});
