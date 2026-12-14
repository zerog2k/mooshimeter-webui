export const MATH_OPTIONS = Object.freeze({
  'real-power': { label: 'Real Power', unit: 'W' },
  'apparent-power': { label: 'Apparent Power', unit: 'VA' },
  'power-factor': { label: 'Power Factor', unit: '' },
  'thermocouple-k': { label: 'Thermocouple K', unit: '°C' },
});

const isVoltage = mode => /^(voltage|aux)-(ac|dc)$/.test(mode);
const isCurrent = mode => /^current-(ac|dc)$/.test(mode);

export function mathRequirement(mode, ch1, ch2, { hasRealPower, hasOffset }) {
  if (mode === 'thermocouple-k') {
    if (ch1 !== 'aux-dc' || ch2 !== 'temperature') {
      return 'Set CH1 to Auxiliary voltage DC and CH2 to Internal temperature.';
    }
  } else {
    if (mode !== 'apparent-power' && !hasRealPower) return 'Real power is unavailable on this firmware.';
    if (!isCurrent(ch1) || !isVoltage(ch2)) return 'Requires current on CH1 and voltage on CH2.';
    if (mode !== 'real-power' && ch1.slice(-2) !== ch2.slice(-2)) {
      return 'Use matching AC or DC modes on both channels.';
    }
  }
  if (mode !== 'real-power' && hasOffset) return 'Clear relative zero on both channels.';
  return '';
}

// NIST Monograph 175, §7.3, Type K reference function in millivolts.
// https://nvlpubs.nist.gov/nistpubs/Legacy/MONO/nistmonograph175.pdf#page=171
const BELOW_ZERO = [
  0, 3.94501280250e-2, 2.36223735980e-5, -3.28589067840e-7,
  -4.99048287770e-9, -6.75090591730e-11, -5.74103274280e-13,
  -3.10888728940e-15, -1.04516093650e-17, -1.98892668780e-20, -1.63226974860e-23,
];
const ABOVE_ZERO = [
  -1.76004136860e-2, 3.89212049750e-2, 1.85587700320e-5, -9.94575928740e-8,
  3.18409457190e-10, -5.60728448890e-13, 5.60750590590e-16, -3.20207200030e-19,
  9.71511471520e-23, -1.21047212750e-26,
];

function typeKMillivolts(celsius) {
  const coefficients = celsius <= 0 ? BELOW_ZERO : ABOVE_ZERO;
  const emf = coefficients.reduceRight((value, coefficient) => value * celsius + coefficient, 0);
  return celsius <= 0 ? emf :
    emf + 0.1185976 * Math.exp(-0.0001183432 * (celsius - 126.9686) ** 2);
}

function typeKCelsius(volts, referenceKelvin) {
  let low = -270;
  let high = 1372;
  const reference = referenceKelvin - 273.15;
  if (reference < low || reference > high) return null;
  const emf = volts * 1000 + typeKMillivolts(reference);
  if (emf < typeKMillivolts(low) || emf > typeKMillivolts(high)) return null;
  // The forward function is monotone. Invert it after adding the cold-junction EMF.
  for (let i = 0; i < 24; i++) {
    const midpoint = (low + high) / 2;
    if (typeKMillivolts(midpoint) < emf) low = midpoint;
    else high = midpoint;
  }
  return (low + high) / 2;
}

export function calculateMath(mode, { ch1, ch2, realPower }) {
  if (mode === 'real-power') return Number.isFinite(realPower) ? realPower : null;
  if (!Number.isFinite(ch1) || !Number.isFinite(ch2)) return null;
  if (mode === 'thermocouple-k') return typeKCelsius(ch1, ch2);
  const apparent = Math.abs(ch1 * ch2);
  if (!Number.isFinite(apparent)) return null;
  if (mode === 'apparent-power') return apparent;
  if (mode !== 'power-factor' || !Number.isFinite(realPower) || apparent === 0) return null;
  const factor = realPower / apparent;
  // Firmware provides float32 values. Allow for rounding at unity.
  return Math.abs(factor) <= 1 + 2 ** -20 ? Math.min(1, Math.max(-1, factor)) : null;
}
