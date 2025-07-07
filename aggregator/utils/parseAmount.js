export function parseAmount(val) {
  if (/^\d+(?:\.\d+)?e[+-]?\d+$/i.test(val)) {
    const [coef, expRaw] = val.split(/e/i);
    const exp = parseInt(expRaw, 10);
    const parts = coef.split('.')
    const integer = parts[0]
    const fraction = parts[1] || ''
    const zeros = exp - fraction.length
    return integer + fraction + '0'.repeat(zeros > 0 ? zeros : 0)
  }
  return val
}