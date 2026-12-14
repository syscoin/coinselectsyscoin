const tape = require('tape')
const utils = require('../utils')
const BN = require('bn.js')
const ext = require('../bn-extensions')

tape('utils', function (t) {
  t.test('P2MR inputs reserve the complete Core witness weight', function (t) {
    // Core serializes four witness items, including a 3-byte signature length.
    const openingWeight = leaf => 41 * 4 + 1 + 3 + 5777 + 1 + 48 + 1 + leaf + 1 + 33
    t.equal(utils.inputBytes({ type: 'P2MR' }).toNumber(), 2040, 'unknown opening')
    t.ok(utils.inputBytes({ type: 'P2MR' }).gte(new BN(Math.ceil(openingWeight(101) / 4))), 'covers bound collateral')
    t.equal(utils.inputBytes({ type: 'P2MR_SHRINCS_STATELESS' }).toNumber(), Math.ceil(openingWeight(68) / 4))
    t.equal(utils.inputBytes({ type: 'BECH32' }).toNumber(), 68)
    t.equal(utils.transactionBytes([{ type: 'P2MR' }], []).toNumber(), 2051)
    const p2mr = Buffer.concat([Buffer.from([0x52, 32]), Buffer.alloc(32, 1)])
    const change = { scriptPubKey: p2mr }
    t.equal(utils.transactionBytes([{ type: 'P2MR_SHRINCS_STATELESS' }], []).toNumber(), 1536)
    const input = { type: 'P2MR', value: new BN(100000) }
    const recipient = { ...change, value: new BN(10000) }
    const feeRate = new BN(3)
    const selected = require('../index').coinSelect([input], [], [recipient], feeRate, 2, 0, 0, { changeOutput: change })
    t.equal(selected.outputs.length, 2)
    t.equal(utils.transactionBytes(selected.inputs, selected.outputs).toNumber(), 2137)
    t.ok(selected.fee.gte(feeRate.muln(2137)), 'pays for both P2MR output scripts including change')
    const draft = require('../index').coinSelect([{ ...input, type: 'P2MR_SHRINCS_STATELESS' }], [], [recipient], feeRate, 2, 0, 0, { changeOutput: change })
    t.equal(utils.transactionBytes(draft.inputs, draft.outputs).toNumber(), 1622)
    t.ok(draft.fee.gte(feeRate.muln(1622)), 'pays for a stateless signature and both P2MR outputs')
    t.end()
  })
  t.test('ordinary SHRINCS sends keep relayable change at the quoted fee', t => {
    const changeOutput = { scriptPubKey: Buffer.from('5220' + '11'.repeat(32), 'hex') }
    const recipient = { scriptPubKey: Buffer.from('5220' + '22'.repeat(32), 'hex'), value: new BN(100000) }
    const select = require('../index').coinSelect
    for (const rate of [1, 2, 10]) {
      const fee = 1622 * rate
      for (const change of [329, 330, 330 + 4 * rate - 1]) {
        const input = { type: 'P2MR_SHRINCS_STATELESS', value: new BN(100000 + fee + change) }
        const result = select([input], [], [recipient], new BN(rate), 2, 0, 0, { changeOutput })
        t.equal(result.fee.toNumber(), change < 330 ? fee + change : fee)
        t.deepEqual(result.outputs.map(o => o.value.toNumber()), change < 330 ? [100000] : [100000, change])
      }
    }
    const future = { ...recipient, scriptPubKey: Buffer.from('5320' + '33'.repeat(32), 'hex') }
    const input = { type: 'P2MR_SHRINCS_STATELESS', value: new BN(103556) }
    const unknown = select([input], [], [future], new BN(2), 2, 0, 0, { changeOutput })
    t.equal(unknown.outputs.length, 1, 'preserve the reserve on unpriced destination scripts')
    const legacy = [50556, 50556].map((value, vout) => ({ type: 'LEGACY', value: new BN(value), vout }))
    const result = select(legacy, [], [recipient], new BN(2), 2, 0, 0, { changeOutput })
    t.equal(result.outputs.length, 1, 'two legacy inputs may exceed their estimated size')
    t.equal(result.fee.toNumber(), 1112)
    t.end()
  })
  t.test('CompactSize count growth is paid by the item crossing the boundary', t => {
    const select = require('../index').coinSelect
    const changeOutput = { scriptPubKey: Buffer.from('5220' + '11'.repeat(32), 'hex') }
    const recipient = { ...changeOutput, value: new BN(1000) }
    const input = { type: 'P2MR_SHRINCS_STATELESS', value: new BN(1000000) }
    const outputs = Array(252).fill(recipient)
    const rate = new BN(1)
    const fee = 11 + 1525 + 253 * 43 + 2
    t.equal(utils.transactionBytes([input], outputs).toNumber(), fee - 45)
    t.equal(utils.transactionBytes([input], outputs.concat(recipient)).toNumber(), fee)
    const funded = select([], [input], outputs, rate, 2, 0, 0, { changeOutput })
    t.equal(funded.fee.toNumber(), fee, 'change is output 253')
    t.equal(utils.pendingDataBytes(35, 0, outputs.length).toNumber(), 50, 'pending data is output 253')
    t.equal(utils.pendingDataBytes(35, 0, 65535).toNumber(), 50, 'pending data is output 65536')
    t.equal(utils.transactionBytes([], Array(65536).fill(recipient)).toNumber(), 11 + 65536 * 43 + 4)
    const threshold = 11 + 253 * 68 + 2 + 43
    const inputs = Array.from({ length: 252 }, (_, vout) => ({ type: 'BECH32', value: new BN(1000), vout }))
    const last = { type: 'BECH32', value: new BN(1000), vout: 252 }
    const target = { ...recipient, value: new BN(253000 - threshold + 1) }
    t.equal(select([last], inputs, [target], rate, 2).error, 'INSUFFICIENT_FUNDS', 'input 253 needs two more bytes')
    t.end()
  })
  t.test('PoDA charges the truncated sidecar vsize across funding strategies', t => {
    const blackjack = require('../blackjack').blackjack
    const accumulative = require('../accumulative').accumulative
    const select = require('../index').coinSelect
    const rate = new BN(7)
    const coin = value => ({ txId: String(value), vout: 0, type: 'BECH32', value: new BN(value) })
    const pay = value => ({ type: 'BECH32', value: new BN(value) })
    const blob = 10000
    // 11 base + 68 input + 31 recipient + 48 commitment + 100 sidecar.
    const minimum = 258 * 7
    const amount = 10000
    const exact = coin(amount + minimum)
    for (const funded of [true, false]) {
      for (const strategy of [blackjack, select, (u, i, o, r, v, m, b) => accumulative(u, i, o, r, m, b)]) {
        const result = strategy(funded ? [] : [exact], funded ? [exact] : [], [pay(amount)], rate, 137, 0, blob)
        t.equal(result.fee.toNumber(), minimum)
        t.equal(result.outputs.length, 1)
        const short = coin(amount + minimum - 1)
        const failed = strategy(funded ? [] : [short], funded ? [short] : [], [pay(amount)], rate, 137, 0, blob)
        t.equal(failed.error, 'INSUFFICIENT_FUNDS')
        t.equal(failed.shortfall.toNumber(), 1)
      }
    }
    const toppedUp = select([coin(5000)], [coin(amount + 1400)], [pay(amount)], rate, 137, 0, blob)
    t.equal(toppedUp.inputs.length, 2)
    const sweep = select([coin(amount)], [], [{ ...pay(amount), subtractFeeFrom: true }], rate, 137, 0, blob)
    t.equal(sweep.outputs[0].value.toNumber(), amount - minimum)
    const standalone = select([coin(10000), coin(10001)], [], [], rate, 137, 0, blob)
    t.equal(standalone.inputs.length, 1, 'PoDA-only funding does not sweep the wallet')
    for (const [size, vbytes] of [[0, 0], [1, 0], [99, 0], [100, 1], [101, 1], [199, 1], [200, 2], [2097152, 20971]]) {
      t.equal(utils.transactionBytes([], [], size).sub(utils.transactionBytes([], [])).toNumber(), vbytes)
    }
    t.end()
  })
  t.test('uintOrNull', function (t) {
    t.plan(8)
    t.ok(utils.uintOrNull(new BN(1)).cmp(ext.BN_ONE) === 0)
    t.equal(!utils.uintOrNull(''), true)
    t.equal(!utils.uintOrNull(Infinity), true)
    t.equal(!utils.uintOrNull(NaN), true)
    t.equal(!utils.uintOrNull('1'), true)
    t.equal(!utils.uintOrNull('1.1'), true)
    t.equal(!utils.uintOrNull(1.1), true)
    t.equal(!utils.uintOrNull(-1), true)
    t.end()
  })
})
