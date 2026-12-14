const utils = require('./utils')
const ext = require('./bn-extensions')
const BN = require('bn.js')
// add inputs until we reach or surpass the target value (or deplete)
// worst-case: O(n)
function accumulative (utxos, inputs, outputs, feeRate, memoSize, blobSize, maxTxSize, options) {
  // Default max transaction size (conservative limit for most networks)
  maxTxSize = maxTxSize || 99000 // 99KB - leaving room for signatures and safety margin
  if (!utils.uintOrNull(feeRate)) return { error: 'INVALID_FEE_RATE' }
  const invalid = utils.validateDustOutputs(outputs, options)
  if (invalid) return invalid

  const change = utils.dustOptions(options).changeOutput
  const changeOutputBytes = utils.outputBytes(change)
  const pendingBytes = utils.pendingDataBytes(memoSize, blobSize, outputs.length)
  // A marked output includes its own fee. Only an exact sweep needs every coin.
  const subtractFee = outputs.some(o => o.subtractFeeFrom === true)
  if (subtractFee && inputs.some(i => i.assetInfo)) return { error: 'SUBTRACT_FEE_FAILED' }

  let feeBytes = changeOutputBytes
  const finalize = () => {
    // Retain the old reserve for unknown input sizes, estimated scripts and data/asset sends.
    const priced = o => !o.assetInfo && !o.script && o.scriptPubKey && utils.outputBytes(o).eqn(9 + o.scriptPubKey.length)
    const sized = pendingBytes.isZero() && priced(change) && outputs.every(priced) &&
      inputs.every(i => !i.assetInfo && (i.type === 'P2MR_SHRINCS_STATELESS' ||
        (i.type === 'LEGACY' && typeof i.p2pkhCompressed === 'boolean')))
    return utils.finalize(inputs, outputs, feeRate, subtractFee || sized ? feeBytes : feeBytes.addn(4), undefined, options, pendingBytes)
  }
  let bytesAccum = utils.transactionBytes(inputs, outputs).add(pendingBytes)
  let inAccum = utils.sumOrNaN(inputs)
  let outAccum = utils.sumOrNaN(outputs)

  let fee = ext.mul(feeRate, bytesAccum)
  const dustAmount = utils.dustThreshold(utils.assetChangeOutput(null, options), feeRate, options)

  // A sub-dust surplus cannot be added to the fee of a fixed gross payment.
  const withChange = subtractFee && ext.add(outAccum, utils.dustThreshold(change, feeRate, options))
  const funded = () => subtractFee
    ? ext.eq(inAccum, outAccum) || ext.gte(inAccum, withChange)
    : ext.gte(inAccum, ext.add(outAccum, fee))
  if (funded()) return finalize()

  for (let i = 0; i < utxos.length; i++) {
    const utxo = utxos[i]
    // Asset change and its allocation cannot be funded out of a bounded native send.
    if (subtractFee && utxo.assetInfo) continue
    const utxoBytes = utils.withCountGrowth(utils.inputBytes(utxo), inputs.length)
    const utxoFee = ext.mul(feeRate, utxoBytes)
    const utxoValue = utils.uintOrNull(utxo.value)

    if (!subtractFee && ext.gt(utxoFee, utxoValue)) {
      if (i === utxos.length - 1) {
        const calculatedFee = ext.mul(feeRate, ext.add(bytesAccum, utxoBytes))
        const totalRequired = ext.add(outAccum, calculatedFee)
        const shortfall = ext.sub(totalRequired, inAccum)
        return {
          error: 'INSUFFICIENT_FUNDS',
          fee: calculatedFee,
          shortfall,
          details: {
            inputTotal: inAccum,
            outputTotal: outAccum,
            requiredFee: calculatedFee,
            message: 'Last UTXO costs more in fees than its value'
          }
        }
      }
      continue
    }

    bytesAccum = ext.add(bytesAccum, utxoBytes)

    if (bytesAccum.gt(new BN(maxTxSize))) break

    inAccum = ext.add(inAccum, utxoValue)
    inputs.push(utxo)

    // if this is an asset input, we will need another output to send asset to so add dust satoshi to output and add output fee
    if (utxo.assetInfo) {
      outAccum = ext.add(outAccum, dustAmount)
      bytesAccum = ext.add(bytesAccum, changeOutputBytes)
      feeBytes = ext.add(feeBytes, changeOutputBytes)
      // double up to be safe
      bytesAccum = ext.add(bytesAccum, changeOutputBytes)
      feeBytes = ext.add(feeBytes, changeOutputBytes)
      // add another bech32 output for OP_RETURN overhead
      // any extra data should be optimized out later as OP_RETURN is serialized and fees are optimized
      bytesAccum = ext.add(bytesAccum, changeOutputBytes)
      feeBytes = ext.add(feeBytes, changeOutputBytes)
    }

    fee = ext.mul(feeRate, bytesAccum)

    if (funded()) return finalize()
  }

  // Preserve the change error if no eligible input could bring it up to dust.
  if (subtractFee && ext.gte(inAccum, outAccum)) return finalize()

  const calculatedFee = ext.mul(feeRate, bytesAccum)

  // Check if we failed due to invalid amounts
  if (!inAccum || !outAccum) {
    return {
      fee: calculatedFee,
      error: 'INVALID_AMOUNT'
    }
  }

  return {
    fee: calculatedFee,
    error: 'INSUFFICIENT_FUNDS',
    shortfall: ext.sub(subtractFee ? outAccum : ext.add(outAccum, calculatedFee), inAccum),
    details: {
      inputTotal: inAccum,
      outputTotal: outAccum,
      requiredFee: calculatedFee,
      message: 'Not enough UTXOs to cover amount and fees'
    }
  }
}

// worst-case: O(n)
function accumulativeAsset (utxoAssets, assetMap, feeRate, txVersion, options) {
  if (!utils.uintOrNull(feeRate)) return { error: 'INVALID_FEE_RATE' }
  const invalid = utils.validateAssetScripts(assetMap, options)
  if (invalid) return invalid
  const isNonAssetFunded = utils.isNonAssetFunded(txVersion)
  const assetAllocations = []
  const outputs = []
  const inputs = []
  // loop through all assets looking to get funded, sort the utxo's and then try to fund them incrementally
  for (const [assetGuid, valueAssetObj] of assetMap.entries()) {
    const assetAllocation = { assetGuid, values: [] }

    valueAssetObj.outputs.forEach(output => {
      assetAllocation.values.push({ n: outputs.length, value: output.value })
      if (output.address === valueAssetObj.changeAddress) {
        // add change index
        outputs.push(utils.assetOutput(output, valueAssetObj, assetGuid, output.value, assetAllocation.values.length - 1, options))
      } else {
        outputs.push(utils.assetOutput(output, valueAssetObj, assetGuid, output.value, undefined, options))
      }
    })
    // order by descending asset amounts for this asset guid
    let utxoAsset = utxoAssets.filter(utxo => utxo.assetInfo.assetGuid === assetGuid)
    utxoAsset = utxoAsset.concat().sort(function (a, b) {
      return ext.sub(b.assetInfo.value, a.assetInfo.value)
    })

    if (!isNonAssetFunded) {
      const assetOutAccum = utils.sumOrNaN(valueAssetObj.outputs)
      // order by descending asset amounts for this asset guid
      let utxoAsset = utxoAssets.filter(utxo => utxo.assetInfo.assetGuid === assetGuid)
      utxoAsset = utxoAsset.concat().sort(function (a, b) {
        return ext.sub(b.assetInfo.value, a.assetInfo.value)
      })
      let inAccum = ext.BN_ZERO
      for (let i = 0; i < utxoAsset.length; i++) {
        const utxo = utxoAsset[i]
        const utxoValue = utils.uintOrNull(utxo.assetInfo.value)
        inAccum = ext.add(inAccum, utxoValue)
        inputs.push(utxo)
        // deal with change
        if (ext.gt(inAccum, assetOutAccum)) {
          const changeAsset = ext.sub(inAccum, assetOutAccum)
          // add output as dust amount (smallest possible sys output)
          const output = utils.assetOutput({}, valueAssetObj, assetGuid, changeAsset, assetAllocation.values.length, options)
          // but asset commitment will have the full asset change value
          assetAllocation.values.push({ n: outputs.length, value: changeAsset })
          outputs.push(output)
          break
        // no change, in = out
        } else if (ext.eq(inAccum, assetOutAccum)) {
          break
        }
      }
    }
    assetAllocations.push(assetAllocation)
  }
  return utils.finalizeAssets(inputs, outputs, assetAllocations)
}

module.exports = {
  accumulative,
  accumulativeAsset
}
