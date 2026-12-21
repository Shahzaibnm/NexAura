const { expect } = require("chai");
const { ethers } = require("hardhat");

const e = (n) => ethers.parseEther(String(n));
const pass = async (s) => {
  await ethers.provider.send("evm_increaseTime", [Math.floor(s)]);
  await ethers.provider.send("evm_mine");
};

async function deploy() {
  const signers = await ethers.getSigners();
  const [owner, creatorFee, treasury] = signers;
  const u = signers.slice(3);
  const usdt = await (await ethers.getContractFactory("MockUSDT")).deploy();
  const reserve = await (await ethers.getContractFactory("InsurancePool")).deploy(owner.address);
  const token = await (await ethers.getContractFactory("NexauraTokenV2")).deploy(
    owner.address, await usdt.getAddress(), "Nexaura", "NXA", treasury.address, await reserve.getAddress()
  );
  const staking = await (await ethers.getContractFactory("NexauraStakingV2")).deploy(
    owner.address, await usdt.getAddress(), creatorFee.address
  );
  await token.setStakingContract(await staking.getAddress());
  await staking.setTokenAddress(await token.getAddress());
  for (const x of [owner, ...u]) {
    await usdt.mint(x.address, e(10000));
    await usdt.connect(x).approve(await staking.getAddress(), e(10000));
  }
  return { owner, u, usdt, token, staking };
}

const join = async (staking, user, ref, amt) => {
  await staking.connect(user).regUser(ref.address);
  await staking.connect(user).makeStake(e(amt));
};

// Matures order `index`, recycles with a same-size self stake, claims it; returns ROI tokens credited.
async function claimRoi(staking, token, user, index, amt) {
  await pass(Number(await staking.MATURITY_PERIOD()));
  await staking.connect(user).makeStake(e(amt));
  const [orderId] = await staking.getUserOrder(user.address, index);
  const before = (await staking.bonusInfos(user.address)).roiGains;
  const rate = await token.rateInUSDT();
  await staking.connect(user).claimOrder(orderId);
  return { roi: (await staking.bonusInfos(user.address)).roiGains - before, rate };
}

describe("V2 admin package purchase", function () {
  it("owner pays, registers the user under any registered referral, and the chain continues", async function () {
    const { owner, u, usdt, staking } = await deploy();
    const [a, b] = u;
    const ownerUsdt = await usdt.balanceOf(owner.address);
    const userUsdt = await usdt.balanceOf(a.address);

    await staking.adminStake(a.address, owner.address, e(100));

    expect(await usdt.balanceOf(owner.address)).to.equal(ownerUsdt - e(100));
    expect(await usdt.balanceOf(a.address)).to.equal(userUsdt);
    const ui = await staking.userInfos(a.address);
    expect(ui.joined).to.equal(true);
    expect(ui.referral).to.equal(owner.address);
    expect(ui.lastStake).to.equal(e(100));
    expect(await staking.isAdminUser(a.address)).to.equal(true);

    await staking.adminStake(b.address, a.address, e(100)); // admin chain: a refers b
    expect((await staking.userInfos(b.address)).referral).to.equal(a.address);
    await join(staking, u[2], b, 50); // and a normal user can join under b
    expect(await staking.isAdminUser(u[2].address)).to.equal(false);
  });

  it("only the owner can buy, and the referral must be registered", async function () {
    const { owner, u, staking } = await deploy();
    await expect(staking.connect(u[0]).adminStake(u[1].address, owner.address, e(100)))
      .to.be.revertedWithCustomError(staking, "OwnableUnauthorizedAccount");
    await expect(staking.adminStake(u[1].address, u[2].address, e(100)))
      .to.be.revertedWith("Referral not registered");
  });

  it("ROI per order: 12.5% for admin users (self-bought orders too), 5% for normal users", async function () {
    const { owner, u, token, staking } = await deploy();
    const [a, n] = u;
    await staking.adminStake(a.address, owner.address, e(100));
    await join(staking, n, owner, 100);

    let r = await claimRoi(staking, token, a, 0, 100);
    expect(r.roi).to.equal(((e(100) * e(1)) / r.rate) * 1250n / 10000n);
    r = await claimRoi(staking, token, a, 1, 100); // order the admin user bought himself
    expect(r.roi).to.equal(((e(100) * e(1)) / r.rate) * 1250n / 10000n);

    r = await claimRoi(staking, token, n, 0, 100);
    expect(r.roi).to.equal(((e(100) * e(1)) / r.rate) * 500n / 10000n);
    expect(await staking.roiCapUsedUsd(n.address)).to.be.gt(0n);
    expect(await staking.capUsedUsd(n.address)).to.equal(0n); // ROI is not working income
  });

  it("an already-registered normal user becomes an admin user when the owner buys for him", async function () {
    const { owner, u, staking } = await deploy();
    await join(staking, u[0], owner, 100);
    expect(await staking.isAdminUser(u[0].address)).to.equal(false);
    await staking.adminStake(u[0].address, u[5].address, e(100)); // referral ignored
    expect(await staking.isAdminUser(u[0].address)).to.equal(true);
    expect((await staking.userInfos(u[0].address)).referral).to.equal(owner.address);
  });

  it("caps: normal users' working income stops at 1X; admin users use the combined 2X", async function () {
    const { owner, u, staking } = await deploy();
    const [n, a, nd, ad] = u;
    await join(staking, n, owner, 100); // normal, $100 -> working cap $100, total cap $300
    await staking.adminStake(a.address, owner.address, e(100)); // admin, 1 direct -> 2X = $200
    await join(staking, nd, n, 3000); // 5% direct = $150
    await join(staking, ad, a, 3000);

    expect((await staking.bonusInfos(n.address)).referralGains).to.equal(e(100));
    expect(await staking.capUsedUsd(n.address)).to.equal(e(100));
    expect(await staking.capOf(n.address)).to.equal(e(300));

    expect((await staking.bonusInfos(a.address)).referralGains).to.equal(e(150));
    expect(await staking.capOf(a.address)).to.equal(e(200));
  });
});
