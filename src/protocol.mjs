export const NODE_TYPES = Object.freeze([
  'PLAIN', 'LINK', 'CHOOSER', 'U8', 'U16', 'U32', 'S8', 'S16', 'S32', 'STR', 'BIN', 'FLT',
]);

const BOOTSTRAP = new Map([
  [0, { path: 'ADMIN:CRC32', type: 5 }],
  [1, { path: 'ADMIN:TREE', type: 10 }],
  [2, { path: 'ADMIN:DIAGNOSTIC', type: 9 }],
]);
const MAX_TREE_BYTES = 256 * 1024;
const MAX_TREE_NODES = 4096;
const MAX_DEPTH = 48;
const MAX_FRAGMENT_BYTES = 20;
// One maximum-length record plus room for the next fragment.
const MAX_BUFFER_BYTES = 3 + 0xffff + MAX_FRAGMENT_BYTES - 1;

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function isAscii(bytes) {
  return bytes.every(byte => byte <= 0x7f);
}

function ascii(bytes) {
  // The wire length is at most UINT16_MAX. Decode without spreading the byte array.
  return new TextDecoder().decode(bytes);
}

export function parseConfigTree(bytes) {
  if (bytes.length > MAX_TREE_BYTES) {
    throw new Error('Config Tree exceeds the decompressed size limit.');
  }

  let cursor = 0;
  let nextId = 0;
  const nodes = [];
  const paths = new Map();

  function readNode(parent, depth) {
    if (depth > MAX_DEPTH || nodes.length >= MAX_TREE_NODES) {
      throw new Error('Config Tree exceeds the depth or node limit.');
    }
    if (bytes.length - cursor < 3) throw new Error('Truncated Config Tree node.');
    const type = bytes[cursor++];
    const nameLength = bytes[cursor++];
    if (type >= NODE_TYPES.length) throw new Error('Unknown Config Tree node type.');
    if (bytes.length - cursor <= nameLength) throw new Error('Truncated Config Tree name.');
    const nameBytes = bytes.subarray(cursor, cursor + nameLength);
    if (!nameBytes.every(byte => byte >= 0x20 && byte < 0x7f)) {
      throw new Error('Config Tree node name is not printable ASCII.');
    }
    const name = ascii(nameBytes);
    cursor += nameLength;
    const children = bytes[cursor++];
    if (depth === 0 ? type !== 0 || name !== '' : !name || (type !== 1 && name.includes(':'))) {
      throw new Error('Invalid Config Tree root or node name.');
    }
    const path = parent ? parent + ':' + name : name;
    if (paths.has(path)) throw new Error('Duplicate Config Tree path: ' + path);
    const id = type >= 2 ? nextId++ : null;
    if (nextId > 128) throw new Error('Config Tree contains more than 128 coded nodes.');
    const node = { id, type, name, path, depth };
    paths.set(path, node);
    nodes.push(node);
    for (let i = 0; i < children; i++) readNode(path, depth + 1);
  }

  readNode('', 0);
  if (cursor !== bytes.length) throw new Error('Trailing bytes after Config Tree.');
  for (const [id, definition] of BOOTSTRAP) {
    const node = paths.get(definition.path);
    if (node?.id !== id || node.type !== definition.type) {
      throw new Error('Unexpected Config Tree bootstrap node: ' + definition.path);
    }
  }
  for (const node of nodes) {
    if (node.type !== 1) continue;
    const seen = new Set();
    let target = node;
    while (target.type === 1) {
      if (seen.has(target)) throw new Error('Cyclic Config Tree link: ' + node.path);
      seen.add(target);
      target = paths.get(target.name);
      if (!target) throw new Error('Unresolved Config Tree link: ' + node.path);
    }
  }
  return nodes;
}

export function decodeRecord(bytes, nodesById) {
  if (!bytes.length) return null;
  const id = bytes[0];
  const node = nodesById.get(id);
  if (!node) throw new Error('Unrecognized meter opcode 0x' + id.toString(16).padStart(2, '0') + '.');

  const { type } = node;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type === 9 || type === 10) {
    if (bytes.length < 3) return null;
    const length = 3 + view.getUint16(1, true);
    if (bytes.length < length) return null;
    const raw = bytes.slice(3, length);
    return { id, length, value: type === 9 && isAscii(raw) ? ascii(raw) : raw };
  }

  const lengths = [0, 0, 2, 2, 3, 5, 2, 3, 5, 0, 0, 5];
  const length = lengths[type];
  if (!length) throw new Error('Invalid wire type for meter opcode ' + id + '.');
  if (bytes.length < length) return null;
  let value;
  switch (type) {
    case 2:
    case 3: value = view.getUint8(1); break;
    case 4: value = view.getUint16(1, true); break;
    case 5: value = view.getUint32(1, true); break;
    case 6: value = view.getInt8(1); break;
    case 7: value = view.getInt16(1, true); break;
    case 8: value = view.getInt32(1, true); break;
    case 11: value = view.getFloat32(1, true); break;
  }
  return { id, length, value };
}

const WRITABLE_NUMERIC_TYPES = new Map([
  [2, [1, 'setUint8', 0, 255]],
  [3, [1, 'setUint8', 0, 255]],
  [4, [2, 'setUint16', 0, 0xffff]],
  [5, [4, 'setUint32', 0, 0xffffffff]],
  [6, [1, 'setInt8', -128, 127]],
  [7, [2, 'setInt16', -32768, 32767]],
  [8, [4, 'setInt32', -2147483648, 2147483647]],
  [11, [4, 'setFloat32']],
]);

function encodeWrite(node, value) {
  const format = WRITABLE_NUMERIC_TYPES.get(node.type);
  if (!format) throw new Error('Writes are unsupported for ' + node.path + '.');
  const [size, method, min, max] = format;
  const wireValue = node.type === 11 ? Math.fround(value) : value;
  if (typeof value !== 'number' || !Number.isFinite(wireValue) ||
      (min !== undefined && (!Number.isInteger(value) || value < min || value > max))) {
    throw new Error('Invalid value for ' + node.path + '.');
  }
  const command = new Uint8Array(size + 1);
  command[0] = node.id | 0x80;
  new DataView(command.buffer)[method](1, wireValue, true);
  return { command, wireValue };
}

async function inflateTree(compressedBytes) {
  const stream = new Blob([compressedBytes]).stream().pipeThrough(new DecompressionStream('deflate'));
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_TREE_BYTES) {
        await reader.cancel();
        throw new Error('Decompressed size limit exceeded.');
      }
      chunks.push(value);
    }
  } catch (error) {
    throw new Error('Could not decompress Config Tree: ' + error.message, { cause: error });
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export class MooshimeterProtocol {
  #nodesById = BOOTSTRAP;
  #nodesByPath;
  #buffer = new Uint8Array(MAX_BUFFER_BYTES);
  #start = 0;
  #end = 0;
  #nextIncoming;
  #nextOutgoing = 0;
  #paused = false;
  #started = false;
  #ready = false;
  #pending = null;
  #failure = null;
  #operations = Promise.resolve();

  constructor({ writeFragment, onDiagnostic = () => {}, onRecord = () => {}, onError = () => {}, timeoutMs }) {
    this.writeFragment = writeFragment;
    this.onDiagnostic = onDiagnostic;
    this.onRecord = onRecord;
    this.onError = onError;
    this.treeTimeout = timeoutMs ?? 10000;
    this.echoTimeout = timeoutMs ?? 5000;
  }

  async handshake() {
    if (this.#started) throw new Error('Start a new protocol session to request another Config Tree.');
    this.#started = true;
    try {
      const compressedBytes = await this.#exchange(Uint8Array.of(1), 1, this.treeTimeout, 'Config Tree');
      const nodes = parseConfigTree(await inflateTree(compressedBytes));
      if (this.#failure) throw this.#failure;
      this.#nodesById = new Map(nodes.filter(node => node.id !== null).map(node => [node.id, node]));
      this.#nodesByPath = new Map([...this.#nodesById.values()].map(node => [node.path, node]));
      this.#paused = false;
      this.#drain();
      const crc = crc32(compressedBytes);
      const command = Uint8Array.of(0x80, 0, 0, 0, 0);
      new DataView(command.buffer).setUint32(1, crc, true);
      const echoed = await this.#exchange(command, 0, this.echoTimeout, 'CRC32 echo');
      if (echoed !== crc) {
        throw new Error('Meter CRC32 echo mismatch: expected ' + formatCrc(crc) + ', received ' + formatCrc(echoed) + '.');
      }
      if (this.#failure) throw this.#failure;
      this.#ready = true;
      return { crc, nodes, compressedBytes };
    } catch (error) {
      this.close(error);
      throw this.#failure;
    }
  }

  async read(path) {
    const node = this.#resolvePath(path);
    return this.#enqueue(Uint8Array.of(node.id), node);
  }

  async write(path, value) {
    const node = this.#resolvePath(path);
    const { command, wireValue } = encodeWrite(node, value);
    return this.#enqueue(command, node, wireValue);
  }

  #resolvePath(path) {
    if (this.#failure) throw this.#failure;
    if (!this.#ready) throw new Error('The meter Config Tree is not verified.');
    const node = this.#nodesByPath.get(path);
    if (!node) throw new Error('Unknown or non-addressable meter setting: ' + path + '.');
    return node;
  }

  #enqueue(command, node, expectedValue) {
    const operation = this.#operations.then(async () => {
      const value = await this.#exchange(command, node.id, this.echoTimeout, node.path);
      if (expectedValue !== undefined && value !== expectedValue) {
        throw new Error('The meter did not confirm the requested value for ' + node.path + '.');
      }
      return value;
    });
    this.#operations = operation.catch(error => {
      if (this.#failure) return;
      this.close(error);
      this.onError(error);
    });
    return operation;
  }

  pushFragment(bytes) {
    if (this.#failure) return;
    try {
      if (bytes.length < 2 || bytes.length > MAX_FRAGMENT_BYTES) {
        throw new Error('Invalid BLE fragment length: ' + bytes.length + '.');
      }
      const sequence = bytes[0];
      if (this.#nextIncoming !== undefined && sequence !== this.#nextIncoming) {
        throw new Error('BLE sequence gap: expected ' + this.#nextIncoming + ', received ' + sequence + '.');
      }
      this.#nextIncoming = (sequence + 1) & 0xff;
      if (this.#end + bytes.length - 1 > this.#buffer.length) {
        this.#buffer.copyWithin(0, this.#start, this.#end);
        this.#end -= this.#start;
        this.#start = 0;
      }
      if (this.#end + bytes.length - 1 > this.#buffer.length) {
        throw new Error('Meter stream exceeded its receive buffer limit.');
      }
      this.#buffer.set(bytes.subarray(1), this.#end);
      this.#end += bytes.length - 1;
      this.#drain();
    } catch (error) {
      this.close(error);
      this.onError(error);
    }
  }

  close(error = new Error('Meter session cancelled.')) {
    if (this.#failure) return;
    this.#failure = error;
    this.#start = this.#end = 0;
    this.#pending?.fail(error);
  }

  #exchange(command, expected, timeout, label) {
    if (this.#failure) return Promise.reject(this.#failure);
    const fragment = Uint8Array.of(this.#nextOutgoing, ...command);
    this.#nextOutgoing = (this.#nextOutgoing + 1) & 0xff;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(new Error('Timed out waiting for ' + label + '.')), timeout);
      let sent = false;
      let response;
      let settled = false;

      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#pending = null;
        callback(value);
      };
      const fail = error => finish(reject, error);
      const complete = () => {
        if (sent && response !== undefined) finish(resolve, response);
      };
      this.#pending = {
        expected,
        receive: value => {
          if (response !== undefined) return;
          response = value;
          complete();
        },
        fail,
      };
      // Register the response first because some GATT stacks deliver the notification before the write resolves.
      Promise.resolve().then(() => {
        if (this.#failure) throw this.#failure;
        return this.writeFragment(fragment);
      }).then(() => {
        sent = true;
        complete();
      }, fail);
    });
  }

  #drain() {
    while (!this.#paused && !this.#failure && this.#start < this.#end) {
      const record = decodeRecord(this.#buffer.subarray(this.#start, this.#end), this.#nodesById);
      if (!record) break;
      this.#start += record.length;
      if (record.id === 2) this.onDiagnostic(record.value);
      if (this.#ready && record.id > 2) {
        this.onRecord(this.#nodesById.get(record.id).path, record.value);
      }
      if (record.id === this.#pending?.expected) {
        if (record.id === 1) this.#paused = true;
        this.#pending.receive(record.value);
      }
    }
    if (this.#start === this.#end) this.#start = this.#end = 0;
  }
}

export function formatCrc(value) {
  return '0x' + value.toString(16).toUpperCase().padStart(8, '0');
}
