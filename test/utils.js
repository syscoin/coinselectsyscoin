const tape = require('tape')
const utils = require('../utils')
const BN = require('bn.js')
const ext = require('../bn-extensions')

tape('utils', function (t) {
  t.test('P2MR inputs reserve the complete Core witness weight', function (t) {
    t.equal(utils.inputBytes({ type: 'P2MR' }).toNumber(), 2040)
    t.equal(utils.inputBytes({ type: 'BECH32' }).toNumber(), 68)
    t.equal(utils.transactionBytes([{ type: 'P2MR' }], []).toNumber(), 2051)
    const p2mr = Buffer.concat([Buffer.from([0x52, 32]), Buffer.alloc(32, 1)])
    const change = { scriptPubKey: p2mr }
    const input = { type: 'P2MR', value: new BN(100000) }
    const recipient = { ...change, value: new BN(10000) }
    const feeRate = new BN(3)
    const selected = require('../index').coinSelect([input], [], [recipient], feeRate, 2, 0, 0, { changeOutput: change })
    t.equal(selected.outputs.length, 2)
    t.equal(utils.transactionBytes(selected.inputs, selected.outputs).toNumber(), 2137)
    t.ok(selected.fee.gte(feeRate.muln(2137)), 'pays for both P2MR output scripts including change')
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
