import assert from 'node:assert/strict';
import test from 'node:test';
import { formatDisplay, formatFixed } from '../src/display.mjs';

test('readout keeps its sign and decimal columns across signs and magnitudes', () => {
  for (const [value, text] of [[8.734969, '8.735'], [-8.734969, '-8.735'], [123.45678, '123.457'], [0, '0.000']]) {
    const formatted = formatFixed(value);
    assert.equal(formatted.text, text);
    assert.equal(formatted.padded.length, 9);
    assert.equal(formatted.padded.indexOf('.'), 5);
    assert.equal(formatted.padded[0], value < 0 ? '-' : ' ');
  }
});

test('engineering prefix stays put near a boundary and through zero', () => {
  const reading = formatDisplay(.999, 'A');
  assert.equal(reading.unit, 'mA');
  assert.equal(formatDisplay(-1.001, 'A', reading.scale).unit, 'mA');
  assert.equal(formatDisplay(0, 'A', reading.scale).unit, 'mA');
  assert.equal(formatDisplay(1.1, 'A', reading.scale).unit, 'A');
  assert.equal(formatDisplay(-24.040538e-6, 'A').text, '-24.041');
  assert.equal(formatDisplay(25.12345, '°C').unit, '°C');
});
