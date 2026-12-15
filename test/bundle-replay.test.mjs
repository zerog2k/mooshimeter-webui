import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { inflateSync } from 'node:zlib';
import { parseConfigTree } from '../src/protocol.mjs';
import { METER_SERVICE, METER_SERIN, METER_SEROUT } from '../src/transport.mjs';

test('bundled app verifies a meter, streams readings, changes range, and exports a waveform', { timeout: 4000 }, async () => {
  const at = name => new URL(name, import.meta.url);
  const [html, fixture] = await Promise.all([
    readFile(at('../index.html'), 'utf8'),
    readFile(at('./fixtures/hardware-tree-14795c4a.json'), 'utf8').then(JSON.parse),
  ]);
  assert.doesNotMatch(html, /<(?:script|link)\b[^>]*\b(?:src|href)=["'](?!data:)/i);
  const [, script] = html.match(/<script type="module">([\s\S]*?)<\/script>/);
  const compressed = Buffer.from(fixture.compressedTreeHex, 'hex');
  const nodes = parseConfigTree(inflateSync(compressed)).filter(node => node.id !== null);
  const byId = new Map(nodes.map(node => [node.id, node]));
  const byPath = new Map(nodes.map(node => [node.path, node]));

  class Control extends EventTarget {
    dataset = {};
    click() { this.dispatchEvent(new Event('click')); }
    setAttribute() {}
    replaceChildren() {}
    append() {}
    getContext() { return null; }
    getBoundingClientRect() { return { width: 0, height: 0 }; }
  }
  const controls = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, new Control()]));
  const get = id => controls.get(id);
  async function waitFor(condition, label) {
    for (let i = 0; i < 100; i++) {
      if (condition()) return;
      if (get('status').dataset.kind === 'error') assert.fail(get('status').textContent);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail('Timed out waiting for ' + label + '. ' + get('measurement-message').textContent);
  }

  const reader = new EventTarget();
  reader.properties = { notify: true };
  let listening = false;
  reader.startNotifications = async () => { listening = true; };
  let sequence = 252;
  let hostSequence = 0;
  const writes = [];
  const confirmedSettings = new Map([
    ['PCB_VERSION', 8], ['CH1:MAPPING', 0], ['CH2:MAPPING', 0],
    ['CH1:BUF_BPS', 24], ['CH2:BUF_BPS', 24],
    ['CH1:BUF_LSB2NATIVE', 0.125], ['CH2:BUF_LSB2NATIVE', 0.5],
  ]);

  function notify(bytes) {
    for (let i = 0; i < bytes.length; i += 19) {
      const packet = Uint8Array.of(0, sequence, ...bytes.subarray(i, i + 19));
      sequence = (sequence + 1) & 255;
      reader.value = new DataView(packet.buffer, 1);
      reader.dispatchEvent(new Event('characteristicvaluechanged'));
    }
  }
  function makeRecord(node, value) {
    if (node.type === 10) {
      const header = Buffer.alloc(3);
      header[0] = node.id;
      header.writeUInt16LE(value.length, 1);
      return Buffer.concat([header, value]);
    }
    const record = Buffer.alloc(node.type === 5 || node.type === 11 ? 5 : 2);
    record[0] = node.id;
    if (node.type === 5) record.writeUInt32LE(value, 1);
    else if (node.type === 11) record.writeFloatLE(value, 1);
    else record[1] = value;
    return record;
  }
  function emit(path, value) { notify(makeRecord(byPath.get(path), value)); }

  const writer = {
    properties: { write: true },
    async writeValueWithResponse(bytes) {
      assert.ok(listening);
      assert.equal(bytes[0], hostSequence++ & 255);
      const node = byId.get(bytes[1] & 0x7f);
      assert.ok(node);
      const raw = Buffer.from(bytes);
      writes.push(raw.toString('hex'));
      let response = confirmedSettings.get(node.path) ?? 0;
      if (node.path === 'ADMIN:TREE') response = compressed;
      if (bytes[1] & 0x80) {
        response = node.type === 5 ? raw.readUInt32LE(2) :
          node.type === 11 ? raw.readFloatLE(2) : bytes[2];
        confirmedSettings.set(node.path, response);
      }
      emit(node.path, response);
      if (node.path === 'SAMPLING:TRIGGER' && response === 1) {
        for (const channel of ['CH1', 'CH2']) {
          const samples = Buffer.alloc(32 * 3);
          samples.writeIntLE(-8, 0, 3);
          emit(channel + ':BUF', samples);
        }
      }
    },
  };
  const device = new EventTarget();
  device.name = 'Replay meter';
  device.gatt = {
    connected: false,
    async connect() { hostSequence = 0; this.connected = true; return this; },
    disconnect() { this.connected = false; device.dispatchEvent(new Event('gattserverdisconnected')); },
    async getPrimaryService(id) {
      assert.equal(id, METER_SERVICE);
      return {
        async getCharacteristic(uuid) {
          assert.ok(uuid === METER_SERIN || uuid === METER_SEROUT);
          return uuid === METER_SERIN ? writer : reader;
        },
      };
    },
  };

  let downloaded;
  runInNewContext(script, {
    document: {
      querySelector: selector => get(selector.slice(1)),
      createElement: () => new Control(), addEventListener() {},
    },
    isSecureContext: true, Blob, DecompressionStream, TextDecoder, performance, clearTimeout, setInterval, clearInterval,
    setTimeout(fn, delay) { return setTimeout(fn, delay >= 1000 && delay <= 1250 ? 20 : delay).unref(); },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: callback => setTimeout(callback, 0),
    cancelAnimationFrame: clearTimeout,
    URL: { createObjectURL(blob) { downloaded = blob; return 'blob:replay'; }, revokeObjectURL() {} },
    navigator: {
      bluetooth: {
        async requestDevice(options) {
          assert.equal(options.filters[0].services[0], METER_SERVICE);
          return device;
        },
      },
    },
  });

  try {
    get('connect').click();
    await waitFor(() => get('status').dataset.kind === 'ready', 'verified Config Tree');
    assert.deepEqual(writes.slice(0, 2), ['0001', '01804a5c7914']);
    assert.match(get('tree').textContent, /CRC32\s+\[U32\]/);
    await waitFor(() => get('device-battery').textContent === '0.00 V' &&
      get('device-pcb').textContent === '8', 'device details');
    get('download').click();
    const exported = JSON.parse(await downloaded.text());
    assert.equal(exported.crc32, fixture.crc32);
    assert.equal(exported.compressedTreeHex, fixture.compressedTreeHex);
    assert.equal(exported.nodes.length, fixture.nodeCount);

    get('start-live').click();
    await waitFor(() => !get('start-live').disabled && get('start-live').textContent === 'Stop live', 'numeric streaming');
    emit('CH1:VALUE', .5);
    emit('CH2:VALUE', 4);
    emit('REAL_PWR', 2);
    assert.equal(get('ch1-value').textContent.trim(), '500.000');
    assert.equal(get('ch1-unit').textContent, 'mA');
    assert.equal(get('ch2-value').textContent.trim(), '4.000');
    assert.equal(get('math-mode').value, 'real-power');
    assert.equal(get('math-value').textContent.trim(), '2.000');
    const writesBeforeMath = writes.length;
    get('record').click();
    get('math-mode').value = 'apparent-power';
    get('math-mode').dispatchEvent(new Event('change'));
    emit('CH1:VALUE', .5);
    emit('CH2:VALUE', 4);
    assert.equal(get('math-value').textContent.trim(), '2.000');
    assert.equal(get('math-unit').textContent, 'VA');
    get('math-mode').value = 'power-factor';
    get('math-mode').dispatchEvent(new Event('change'));
    emit('REAL_PWR', -1);
    emit('CH1:VALUE', .5);
    emit('CH2:VALUE', 4);
    assert.match(get('math-value').textContent, /^-\s*0\.500/);
    assert.equal(get('math-unit').textContent, '');
    get('math-mode').value = 'thermocouple-k';
    get('math-mode').dispatchEvent(new Event('change'));
    assert.match(get('math-meta').textContent, /Auxiliary voltage DC.*Internal temperature/);
    assert.equal(writes.length, writesBeforeMath, 'Selecting math never changes meter inputs.');

    get('ch2-range').value = '1';
    get('ch2-range').dispatchEvent(new Event('change'));
    await waitFor(() => !get('ch2-range').disabled && confirmedSettings.get('CH2:RANGE_I') === 1, '600 V range');

    get('view-waveform').click();
    await waitFor(() => !get('capture').disabled, 'waveform mode');
    get('capture').click();
    await waitFor(() => get('measurement-message').textContent === 'Waveform captured.', 'waveform capture');
    await waitFor(() => !get('export-csv').disabled, 'CSV ready');
    get('export-csv').click();
    const chartCsv = await downloaded.text();
    assert.match(chartCsv, /reading,.*MATH,apparent-power,.*2,VA,valid/);
    assert.match(chartCsv, /reading,.*MATH,power-factor,.*-0\.5,,valid/);
    assert.match(chartCsv, /waveform,.*CH1.*,-1,A,valid,/);
    assert.match(chartCsv, /waveform,.*CH2.*,-4,V,valid,/);

    device.gatt.disconnect();
    await waitFor(() => device.gatt.connected && get('start-live').textContent === 'Stop live' &&
      !get('start-live').disabled, 'automatic reconnect and fresh numeric streaming');
    assert.equal(writes.filter(write => write === '0001').length, 2);
    assert.equal(confirmedSettings.get('CH2:RANGE_I'), 1);

    get('disconnect').click();
    await waitFor(() => !device.gatt.connected, 'disconnect');
    assert.match(get('summary').textContent, /Last verified tree/);
  } finally {
    if (device.gatt.connected) device.gatt.disconnect();
  }
});
