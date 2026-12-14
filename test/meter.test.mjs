import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { inflateSync } from 'node:zlib';
import { MeterSession, decodeSamples } from '../src/meter.mjs';
import { parseConfigTree } from '../src/protocol.mjs';

const capture = JSON.parse(readFileSync(new URL('./fixtures/hardware-tree-14795c4a.json', import.meta.url)));
const nodes = parseConfigTree(inflateSync(Buffer.from(capture.compressedTreeHex, 'hex')));

function setup(t, logging = 0, waveformLength = 64) {
  const values = new Map(Object.entries({
    PCB_VERSION: 8, 'SHARED': 0, 'LOG:ON': logging, 'SAMPLING:RATE': 0, 'SAMPLING:DEPTH': 1,
    'CH1:MAPPING': 0, 'CH1:ANALYSIS': 0, 'CH1:RANGE_I': 0, 'CH1:OFFSET': 0,
    'CH2:MAPPING': 0, 'CH2:ANALYSIS': 0, 'CH2:RANGE_I': 0, 'CH2:OFFSET': 0,
    'CH1:BUF_BPS': 8, 'CH1:BUF_LSB2NATIVE': 0.5, 'CH2:BUF_BPS': 8, 'CH2:BUF_LSB2NATIVE': 0.25,
  }));
  const writes = [];
  const readings = new Map();
  const dashboard = { writes, readings };
  const meter = new MeterSession({
    nodes,
    protocol: {
      async read(path) { assert.ok(values.has(path), path); return values.get(path); },
      async write(path, value) {
        writes.push([path, value]);
        values.set(path, value);
        if (path === 'SAMPLING:TRIGGER' && value === 1) {
          meter.receive('CH1:BUF', new Uint8Array(waveformLength).fill(4));
          meter.receive('CH2:BUF', new Uint8Array(waveformLength).fill(0xfc));
        }
        return value;
      },
    },
    onState: state => { dashboard.state = state; },
    onReading: reading => readings.set(reading.channel, reading),
  });
  t.after(() => meter.close());
  return { ...dashboard, meter, get state() { return dashboard.state; } };
}

test('initialization leaves onboard acquisition alone until Start and confirms Zero and Stop', async t => {
  const view = setup(t);
  const { meter, writes, readings } = view;
  await meter.initialize();
  assert.deepEqual(writes, []);
  assert.equal(view.state.channels.CH1.mode, 'current-dc');
  await meter.start();
  meter.receive('CH1:VALUE', 2);
  meter.receive('CH2:VALUE', -8);
  meter.receive('REAL_PWR', -16);
  assert.equal(readings.get('MATH').value, -16);
  await meter.zero('CH1');
  assert.deepEqual(writes.slice(0, 4), [
    ['SAMPLING:TRIGGER', 2], ['SAMPLING:TRIGGER', 0], ['CH1:OFFSET', 2], ['SAMPLING:TRIGGER', 2],
  ]);
  assert.equal(view.state.channels.CH1.offset, 2);
  await meter.stop();
  assert.deepEqual(writes.at(-1), ['SAMPLING:TRIGGER', 0]);
  assert.equal(readings.get('CH2').quality, 'stale');
});

test('initialization detects logging and Start never changes settings during logging', async t => {
  const view = setup(t, 1);
  await view.meter.initialize();
  assert.equal(view.state.logging, true);
  await assert.rejects(view.meter.start(), /logging/i);
  await assert.rejects(view.meter.setRange('CH2', 1), /logging/i);
  assert.deepEqual(view.writes, []);
});

test('shared-input writes follow the configuration tree and prevent conflicting requests', async t => {
  const view = setup(t);
  await view.meter.initialize();
  await view.meter.setMode('CH1', 'resistance');
  assert.deepEqual(view.writes, [
    ['SHARED', 1], ['CH1:MAPPING', 2], ['CH1:ANALYSIS', 0],
  ]);
  assert.equal(view.state.channels.CH1.unit, 'Ω');
  await assert.rejects(view.meter.setMode('CH2', 'diode'), /shared input/i);
  assert.equal(view.writes.length, 3);
});

test('waveform samples sign-extend little-endian signed 24-bit counts before scaling', () => {
  const bytes = Uint8Array.of(0xff, 0xff, 0xff, 0x00, 0x00, 0x80, 2, 0, 0);
  assert.deepEqual([...decodeSamples(bytes, 24, 0.5)], [-0.5, -4194304, 1]);
  assert.throws(() => decodeSamples(bytes, 16, 0.5), /length/i);
});

test('single capture scales both channels and restores RMS and mean settings', async t => {
  const view = setup(t);
  const { meter, writes } = view;
  await meter.initialize();
  await meter.setMode('CH1', 'current-ac');
  await meter.setWaveform(true);
  const capture = await meter.captureWaveform();
  assert.equal(capture.timestampQuality, 'estimated');
  assert.equal(capture.channels.CH1.values.length, 64);
  assert.equal(capture.channels.CH1.values[0], 2);
  assert.equal(capture.channels.CH2.values[0], -1);
  assert.deepEqual(writes.slice(-3), [
    ['SAMPLING:TRIGGER', 1], ['CH1:ANALYSIS', 1], ['CH2:ANALYSIS', 0],
  ]);
});

test('single capture rejects an unexpected depth and restores channel settings', async t => {
  const view = setup(t, 0, 63);
  const { meter, writes } = view;
  await meter.initialize();
  await meter.setWaveform(true);
  await assert.rejects(meter.captureWaveform(), /sampling settings/);
  assert.deepEqual(writes.slice(-2), [['CH1:ANALYSIS', 0], ['CH2:ANALYSIS', 0]]);
});

test('Thermocouple K waits for fresh AUX voltage and internal temperature', async t => {
  const { meter, writes, readings } = setup(t);
  await meter.initialize();
  await meter.start();
  const before = writes.length;
  meter.setMathMode('thermocouple-k');
  assert.equal(writes.length, before);
  meter.receive('CH1:VALUE', .003096);
  meter.receive('CH2:VALUE', 298.15);
  assert.equal(readings.get('MATH').quality, 'stale');
  await meter.setMode('CH1', 'aux-dc');
  await meter.setMode('CH2', 'temperature');
  meter.receive('CH2:VALUE', 298.15);
  assert.equal(readings.get('MATH').quality, 'stale');
  meter.receive('CH1:VALUE', .003096);
  assert.equal(readings.get('MATH').quality, 'valid');
  assert.equal(readings.get('MATH').unit, '°C');
  assert.ok(Math.abs(readings.get('MATH').value - 100) < .03);
});
