import assert from 'node:assert/strict';
import test from 'node:test';
import { MeterPlot } from '../src/plot.mjs';

test('plot keeps statistics per revision and records through display hold', t => {
  const queue = new Map();
  let id = 0;
  const replacements = {
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: callback => {
      queue.set(++id, callback);
      return id;
    },
    cancelAnimationFrame: key => queue.delete(key),
  };
  const descriptors = Object.getOwnPropertyDescriptors(globalThis);
  Object.assign(globalThis, replacements);
  t.after(() => {
    for (const key of Object.keys(replacements)) {
      if (descriptors[key]) Object.defineProperty(globalThis, key, descriptors[key]);
      else delete globalThis[key];
    }
  });
  const draw = () => {
    const pending = [...queue.values()];
    queue.clear();
    pending.forEach(callback => callback());
  };
  let stats;
  let hover;
  const canvas = new EventTarget();
  const context = new Proxy({}, { get: (object, key) => object[key] ?? (() => {}) });
  canvas.getContext = () => context;
  canvas.getBoundingClientRect = () => ({ width: 600, height: 300, left: 0, top: 0 });
  const plot = new MeterPlot({
    canvas,
    onStats: value => { stats = value; },
    onHover: point => { hover = point; },
  });
  t.after(() => plot.dispose());
  const first = { channel: 'CH1', time: 1_760_000_000_000, revision: 1, unit: 'A', quality: 'valid' };
  plot.startRecording();
  plot.reading({ ...first, value: -2, mode: 'DC, "relative"' });
  plot.setHold(true);
  plot.reading({ ...first, value: 4 }, 1.5);
  draw();
  assert.deepEqual(stats.channels.CH1, { min: -2, max: 4, avg: 1, count: 2, unit: 'A' });
  plot.reading({ ...first, revision: 2, value: 100 });
  plot.waveform({ time: first.time, revision: 2, rate: 1000,
    channels: { CH1: { unit: 'A', values: Float32Array.of(0, -5) } } });
  plot.stopRecording();
  draw();
  assert.equal(stats.channels.CH1.count, 1);
  assert.equal(stats.rows, 6);
  const csv = plot.exportCsv();
  assert.match(csv, /"DC, ""relative"""/);
  assert.match(csv, /\r\ngap,/);
  assert.match(csv, /waveform,[^\r\n]+,-5,A,valid,1,1/);

  plot.setHold(false);
  plot.setView('waveform');
  const pointer = new Event('pointermove');
  Object.assign(pointer, { clientX: 595, clientY: 60 });
  canvas.dispatchEvent(pointer);
  draw();
  assert.equal(hover, null, 'the cursor is outside the plot area');
  Object.assign(pointer, { clientX: 585, clientY: 60 });
  canvas.dispatchEvent(pointer);
  draw();
  assert.equal(hover.value, -5);
  assert.equal(hover.offsetMs, 1);
  assert.equal(hover.channel, 'CH1');
  canvas.dispatchEvent(new Event('pointerleave'));
  draw();
  assert.equal(hover, null);

  plot.setView('strip');
  canvas.dispatchEvent(pointer);
  draw();
  assert.equal(hover.time, first.time);
});
