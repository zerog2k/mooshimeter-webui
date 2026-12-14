const PREFIXES = ['p', 'n', 'µ', 'm', '', 'k', 'M', 'G'];
const PREFIXABLE = new Set(['A', 'V', 'Ω', 'W', 'VA']);
export function formatFixed(value) {
  const [left, fraction] = Math.abs(value).toFixed(3).split('.');
  const negative = value < 0 && (left !== '0' || fraction !== '000');
  return {
    padded: (negative ? '-' : ' ') + left.padStart(4) + '.' + fraction,
    text: (negative ? '-' : '') + left + '.' + fraction,
  };
}

export function formatDisplay(value, unit, previousScale) {
  let scale = 0;
  if (PREFIXABLE.has(unit)) {
    const magnitude = Math.abs(value);
    // Keep the current prefix near its boundaries and when the reading crosses zero.
    const previousMagnitude = magnitude / 1000 ** previousScale;
    if (previousScale !== undefined && (!magnitude || (previousMagnitude >= .95 && previousMagnitude < 1050))) {
      scale = previousScale;
    } else if (magnitude) {
      scale = Math.max(-4, Math.min(3, Math.floor(Math.log10(magnitude) / 3)));
    }
  }
  const displayUnit = PREFIXABLE.has(unit) ? PREFIXES[scale + 4] + unit : unit;
  return { ...formatFixed(value / 1000 ** scale), unit: displayUnit, scale };
}
