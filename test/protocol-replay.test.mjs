import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { crc32, decodeRecord, MooshimeterProtocol, parseConfigTree } from '../src/protocol.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/config-tree.json', import.meta.url)));
const bytes = (hex) => Uint8Array.from(Buffer.from(hex, 'hex'));
const hex = (fragment) => Buffer.from(fragment).toString('hex');

function createReplay({ startSequence = 250, timeoutMs = 500 } = {}) {
  const writes = [];
  const diagnostics = [];
  let sequence = startSequence;
  let notifyWrite;
  let nextWrite = new Promise((resolve) => { notifyWrite = resolve; });
  const protocol = new MooshimeterProtocol({
    writeFragment(fragment) {
      writes.push(hex(fragment));
      notifyWrite();
      nextWrite = new Promise((resolve) => { notifyWrite = resolve; });
    },
    onDiagnostic: (value) => diagnostics.push(value),
    timeoutMs,
  });
  return {
    protocol,
    writes,
    diagnostics,
    async waitForWrite(count) {
      while (writes.length < count) {
        await nextWrite;
      }
    },
    send(stream, fragmentSize = 19) {
      for (let i = 0; i < stream.length; i += fragmentSize) {
        const payload = stream.subarray(i, i + fragmentSize);
        protocol.pushFragment(Uint8Array.of(sequence, ...payload));
        sequence = (sequence + 1) % 256;
      }
    },
    skipFragment() {
      sequence = (sequence + 1) % 256;
    },
  };
}

test('CRC-32 matches the standard vector and the compressed fixture', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  assert.equal(crc32(bytes(fixture.compressedTreeHex)), fixture.crc);
  assert.notEqual(crc32(bytes(fixture.treeHex)), fixture.crc);
});

test('tree derives IDs in preorder, omitting PLAIN and LINK nodes', () => {
  const nodes = parseConfigTree(bytes(fixture.treeHex));
  assert.deepEqual(nodes.filter((node) => node.id !== null).map(({ id, path }) => [id, path]), [
    [0, 'ADMIN:CRC32'], [1, 'ADMIN:TREE'], [2, 'ADMIN:DIAGNOSTIC'],
    [3, 'PCB_VERSION'], [4, 'CH1:VALUE'], [5, 'CH1:SIGNED8'], [6, 'CH1:SIGNED16'],
    [7, 'CH1:SIGNED32'], [8, 'CH1:MAPPING'], [9, 'SHARED'],
  ]);
  assert.equal(nodes.find((node) => node.path === 'CH1:MAPPING:SHARED').type, 1);
});

test('tree rejects malformed lengths and trailing bytes', () => {
  const tree = bytes(fixture.treeHex);
  assert.throws(() => parseConfigTree(tree.subarray(0, tree.length - 1)));
  assert.throws(() => parseConfigTree(Uint8Array.of(...tree, 0)));
  assert.throws(() => parseConfigTree(Uint8Array.of(0, 255, 65)));
});

test('record decoder preserves signed integers, unsigned CRC, and LE float', () => {
  const nodes = new Map(parseConfigTree(bytes(fixture.treeHex)).filter((node) => node.id !== null)
    .map((node) => [node.id, node]));
  for (const [record, expected] of [
    ['05fe', -2], ['060080', -32768], ['0700000080', -2147483648],
    [fixture.crcEcho, fixture.crc], ['040000c0bf', -1.5],
  ]) {
    const packet = bytes(record);
    const decoded = decodeRecord(packet, nodes);
    assert.equal(decoded.value, expected);
    assert.equal(decoded.length, packet.length);
    assert.equal(decodeRecord(packet.subarray(0, packet.length - 1), nodes), null);
  }
  assert.equal(decodeRecord(bytes('01ffff00'), nodes), null);
});

test('replays one-byte responses across sequence wrap and waits for the CRC echo', { timeout: 1500 }, async () => {
  const replay = createReplay();
  const ready = replay.protocol.handshake();
  let resolved = false;
  void ready.then(() => { resolved = true; }, () => {});
  await replay.waitForWrite(1);
  assert.equal(replay.writes[0], fixture.treeRequest);
  replay.send(bytes(fixture.treeResponse), 1);
  await replay.waitForWrite(2);
  assert.equal(replay.writes[1], fixture.crcWrite);
  assert.equal(resolved, false);
  replay.send(bytes(fixture.crcEcho), 1);
  const result = await ready;
  assert.equal(result.crc, fixture.crc);
  assert.deepEqual(result.nodes, parseConfigTree(bytes(fixture.treeHex)));
});

test('replays coalesced diagnostic and CRC echo records', { timeout: 1500 }, async () => {
  const replay = createReplay({ startSequence: 119 });
  const ready = replay.protocol.handshake();
  await replay.waitForWrite(1);
  replay.send(bytes(fixture.treeResponse));
  await replay.waitForWrite(2);
  replay.send(bytes(fixture.diagnosticResponse + fixture.crcEcho));
  await ready;
  assert.deepEqual(replay.diagnostics, ['replay']);
});

test('rejects a mismatching CRC echo', { timeout: 1500 }, async () => {
  const replay = createReplay();
  const ready = replay.protocol.handshake();
  const rejected = assert.rejects(ready, /crc/i);
  await replay.waitForWrite(1);
  replay.send(bytes(fixture.treeResponse));
  await replay.waitForWrite(2);
  replay.send(bytes('0000000000'));
  await rejected;
});

test('rejects a receive sequence gap', { timeout: 1500 }, async () => {
  const replay = createReplay();
  const ready = replay.protocol.handshake();
  const rejected = assert.rejects(ready, /sequence|fragment/i);
  await replay.waitForWrite(1);
  replay.send(bytes('01'));
  replay.skipFragment();
  replay.send(bytes('00'));
  await rejected;
  assert.equal(replay.writes.length, 1);
});

test('times out when a declared tree blob never arrives', { timeout: 1500 }, async () => {
  const replay = createReplay({ timeoutMs: 25 });
  const ready = replay.protocol.handshake();
  const rejected = assert.rejects(ready, /time/i);
  await replay.waitForWrite(1);
  replay.send(bytes('01030000'));
  await rejected;
  assert.equal(replay.writes.length, 1);
});

test('closing cancels the pending handshake', { timeout: 1500 }, async () => {
  const replay = createReplay();
  const ready = replay.protocol.handshake();
  const cancelled = new Error('cancelled by test');
  const rejected = assert.rejects(ready, cancelled);
  await replay.waitForWrite(1);
  replay.protocol.close(cancelled);
  await rejected;
  assert.equal(replay.writes.length, 1);
});

test('rejects a corrupt ZLIB payload before the CRC write', { timeout: 1500 }, async () => {
  const replay = createReplay();
  const ready = replay.protocol.handshake();
  const rejected = assert.rejects(ready);
  await replay.waitForWrite(1);
  const response = bytes(fixture.treeResponse);
  response[3] ^= 0xff;
  replay.send(response);
  await rejected;
  assert.equal(replay.writes.length, 1);
});

test('rejects an unknown opcode during bootstrap', { timeout: 1500 }, async () => {
  const replay = createReplay();
  const ready = replay.protocol.handshake();
  const rejected = assert.rejects(ready, /opcode|node|code/i);
  await replay.waitForWrite(1);
  replay.send(bytes('7f'));
  await rejected;
});

test('replays the Config Tree exported from a physical meter', { timeout: 1500 }, async () => {
  const capture = JSON.parse(readFileSync(new URL('./fixtures/hardware-tree-14795c4a.json', import.meta.url)));
  const compressed = bytes(capture.compressedTreeHex);
  const crc = Number(capture.crc32);
  assert.equal(crc32(compressed), crc);
  const treeMessage = Uint8Array.of(1, compressed.length & 0xff, compressed.length >>> 8, ...compressed);
  const crcMessage = Uint8Array.of(0, 0, 0, 0, 0);
  new DataView(crcMessage.buffer).setUint32(1, crc, true);

  const replay = createReplay();
  const ready = replay.protocol.handshake();
  await replay.waitForWrite(1);
  assert.equal(replay.writes[0], '0001');
  replay.send(treeMessage);
  await replay.waitForWrite(2);
  assert.equal(replay.writes[1], '01804a5c7914');
  replay.send(crcMessage);

  const verified = await ready;
  assert.equal(verified.crc, crc);
  assert.deepEqual(verified.compressedBytes, compressed);
  assert.equal(verified.nodes.length, capture.nodeCount);
  const byPath = new Map(verified.nodes.map(node => [node.path, node]));
  assert.deepEqual([
    byPath.get('SAMPLING:TRIGGER').id,
    byPath.get('CH1:VALUE').id,
    byPath.get('CH2:VALUE').id,
    byPath.get('REAL_PWR').id,
  ], [11, 25, 33, 39]);
});
