import { MATH_OPTIONS, calculateMath, mathRequirement } from './math.mjs';

const CHANNELS = ['CH1', 'CH2'];
const MODES = [
  ['current-dc', 'Current DC', 'CURRENT', 'MEAN', 'A'],
  ['current-ac', 'Current AC', 'CURRENT', 'RMS', 'A'],
  ['voltage-dc', 'Voltage DC', 'VOLTAGE', 'MEAN', 'V'],
  ['voltage-ac', 'Voltage AC', 'VOLTAGE', 'RMS', 'V'],
  ['temperature', 'Internal temperature', 'TEMP', 'MEAN', '°C'],
  ['aux-dc', 'Auxiliary voltage DC', 'AUX_V', 'MEAN', 'V', true],
  ['aux-ac', 'Auxiliary voltage AC', 'AUX_V', 'RMS', 'V', true],
  ['resistance', 'Resistance', 'RESISTANCE', 'MEAN', 'Ω', true],
  ['diode', 'Diode drop', 'DIODE', 'MEAN', 'V', true],
  ['continuity', 'Continuity', 'DIODE', 'MEAN', 'V', true],
].map(([value, label, mapping, analysis, unit, shared = false]) =>
  ({ value, label, mapping, analysis, unit, shared }));
const STALE_MIN_MS = 1000;
const NONLINEAR = new Set(['resistance', 'diode', 'continuity']);

export function decodeSamples(bytes, bits, scale) {
  if (![8, 16, 24].includes(bits) || !Number.isFinite(scale) || scale === 0) {
    throw new Error('Unsupported waveform sample width or scale.');
  }
  const width = bits / 8;
  if (!bytes.length || bytes.length % width !== 0) {
    throw new Error('Waveform buffer has an invalid sample length.');
  }
  const values = new Float64Array(bytes.length / width);
  for (let i = 0; i < values.length; i++) {
    const offset = i * width;
    let raw = 0;
    for (let j = 0; j < width; j++) raw += bytes[offset + j] * 256 ** j;
    if (raw >= 2 ** (bits - 1)) raw -= 2 ** bits;
    values[i] = raw * scale;
  }
  return values;
}

export class MeterSession {
  #paths = new Map();
  #children = new Map();
  #settings = new Map();
  #closed = false;
  #busy = false;
  #running = false;
  #waveform = false;
  #capture;
  #timer;
  #lastCommandAt = 0;
  #revision = 0;
  #readings = new Map();
  #autoRanges = new Set();
  #autoRate = false;
  #autoDepth = false;
  #continuity = new Set();
  #lowSince = new Map();
  #rangedAt = new Map();
  #mathMode;
  #mathInputs = new Map();

  constructor({ protocol, nodes, mathMode = 'real-power', onState = () => {}, onReading = () => {},
    onWaveform = () => {}, onError = () => {} }) {
    this.protocol = protocol;
    this.#mathMode = mathMode;
    this.onState = onState;
    this.onReading = onReading;
    this.onWaveform = onWaveform;
    this.onError = onError;
    const parents = [];
    for (const node of nodes) {
      this.#paths.set(node.path, node);
      if (node.depth) {
        const parent = parents[node.depth - 1];
        const children = this.#children.get(parent) ?? [];
        children.push(node);
        this.#children.set(parent, children);
      }
      parents[node.depth] = node.path;
    }
  }

  async initialize() {
    await this.#run(async () => {
      for (const path of ['PCB_VERSION', 'SHARED', 'SAMPLING:RATE', 'SAMPLING:DEPTH', 'LOG:ON']) {
        if (this.#paths.has(path)) await this.#read(path);
      }
      for (const channel of CHANNELS) await this.#readChannel(channel);
    });
    if (!this.#closed) this.#timer = setInterval(() => this.#tick(), 500);
  }

  start() {
    return this.#run(async () => {
      this.#requireNoLogging();
      if (this.#waveform) throw new Error('Return to Live meter before starting live readings.');
      if (this.#running) return;
      if (!CHANNELS.every(channel => this.#paths.has(channel + ':VALUE') && this.#channelMode(channel))) {
        throw new Error('The meter did not report a supported scalar mode for both channels.');
      }
      for (const channel of CHANNELS) {
        const mode = this.#channelMode(channel);
        if (mode && this.#chosen(channel + ':ANALYSIS') === 'BUFFER') {
          await this.#choose(channel + ':ANALYSIS', mode.analysis);
        }
      }
      await this.#trigger('CONTINUOUS');
      this.#running = true;
      this.#invalidate();
    });
  }

  stop() {
    return this.#run(async () => {
      if (!this.#running) return;
      if (!this.#settings.get('LOG:ON')) await this.#trigger('OFF');
      this.#running = false;
      this.#invalidate();
    });
  }

  close() {
    this.#closed = true;
    clearInterval(this.#timer);
    this.#capture?.finish(new Error('Waveform capture ended because the meter disconnected.'));
  }

  setMathMode(mode) {
    if (!Object.hasOwn(MATH_OPTIONS, mode) || mode === this.#mathMode) return;
    this.#mathMode = mode;
    this.#resetMath();
    this.#emitState();
  }

  receive(path, value) {
    if (this.#closed) return;
    if (path === 'LOG:ON') {
      this.#settings.set(path, value);
      if (value && this.#running) {
        this.#running = false;
        this.#invalidate();
        this.#emitState();
      }
      return;
    }
    if (path.endsWith(':BUF_BPS') || path.endsWith(':BUF_LSB2NATIVE')) {
      this.#settings.set(path, value);
      return;
    }
    if (this.#capture && /^CH[12]:BUF$/.test(path)) {
      const channel = path.slice(0, 3);
      if (this.#capture.blocks.has(channel)) {
        this.#capture.finish(new Error('Received more than one waveform buffer per channel.'));
        return;
      }
      const bits = this.#settings.get(channel + ':BUF_BPS');
      const scale = this.#settings.get(channel + ':BUF_LSB2NATIVE');
      this.#capture.blocks.set(channel, { raw: value, bits, scale });
      if (this.#capture.blocks.size === 2) this.#capture.finish();
      return;
    }
    if (!this.#running || this.#busy || this.#waveform) return;
    if (path === 'REAL_PWR') {
      if (this.#mathMode === 'real-power' && !this.#mathRequirement()) {
        this.#emitMath(calculateMath(this.#mathMode, { realPower: value }), 'overload');
      } else if (this.#mathMode === 'power-factor') this.#collectMath('realPower', value);
      return;
    }
    if (!/^CH[12]:VALUE$/.test(path)) return;
    const channel = path.slice(0, 3);
    const mode = this.#channelMode(channel);
    if (!mode) return;
    const range = this.#rangeOptions(channel, mode).at(this.#settings.get(channel + ':RANGE_I') ?? -1);
    const absolute = Math.abs(value + (this.#settings.get(channel + ':OFFSET') ?? 0));
    const overloaded = !Number.isFinite(value) ||
      (mode.mapping !== 'TEMP' && range && absolute > 1.1 * Number(range.name));
    this.#emitReading(channel, overloaded ? null : this.#displayValue(mode, value, channel), mode.unit,
      overloaded ? 'overload' : 'valid', value);
    if (this.#mathMode !== 'real-power') {
      this.#collectMath(channel.toLowerCase(), overloaded ? null : value);
    }
    if (Number.isFinite(absolute)) this.#checkAutoRange(channel, mode, absolute);
  }

  setMode(channel, value) {
    return this.#change(async () => {
      const mode = this.#modes(channel).find(mode => mode.value === value);
      if (!mode) throw new Error('This meter does not support that channel mode.');
      const other = CHANNELS.find(candidate => candidate !== channel);
      if (mode.shared && this.#channelMode(other)?.shared) {
        throw new Error(other + ' is already using the shared input.');
      }
      if (mode.shared) await this.#choose('SHARED', mode.mapping);
      await this.#choose(channel + ':MAPPING', mode.shared ? 'SHARED' : mode.mapping);
      await this.#choose(channel + ':ANALYSIS', mode.analysis);
      if (value === 'continuity') this.#continuity.add(channel);
      else this.#continuity.delete(channel);
      await this.#readChannel(channel);
      await this.#applyAutoSampling();
    });
  }

  setRange(channel, value) {
    return this.#change(async () => {
      if (value === 'auto') {
        this.#autoRanges.add(channel);
        return;
      }
      const range = Number(value);
      const ranges = this.#rangeOptions(channel, this.#channelMode(channel));
      if (!Number.isInteger(range) || range < 0 || range >= ranges.length) {
        throw new Error('Invalid channel range.');
      }
      await this.#write(channel + ':RANGE_I', range);
      this.#autoRanges.delete(channel);
    });
  }

  setRate(value) {
    return this.#change(async () => {
      if (value !== 'auto') await this.#choose('SAMPLING:RATE', String(value));
      this.#autoRate = value === 'auto';
      await this.#applyAutoSampling();
    });
  }

  setDepth(value) {
    return this.#change(async () => {
      if (value !== 'auto') await this.#choose('SAMPLING:DEPTH', String(value));
      this.#autoDepth = value === 'auto';
      await this.#applyAutoSampling();
    });
  }

  zero(channel) {
    return this.#change(async () => {
      const mode = this.#channelMode(channel);
      if (!mode || !this.#paths.has(channel + ':OFFSET')) throw new Error('Relative zero is unavailable.');
      const old = this.#settings.get(channel + ':OFFSET');
      const sample = this.#readings.get(channel);
      if (!old && (sample?.quality !== 'valid' || Date.now() - sample.time > this.#staleAfter())) {
        throw new Error('Wait for a fresh channel reading before setting zero.');
      }
      await this.#write(channel + ':OFFSET', old ? 0 : sample.raw);
    }, { preserveReadings: true });
  }

  setWaveform(enabled) {
    return this.#run(async () => {
      if (enabled === this.#waveform) return;
      this.#requireNoLogging();
      if (enabled && !this.#waveformAvailable()) {
        throw new Error('Waveform capture requires two linear electrical channels with relative zero cleared.');
      }
      await this.#trigger('OFF');
      if (enabled) {
        this.#waveform = true;
      } else {
        this.#waveform = false;
        if (this.#running) await this.#trigger('CONTINUOUS');
      }
      this.#invalidate();
    });
  }

  captureWaveform() {
    return this.#run(async () => {
      this.#requireNoLogging();
      if (!this.#waveform) throw new Error('Switch to waveform mode before capturing.');
      await this.#trigger('OFF');
      const changed = [];
      let result;
      let failure;
      try {
        for (const channel of CHANNELS) {
          await this.#choose(channel + ':ANALYSIS', 'BUFFER', false);
          changed.push(channel);
          await this.#read(channel + ':BUF_BPS');
          await this.#read(channel + ':BUF_LSB2NATIVE');
        }
        result = await this.#singleCapture();
      } catch (error) {
        failure = error;
      }
      if (!this.#closed && changed.length) {
        try {
          for (const channel of changed) {
            await this.#write(channel + ':ANALYSIS', this.#settings.get(channel + ':ANALYSIS'));
          }
        } catch (error) {
          if (!failure) failure = error;
          if (!this.#closed) this.onError(error);
        }
      }
      if (failure) throw failure;
      this.onWaveform(result);
      return result;
    });
  }

  async #singleCapture() {
    const rate = Number(this.#chosen('SAMPLING:RATE'));
    const depth = Number(this.#chosen('SAMPLING:DEPTH'));
    if (!rate || !depth) throw new Error('The meter did not report valid sampling settings.');
    const blocks = new Map();
    const triggerRequestedAt = Date.now();
    let finish;
    const captured = new Promise(resolve => { finish = resolve; });
    const timer = setTimeout(() => finish(new Error('Timed out waiting for both waveform buffers.')), 8000);
    this.#capture = { blocks, finish };
    try {
      await this.#trigger('SINGLE');
      const error = await captured;
      if (error) throw error;
      const time = Date.now();
      const channels = {};
      for (const channel of CHANNELS) {
        const { raw, bits, scale } = blocks.get(channel);
        const mode = this.#channelMode(channel);
        const values = decodeSamples(raw, bits, scale);
        if (values.length !== depth) throw new Error('Waveform did not match the active sampling settings.');
        const range = this.#rangeOptions(channel, mode)[this.#settings.get(channel + ':RANGE_I')]?.name;
        channels[channel] = { values, unit: mode.unit, mode: mode.value, range };
      }
      return { channels, time, at: time, triggerRequestedAt, timestampQuality: 'estimated',
        rate, depth, revision: this.#revision };
    } finally {
      clearTimeout(timer);
      this.#capture = undefined;
    }
  }

  #modes(channel) {
    const mappings = this.#options(channel + ':MAPPING');
    const shared = this.#options('SHARED');
    const analyses = this.#options(channel + ':ANALYSIS');
    return MODES.filter(mode => analyses.some(node => node.name === mode.analysis) &&
      (mode.shared ? mappings.some(node => node.name === 'SHARED') && shared.some(node => node.name === mode.mapping)
        : mappings.some(node => node.name === mode.mapping)));
  }

  #channelMode(channel) {
    const direct = this.#chosen(channel + ':MAPPING');
    const mapping = direct === 'SHARED' ? this.#chosen('SHARED') : direct;
    const analysis = this.#chosen(channel + ':ANALYSIS');
    const modes = this.#modes(channel);
    if (mapping === 'DIODE' && this.#continuity.has(channel)) return modes.find(mode => mode.value === 'continuity');
    return modes.find(mode => mode.mapping === mapping && (mode.analysis === analysis || analysis === 'BUFFER'));
  }

  #rangeOptions(channel, mode) {
    if (!mode) return [];
    return this.#options((mode.shared ? 'SHARED:' : channel + ':MAPPING:') + mode.mapping);
  }

  #options(path) { return this.#children.get(path) ?? []; }

  #chosen(path) { return this.#options(path)[this.#settings.get(path)]?.name; }

  #displayValue(mode, value, channel) {
    return mode.mapping === 'TEMP' && !this.#settings.get(channel + ':OFFSET') ? value - 273.15 : value;
  }

  #waveformAvailable() {
    return CHANNELS.every(channel => {
      const mode = this.#channelMode(channel);
      return mode && mode.mapping !== 'TEMP' && !NONLINEAR.has(mode.value) && !this.#settings.get(channel + ':OFFSET') &&
        ['BUF', 'BUF_BPS', 'BUF_LSB2NATIVE'].every(name => this.#paths.has(channel + ':' + name)) &&
        this.#options(channel + ':ANALYSIS').some(node => node.name === 'BUFFER');
    });
  }

  #mathRequirement() {
    return mathRequirement(this.#mathMode, this.#channelMode('CH1')?.value, this.#channelMode('CH2')?.value, {
      hasRealPower: this.#paths.has('REAL_PWR'),
      hasOffset: CHANNELS.some(channel => this.#settings.get(channel + ':OFFSET')),
    });
  }

  #collectMath(key, value) {
    if (this.#mathRequirement()) return;
    const now = performance.now();
    const rate = Number(this.#chosen('SAMPLING:RATE'));
    const depth = Number(this.#chosen('SAMPLING:DEPTH'));
    const window = Math.min(1000, Math.max(50, rate && depth ? depth * 1000 / rate : 50));
    // The scalar notifications have no capture ID. Consume each input once,
    // and avoid combining measurements separated by more than one acquisition window.
    this.#mathInputs.set(key, { value, time: now });
    for (const [name, input] of this.#mathInputs) {
      if (now - input.time > window) this.#mathInputs.delete(name);
    }
    const inputs = this.#mathMode === 'power-factor' ? ['ch1', 'ch2', 'realPower'] : ['ch1', 'ch2'];
    if (!inputs.every(name => this.#mathInputs.has(name))) return;
    const values = Object.fromEntries(inputs.map(name => [name, this.#mathInputs.get(name).value]));
    this.#mathInputs.clear();
    this.#emitMath(calculateMath(this.#mathMode, values));
  }

  #emitMath(value, failure = 'unavailable') {
    this.#emitReading('MATH', value, MATH_OPTIONS[this.#mathMode].unit, value === null ? failure : 'valid');
  }

  #resetMath() {
    this.#mathInputs.clear();
    this.#emitMath(null, 'stale');
  }

  #emitState() {
    if (this.#closed) return;
    const option = node => ({ value: node.name, label: node.name });
    this.onState({
      math: { mode: this.#mathMode, requirement: this.#mathRequirement() },
      channels: Object.fromEntries(CHANNELS.map(channel => {
        const mode = this.#channelMode(channel);
        const other = CHANNELS.find(candidate => candidate !== channel);
        const options = this.#modes(channel).filter(candidate => !candidate.shared || !this.#channelMode(other)?.shared);
        const ranges = this.#rangeOptions(channel, mode).map((node, index) => ({
          value: String(index), label: node.name + ' ' + (mode.mapping === 'TEMP' ? 'K' : mode.unit),
        }));
        if (ranges.length > 1) ranges.unshift({ value: 'auto', label: 'Auto' });
        return [channel, {
          mode: mode?.value,
          modes: options.map(({ value, label }) => ({ value, label })),
          ranges,
          range: this.#autoRanges.has(channel) && ranges.length > 1 ? 'auto' : String(this.#settings.get(channel + ':RANGE_I') ?? ''),
          offset: this.#settings.get(channel + ':OFFSET') ?? 0,
          unit: mode?.unit ?? '',
          zeroAvailable: this.#paths.has(channel + ':OFFSET'),
        }];
      })),
      rates: [{ value: 'auto', label: 'Auto' }, ...this.#options('SAMPLING:RATE').map(node => ({ ...option(node), label: node.name + ' Hz' }))],
      depths: [{ value: 'auto', label: 'Auto' }, ...this.#options('SAMPLING:DEPTH').map(node => ({ ...option(node), label: node.name + ' samples' }))],
      rate: this.#autoRate ? 'auto' : this.#chosen('SAMPLING:RATE'),
      depth: this.#autoDepth ? 'auto' : this.#chosen('SAMPLING:DEPTH'),
      actualRate: Number(this.#chosen('SAMPLING:RATE')),
      actualDepth: Number(this.#chosen('SAMPLING:DEPTH')),
      pcbVersion: this.#settings.get('PCB_VERSION'),
      revision: this.#revision,
      busy: this.#busy,
      running: this.#running,
      logging: Boolean(this.#settings.get('LOG:ON')),
      waveform: this.#waveform,
      waveformAvailable: this.#waveformAvailable(),
    });
  }

  #emitReading(channel, value, unit, quality, raw = null) {
    const time = Date.now();
    const mode = this.#channelMode(channel);
    const range = this.#rangeOptions(channel, mode)[this.#settings.get(channel + ':RANGE_I')]?.name;
    const reading = {
      channel, value, unit, quality, time, at: time, revision: this.#revision, raw,
      mode: channel === 'MATH' ? this.#mathMode : mode?.value,
      range, rate: Number(this.#chosen('SAMPLING:RATE')), depth: Number(this.#chosen('SAMPLING:DEPTH')),
    };
    this.#readings.set(channel, reading);
    this.onReading(reading);
  }

  #invalidate() {
    this.#revision++;
    for (const channel of CHANNELS) {
      this.#emitReading(channel, null, this.#channelMode(channel)?.unit ?? '', 'stale');
    }
    this.#resetMath();
    this.#lowSince.clear();
  }

  #staleAfter() {
    const rate = Number(this.#chosen('SAMPLING:RATE'));
    const depth = Number(this.#chosen('SAMPLING:DEPTH'));
    return Math.max(STALE_MIN_MS, rate && depth ? depth * 3000 / rate : 0);
  }

  #tick() {
    if (this.#closed || this.#busy) return;
    const now = Date.now();
    for (const { channel, unit, quality, time } of this.#readings.values()) {
      if (quality !== 'stale' && now - time > this.#staleAfter()) {
        this.#emitReading(channel, null, unit, 'stale');
      }
    }
    if (now - this.#lastCommandAt >= 8000) {
      const path = this.#paths.has('PCB_VERSION') ? 'PCB_VERSION' : 'SAMPLING:RATE';
      this.#read(path).catch(error => {
        if (!this.#closed) this.onError(error);
      });
    }
  }

  #checkAutoRange(channel, mode, absolute) {
    if (!this.#autoRanges.has(channel) || this.#busy) return;
    const index = this.#settings.get(channel + ':RANGE_I');
    const ranges = this.#rangeOptions(channel, mode);
    const now = Date.now();
    if (now - (this.#rangedAt.get(channel) ?? 0) < 750 || !ranges[index]) return;
    const up = index + 1 < ranges.length && absolute > 1.1 * Number(ranges[index].name);
    const low = index > 0 && absolute < 0.9 * Number(ranges[index - 1].name);
    if (low && !this.#lowSince.has(channel)) this.#lowSince.set(channel, now);
    if (!low) this.#lowSince.delete(channel);
    if (!up && (!low || now - this.#lowSince.get(channel) < 1000)) return;
    this.#rangedAt.set(channel, now);
    this.#change(() => this.#write(channel + ':RANGE_I', index + (up ? 1 : -1))).catch(error => {
      if (!this.#closed) this.onError(error);
    });
  }

  async #applyAutoSampling() {
    const rms = CHANNELS.some(channel => this.#chosen(channel + ':ANALYSIS') === 'RMS');
    for (const [path, enabled, target] of [
      ['SAMPLING:RATE', this.#autoRate, rms ? '4000' : '125'],
      ['SAMPLING:DEPTH', this.#autoDepth, rms ? '256' : '64'],
    ]) {
      if (enabled && this.#chosen(path) !== target && this.#options(path).some(node => node.name === target)) {
        await this.#choose(path, target);
      }
    }
  }

  async #readChannel(channel) {
    for (const path of ['MAPPING', 'ANALYSIS', 'RANGE_I', 'OFFSET']) {
      const key = channel + ':' + path;
      if (this.#paths.has(key)) await this.#read(key);
    }
  }

  async #read(path) {
    this.#requireOpen();
    this.#lastCommandAt = Date.now();
    const value = await this.protocol.read(path);
    this.#settings.set(path, value);
    return value;
  }

  async #write(path, value) {
    this.#requireOpen();
    this.#lastCommandAt = Date.now();
    const confirmed = await this.protocol.write(path, value);
    this.#settings.set(path, confirmed);
    return confirmed;
  }

  async #choose(path, name, remember = true) {
    const index = this.#options(path).findIndex(node => node.name === name);
    if (index < 0) throw new Error('Meter does not offer ' + name + ' for ' + path + '.');
    if (remember) await this.#write(path, index);
    else {
      this.#requireOpen();
      this.#lastCommandAt = Date.now();
      await this.protocol.write(path, index);
    }
  }

  #trigger(mode) { return this.#choose('SAMPLING:TRIGGER', mode); }

  #change(operation, { preserveReadings = false } = {}) {
    return this.#run(async () => {
      if (this.#waveform) throw new Error('Return to live readings before changing settings.');
      this.#requireNoLogging();
      if (this.#running) await this.#trigger('OFF');
      if (!preserveReadings) this.#invalidate();
      try {
        await operation();
      } finally {
        this.#invalidate();
        if (this.#running) await this.#trigger('CONTINUOUS');
      }
    });
  }

  async #run(operation) {
    this.#requireOpen();
    if (this.#busy) throw new Error('Wait for the current meter operation to finish.');
    this.#busy = true;
    this.#emitState();
    try {
      return await operation();
    } finally {
      this.#busy = false;
      this.#emitState();
    }
  }

  #requireNoLogging() {
    if (this.#settings.get('LOG:ON')) throw new Error('Onboard logging is active. Stop it in the meter app before changing acquisition settings.');
  }

  #requireOpen() {
    if (this.#closed) throw new Error('The meter session is closed.');
  }
}
