import assert from 'node:assert/strict';
import { test } from 'node:test';
import { calculateMath, mathRequirement } from '../src/math.mjs';

test('apparent power is a magnitude and power factor uses signed device power', () => {
  const samples = { ch1: 2, ch2: -120, realPower: -180 };
  assert.equal(calculateMath('real-power', samples), -180);
  assert.equal(calculateMath('apparent-power', samples), 240);
  assert.equal(calculateMath('power-factor', samples), -.75);
  assert.equal(calculateMath('power-factor', { ...samples, ch1: 0 }), null);
  assert.equal(calculateMath('power-factor', { ...samples, realPower: null }), null);
  assert.equal(calculateMath('power-factor', { ...samples, realPower: -250 }), null);
  assert.equal(calculateMath('power-factor', { ...samples, realPower: -240.00001 }), -1);
});

test('Type K adds cold-junction EMF and inverts the NIST reference curve', () => {
  const temp = (ch1, ch2) => calculateMath('thermocouple-k', { ch1, ch2 });
  assert.ok(Math.abs(temp(0, 298.15) - 25) < .001);
  assert.ok(Math.abs(temp(.003096, 298.15) - 100) < .03);
  assert.ok(Math.abs(temp(-.003554, 273.15) + 100) < .03);
  assert.equal(temp(.1, 298.15), null);
});

test('math checks its required inputs, firmware support and relative zero', () => {
  const available = { hasRealPower: true, hasOffset: false };
  assert.equal(mathRequirement('real-power', 'current-dc', 'voltage-ac', available), '');
  assert.match(mathRequirement('apparent-power', 'current-dc', 'voltage-ac', available), /matching/);
  assert.match(mathRequirement('power-factor', 'current-ac', 'voltage-ac', { ...available, hasOffset: true }), /zero/);
  assert.match(mathRequirement('power-factor', 'current-ac', 'voltage-ac', { ...available, hasRealPower: false }), /firmware/);
  assert.equal(mathRequirement('thermocouple-k', 'aux-dc', 'temperature', available), '');
  assert.match(mathRequirement('thermocouple-k', 'aux-ac', 'temperature', available), /Auxiliary voltage DC/);
});
