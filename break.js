const utils = require('./utils')
const ext = require('./bn-extensions')

// break utxos into the maximum number of 'output' possible
module.exports = function broken (utxos, output, feeRate, options) {
  if (!utils.uintOrNull(feeRate)) return { error: 'INVALID_FEE_RATE' }
  const invalid = utils.validateDustOutputs([output], options)
  if (invalid) return invalid
  const changeOutputBytes = utils.outputBytes(utils.dustOptions(options).changeOutput)
  let bytesAccum = utils.transactionBytes(utxos, [])
  const value = utils.uintOrNull(output.value)
  const inAccum = utils.sumOrNaN(utxos)

  if (!value || !inAccum) {
    const calculatedFee = ext.mul(feeRate, bytesAccum)
    return {
      fee: calculatedFee,
      error: 'INVALID_AMOUNT'
    }
  }

  const outputBytes = utils.outputBytes(output)
  let outAccum = ext.BN_ZERO
  const outputs = []

  while (true) {
    const nextBytes = ext.add(bytesAccum, utils.withCountGrowth(outputBytes, outputs.length))
    const fee = ext.mul(feeRate, nextBytes)

    // did we bust?
    if (ext.lt(inAccum, ext.add(outAccum, fee, value))) {
      // premature?
      if (ext.isZero(outAccum)) {
        const totalRequired = ext.add(value, fee)
        const shortfall = ext.sub(totalRequired, inAccum)
        return {
          error: 'INSUFFICIENT_FUNDS',
          fee,
          shortfall,
          details: {
            inputTotal: inAccum,
            outputTotal: value,
            requiredFee: fee,
            message: 'Insufficient funds to create even one output'
          }
        }
      }
      break
    }

    bytesAccum = nextBytes
    outAccum = ext.add(outAccum, value)
    outputs.push(output)
  }

  return utils.finalize(utxos, outputs, feeRate, changeOutputBytes, undefined, options)
}
