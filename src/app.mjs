import { MooshimeterProtocol, NODE_TYPES, formatCrc } from './protocol.mjs';
import { WebBleTransport } from './transport.mjs';
import { MeterSession } from './meter.mjs';
import { MATH_OPTIONS } from './math.mjs';
import { formatDisplay, formatFixed } from './display.mjs';
import { MeterPlot } from './plot.mjs';

const element = id => document.querySelector('#' + id);
const status = element('status');
const connect = element('connect');
const byName = element('by-name');
const disconnect = element('disconnect');
const diagnostic = element('diagnostic');
const tree = element('tree');
const summary = element('summary');
const download = element('download');
const live = element('start-live');
const measurementMessage = element('measurement-message');
const rate = element('sample-rate');
const depth = element('sample-depth');
const sampling = element('meter-controls');
const strip = element('view-strip');
const waveform = element('view-waveform');
const smoothing = element('smoothing');
const smoothed = new Map();
const smoothingTimes = { off: 0, light: 250, strong: 1000 };

const mathSelect = element('math-mode');
const hover = element('plot-hover');
const capture = element('capture');
const hold = element('hold');
const clear = element('clear');
const record = element('record');
const exportCsv = element('export-csv');
const stats = element('stats');
const sound = element('continuity-sound');
const deviceInfo = element('device-info');
const infoName = element('device-name');
const infoId = element('device-id');
const infoPcb = element('device-pcb');
const infoBattery = element('device-battery');
const shipOpen = element('ship-open');
const shipDialog = element('ship-dialog');

const channels = Object.fromEntries(['CH1', 'CH2', 'MATH'].map(channel => {
  const id = channel.toLowerCase();
  return [channel, {
    value: element(id + '-value'),
    unit: element(id + '-unit'),
    meta: element(id + '-meta'),
    mode: element(id + '-mode'),
    range: element(id + '-range'),
    zero: element(id + '-zero'),
  }];
}));
const unavailable = !globalThis.isSecureContext
  ? 'Open this page over HTTPS or at http://127.0.0.1:8765/.'
  : !navigator.bluetooth
    ? 'Web Bluetooth is unavailable here. Try a supported browser with Bluetooth enabled.'
    : typeof DecompressionStream !== 'function'
      ? 'This browser cannot decompress the Config Tree. Try current Chrome.'
      : '';

let session;
let lastVerified;
let plot;
let plotStats = { channels: {}, recording: false, rows: 0 };
let holdChart = false;
let mathMode = 'real-power';
let selectedView = 'strip';
let audio;

function showStatus(message, kind = '') {
  status.textContent = message;
  status.dataset.kind = kind;
}

function showMeasurement(message) {
  measurementMessage.textContent = message;
}

function updateButtons() {
  connect.disabled = Boolean(unavailable || session);
  byName.disabled = connect.disabled;
  disconnect.hidden = !session;
  disconnect.textContent = session?.phase === 'ready' ? 'Disconnect' : 'Cancel';

  const ready = session?.phase === 'ready';
  const setting = session?.controlBusy;
  const state = session?.meterState;
  live.disabled = !ready || Boolean(setting || state?.busy);
  live.textContent = session?.live ? 'Stop live' : 'Start live';
  const controls = Boolean(ready && session.live && state && !setting && !state.busy);
  const settingsEnabled = controls && !state.logging && !state.waveform;
  for (const channel of ['CH1', 'CH2']) {
    const view = channels[channel];
    const config = state?.channels?.[channel];
    view.mode.disabled = !settingsEnabled || !config?.modes.length;
    view.range.disabled = !settingsEnabled || !config?.ranges.length;
    view.zero.disabled = !settingsEnabled || !config?.zeroAvailable;
  }
  sampling.disabled = !controls;
  rate.disabled = !settingsEnabled || !state.rates.length;
  depth.disabled = !settingsEnabled || !state.depths.length;
  if (sound) sound.disabled = !controls;
  strip.disabled = selectedView === 'strip' || !controls;
  waveform.disabled = selectedView === 'waveform' || !controls || state.logging || !state.waveformAvailable;
  capture.disabled = !controls || state.logging || !state.waveform;
  record.disabled = !plotStats.recording && !session?.live;
  exportCsv.disabled = !plotStats.rows;
  shipOpen.disabled = !(ready && !session.live && !session.shipping && !setting && !state?.busy && !state?.logging &&
    session.nodes?.some(node => node.path === 'REBOOT:SHIPMODE'));
}

function setView(view) {
  selectedView = view;
  strip.setAttribute('aria-pressed', String(view === 'strip'));
  waveform.setAttribute('aria-pressed', String(view === 'waveform'));
  plot?.setView(view);
  updateButtons();
}

function resetReadings(quality) {
  smoothed.clear();
  for (const view of Object.values(channels)) {
    view.value.textContent = '    —';
    view.value.dataset.quality = quality;
    view.meta.textContent = quality === 'stale' ? 'Waiting for fresh data' : '';
  }
  silenceContinuity();
}

function release(active) {
  clearTimeout(active.retryTimer);
  clearInterval(active.idleHeartbeat);
  active.meter?.close();
  active.protocol?.close();
  active.transport?.close();
  resetReadings('stale');
  deviceInfo.hidden = true;
  plot?.gap();
}

function stop(active, message, kind) {
  if (session !== active) return;
  session = undefined;
  release(active);
  showStatus(message, kind);
  showMeasurement('');
  if (lastVerified) summary.textContent = lastVerified.caption + ' · Last verified tree';
  setView('strip');
}

function failure(error, phase) {
  if (phase === 'chooser' && error?.name === 'NotFoundError') {
    return 'No device selected. If the list was empty, enable Bluetooth, wake the meter and try Connect by name.';
  }
  if (error?.name === 'SecurityError' || error?.name === 'NotAllowedError') {
    return 'Bluetooth access was blocked. Check this site’s permission, the OS Bluetooth permission and browser policy.';
  }
  if (phase === 'gatt') {
    return 'Could not open the meter GATT service. Close other meter apps, move the meter closer and retry. ' + (error?.message || '');
  }
  return error?.message || 'The connection failed. Try again.';
}

async function choose(useName) {
  if (session || unavailable) return;
  const active = { phase: 'chooser' };
  session = active;
  diagnostic.hidden = true;
  diagnostic.textContent = '';
  showStatus('Select your meter in the browser Bluetooth chooser.');
  updateButtons();
  try {
    const device = await WebBleTransport.requestDevice(navigator.bluetooth, { byName: useName });
    if (session !== active) return;
    active.device = device;
    await openSession(active);
  } catch (error) {
    stop(active, failure(error, active.phase), 'error');
  }
}

async function openSession(active) {
  active.phase = 'gatt';
  showStatus('Connecting and subscribing to meter notifications…');
  active.transport = new WebBleTransport({
    onFragment: bytes => {
      if (session === active) active.protocol.pushFragment(bytes);
    },
    onDisconnect: error => {
      if (session !== active) return;
      if (active.shipping) {
        stop(active, 'Shipping mode enabled. Connect the C & Ω terminals to wake the meter.');
      } else if (active.recovering && active.phase !== 'ready') {
        active.protocol.close(error);
      } else if (active.live && !document.hidden) {
        reconnect(active);
      } else {
        stop(active, error.message);
      }
    },
  });
  active.protocol = new MooshimeterProtocol({
    writeFragment: bytes => active.transport.writeFragment(bytes),
    onDiagnostic: value => {
      if (session !== active) return;
      const detail = typeof value === 'string' ? value :
        Array.from(value, byte => byte.toString(16).padStart(2, '0')).join(' ');
      diagnostic.textContent = 'Meter diagnostic · ' + detail;
      diagnostic.hidden = false;
    },
    onRecord: (path, value) => {
      if (session === active) active.meter?.receive(path, value);
    },
    onError: error => {
      if (!active.recovering || active.phase === 'ready') stop(active, failure(error, active.phase), 'error');
    },
  });
  await active.transport.connect(active.device);
  if (session !== active) return;
  active.phase = 'handshake';
  showStatus('Reading the Config Tree and verifying its CRC32…');
  const result = await active.protocol.handshake();
  if (session !== active) return;

  const deviceName = active.device.name || 'Mooshimeter';
  const nodes = result.nodes.map(node => ({ ...node, typeName: NODE_TYPES[node.type] }));
  const compressedTreeHex = Array.from(result.compressedBytes, byte => byte.toString(16).padStart(2, '0')).join('');
  const payload = { deviceName, crc32: formatCrc(result.crc), compressedTreeHex, nodes };
  const caption = deviceName + ' · CRC32 ' + payload.crc32 + ' · ' + nodes.length + ' nodes';
  lastVerified = { caption, payload };
  tree.textContent = nodes.map(({ id, typeName, name, depth: level }) => {
    const shortcode = id == null ? '  —' : String(id).padStart(3);
    return shortcode + '  ' + '  '.repeat(level) + (name || '(root)') + '  [' + typeName + ']';
  }).join('\n');
  tree.hidden = false;
  summary.textContent = caption;
  download.disabled = false;
  active.nodes = nodes;
  active.phase = 'ready';
  infoName.textContent = deviceName;
  infoName.title = deviceName;
  infoId.textContent = active.device.id || 'Unavailable';
  deviceInfo.hidden = false;
  void loadDeviceDetails(active);
  showStatus('Config Tree CRC32 verified by the meter.', 'ready');
  const heartbeatPath = ['BAT_V', 'PCB_VERSION'].find(path =>
    nodes.some(node => node.path === path && node.id !== null));
  if (heartbeatPath) {
    active.idleHeartbeat = setInterval(async () => {
      if (session !== active || active.meter || document.hidden) return;
      try {
        const value = await active.protocol.read(heartbeatPath);
        if (session === active && heartbeatPath === 'BAT_V') showBattery(value);
      } catch {
        // The protocol reports the timeout and closes the connection.
      }
    }, 8000);
  }
  updateButtons();
}

function formatBattery(value) {
  const volts = Number(value);
  return Number.isFinite(volts) ? volts.toFixed(2) + ' V' : 'Unavailable';
}

function showBattery(value) {
  infoBattery.textContent = formatBattery(value);
}

function loadDeviceDetails(active) {
  const nodes = active.nodes ?? [];
  const read = (path, apply) => {
    if (!nodes.some(node => node.path === path && node.id !== null)) {
      apply(undefined);
      return;
    }
    active.protocol.read(path).then(value => {
      if (session === active) apply(value);
    }).catch(() => {
      if (session === active) apply(undefined);
    });
  };
  read('PCB_VERSION', value => { infoPcb.textContent = value === undefined ? 'Unavailable' : String(value); });
  read('BAT_V', value => { infoBattery.textContent = value === undefined ? 'Unavailable' : formatBattery(value); });
}

function chooserIndex(nodes, parentPath, childPath) {
  const start = nodes.findIndex(node => node.path === parentPath);
  if (start < 0) return -1;
  const depth = nodes[start].depth;
  let index = 0;
  for (let i = start + 1; i < nodes.length && nodes[i].depth > depth; i++) {
    if (nodes[i].depth !== depth + 1) continue;
    if (nodes[i].path === childPath) return index;
    index++;
  }
  return -1;
}

async function enterShippingMode() {
  const active = session;
  if (!active || active.phase !== 'ready' || active.live || active.controlBusy) return;
  const index = chooserIndex(active.nodes ?? [], 'REBOOT', 'REBOOT:SHIPMODE');
  if (index < 0) {
    showMeasurement('This meter does not offer shipping mode.');
    return;
  }
  active.controlBusy = true;
  active.shipping = true;
  updateButtons();
  showMeasurement('Putting the meter into shipping mode…');
  try {
    await active.protocol.write('REBOOT', index);
    if (session === active) showMeasurement('Shipping mode requested. The meter will disconnect.');
  } catch (error) {
    if (session === active) {
      active.shipping = false;
      showMeasurement(error.message);
    }
  } finally {
    active.controlBusy = false;
    if (session === active) updateButtons();
  }
}

function reconnect(active) {
  const device = active.device;
  release(active);
  scheduleRetry(device, 0);
}

function scheduleRetry(device, attempt) {
  const delays = [1000, 2000, 4000, 8000];
  const retry = { phase: 'recovering', recovering: true, device };
  session = retry;
  showMeasurement('');
  showStatus('Connection lost. Reconnecting to the verified meter (' + (attempt + 1) + '/' + delays.length + ')…');
  setView('strip');
  retry.retryTimer = setTimeout(async () => {
    if (session !== retry) return;
    if (document.hidden) {
      stop(retry, 'Connection lost while this page was inactive. Select Connect to try again.');
      return;
    }
    try {
      await openSession(retry);
      if (session !== retry) return;
      retry.recovering = false;
      await runControl(startLive, 'Restoring live readings…');
    } catch (error) {
      if (session !== retry) return;
      release(retry);
      if (attempt + 1 < delays.length) scheduleRetry(device, attempt + 1);
      else stop(retry, 'Could not reconnect. Select Connect to try again. ' + error.message, 'error');
    }
  }, delays[attempt] + Math.round(Math.random() * 250));
}

const optionsCache = new WeakMap();
function populate(select, options, selected) {
  const signature = JSON.stringify(options);
  if (optionsCache.get(select) !== signature) {
    select.replaceChildren(...options.map(({ value, label, disabled }) => {
      const option = document.createElement('option');
      option.value = String(value);
      option.textContent = label;
      option.disabled = Boolean(disabled);
      return option;
    }));
    optionsCache.set(select, signature);
  }
  select.value = String(selected);
}

function applyState(active, state) {
  if (session !== active) return;
  if (active.meterState?.revision !== state.revision) {
    resetReadings('stale');
  }
  active.meterState = state;
  if (state.math.requirement) channels.MATH.meta.textContent = state.math.requirement;
  for (const channel of ['CH1', 'CH2']) {
    const config = state.channels[channel];
    const view = channels[channel];
    populate(view.mode, config.modes, config.mode);
    populate(view.range, config.ranges, config.range);
    const zeroed = Boolean(config.offset);
    view.zero.textContent = zeroed ? 'Clear zero' : 'Zero';
    view.zero.setAttribute('aria-pressed', String(zeroed));
    if (view.scaleBase !== config.unit) {
      view.scaleBase = config.unit;
      view.scale = undefined;
      view.unit.textContent = config.unit || '';
    }
  }
  populate(rate, state.rates, state.rate);
  populate(depth, state.depths, state.depth);
  updateButtons();
}

function smoothReading(reading) {
  const { channel, value, quality, mode, unit, revision, time } = reading;
  const tau = smoothingTimes[smoothing.value];
  if (!tau || quality !== 'valid' || !Number.isFinite(value) || mode === 'continuity') {
    smoothed.delete(channel);
    return value;
  }
  const previous = smoothed.get(channel);
  const elapsed = time - previous?.time;
  const next = previous && previous.revision === revision && previous.mode === mode &&
    previous.unit === unit && elapsed >= 0
    ? previous.value + -Math.expm1(-elapsed / tau) * (value - previous.value)
    : value;
  smoothed.set(channel, { value: next, time, revision, mode, unit });
  return next;
}

function applyReading(active, reading) {
  if (session !== active) return;
  const { channel, quality, unit, value, mode } = reading;
  const view = channels[channel];
  if (!view) return;
  const valid = quality === 'valid' && Number.isFinite(value);
  const displayed = smoothReading(reading);
  if (view.scaleBase !== unit) {
    view.scaleBase = unit;
    view.scale = undefined;
    view.unit.textContent = unit || '';
  }
  if (valid) {
    const formatted = formatDisplay(displayed, unit, view.scale);
    view.scale = formatted.scale;
    view.unit.textContent = formatted.unit;
    view.value.textContent = formatted.padded;
  } else {
    view.value.textContent = quality === 'overload' ? '   OL' : '    —';
  }
  view.value.dataset.quality = quality;
  const label = active.meterState?.channels[channel]?.modes.find(choice => choice.value === mode)?.label;
  if (channel === 'MATH') {
    const requirement = active.meterState?.math?.mode === mode ? active.meterState.math.requirement : '';
    view.meta.textContent = requirement || ({
      valid: MATH_OPTIONS[mode].label,
      overload: 'Over range',
      unavailable: 'Unavailable for these samples.',
      stale: 'Waiting for fresh data',
    })[quality];
  } else {
    view.meta.textContent = quality === 'valid' ? label || '' :
      quality === 'overload' ? 'Over range' : 'Waiting for fresh data';
    updateContinuity(reading);
  }
  chart().reading(reading, displayed);
}

function renderStats(state) {
  plotStats = state;
  const rows = Object.entries(state.channels).filter(([, value]) => value.count);
  const rendered = rows.map(([channel, value]) => {
    const row = document.createElement('tr');
    const { unit, scale } = formatDisplay(Math.max(Math.abs(value.min), Math.abs(value.max)), value.unit);
    const label = document.createElement('th');
    label.scope = 'row';
    label.textContent = (channel === 'MATH' ? MATH_OPTIONS[mathMode].label : channel) +
      (unit ? ' · ' + unit : '');
    row.append(label);
    const values = [value.min, value.max, value.avg].map(number =>
      formatFixed(number / 1000 ** scale).padded);
    for (const text of [...values, String(value.count)]) {
      const cell = document.createElement('td');
      cell.className = 'numeric';
      cell.textContent = text;
      row.append(cell);
    }
    return row;
  });
  if (!rendered.length) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 5;
    cell.textContent = 'Awaiting measurements';
    row.append(cell);
    rendered.push(row);
  }
  stats.replaceChildren(...rendered);
  record.textContent = state.recording ? 'Stop recording' : 'Record CSV';
  record.setAttribute('aria-pressed', String(state.recording));
  if (state.limitReached) showMeasurement('Recording limit reached. Export the captured CSV.');
  updateButtons();
}

function renderHover(point) {
  hover.hidden = !point;
  if (!point) return;
  const value = formatDisplay(point.value, point.unit);
  const time = point.offsetMs === undefined ? new Date(point.time).toISOString().slice(11, 23) + ' UTC' :
    new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 }).format(point.offsetMs) + ' ms';
  hover.textContent = (point.channel === 'MATH' ? MATH_OPTIONS[mathMode].label : point.channel) +
    '  ' + value.text + ' ' + (value.unit || '') + '\n' + time;
  const wrap = element('plot-wrap');
  const x = Math.min(wrap.clientWidth - hover.offsetWidth - 6, point.x + 12);
  const y = point.y - hover.offsetHeight - 10;
  hover.style.left = Math.max(6, x) + 'px';
  hover.style.top = Math.max(6, y < 6 ? point.y + 10 : y) + 'px';
}

function chart() {
  if (!plot) {
    plot = new MeterPlot({ canvas: element('plot'), onStats: renderStats, onHover: renderHover });
    plot.setMathLabel(MATH_OPTIONS[mathMode].label);
  }
  return plot;
}

async function startLive(active) {
  const meter = new MeterSession({
    protocol: active.protocol,
    nodes: active.nodes,
    mathMode,
    onState: state => applyState(active, state),
    onReading: reading => applyReading(active, reading),
    onWaveform: frame => {
      if (session !== active) return;
      chart().waveform(frame);
    },
    onError: error => stop(active, failure(error, active.phase), 'error'),
  });
  active.meter = meter;
  try {
    await meter.initialize();
    await meter.start();
    if (session !== active) return;
    active.live = true;
    showMeasurement('Live readings active.');
  } catch (error) {
    meter.close();
    active.meter = undefined;
    active.meterState = undefined;
    throw error;
  }
}

async function stopLive(active) {
  await active.meter.stop();
  if (session !== active) return;
  active.meter.close();
  active.meter = undefined;
  active.meterState = undefined;
  active.live = false;
  resetReadings('stale');
  plot?.gap();
  setView('strip');
  void loadDeviceDetails(active);
  showMeasurement('Live readings stopped.');
}

async function runControl(action, pending) {
  const active = session;
  if (active?.phase !== 'ready' || active.controlBusy || active.meterState?.busy) return;
  active.controlBusy = true;
  if (pending) showMeasurement(pending);
  updateButtons();
  try {
    await action(active);
    if (session === active && measurementMessage.textContent === pending) showMeasurement('');
  } catch (error) {
    if (session === active) {
      if (active.meterState) applyState(active, active.meterState);
      showMeasurement(error.message);
    }
  } finally {
    active.controlBusy = false;
    if (session === active) updateButtons();
  }
}

function saveFile(name, type, contents) {
  const blob = new Blob([contents], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function silenceContinuity() {
  if (!audio) return;
  audio.targets.clear();
  audio.gain.gain.value = 0;
}

function updateContinuity(reading) {
  if (!audio) return;
  const { channel, value, quality, mode } = reading;
  const wasOn = audio.targets.has(channel);
  if (!document.hidden && mode === 'continuity' &&
      quality === 'valid' && Number.isFinite(value) && Math.abs(value) < (wasOn ? .12 : .10)) {
    audio.targets.add(channel);
  } else {
    audio.targets.delete(channel);
  }
  audio.gain.gain.value = audio.targets.size ? .055 : 0;
}

async function toggleSound() {
  if (audio) {
    const current = audio;
    silenceContinuity();
    audio = undefined;
    sound.textContent = 'Enable continuity tone';
    sound.setAttribute('aria-pressed', 'false');
    await current.context.close();
    return;
  }
  if (typeof AudioContext !== 'function') {
    showMeasurement('Continuity audio is unavailable in this browser.');
    return;
  }
  const context = new AudioContext();
  try {
    await context.resume();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.frequency.value = 720;
    gain.gain.value = 0;
    oscillator.connect(gain).connect(context.destination);
    oscillator.start();
    audio = { context, gain, targets: new Set() };
    sound.textContent = 'Mute continuity tone';
    sound.setAttribute('aria-pressed', 'true');
  } catch (error) {
    await context.close();
    showMeasurement('Could not enable continuity audio: ' + error.message);
  }
}

connect.addEventListener('click', () => choose(false));
byName.addEventListener('click', () => choose(true));
disconnect.addEventListener('click', () => {
  const active = session;
  if (!active) return;
  if (active.phase === 'chooser') {
    stop(active, 'Connection canceled. Dismiss the browser Bluetooth chooser if it is still open.');
  } else if (active.live && !active.controlBusy && !active.meterState?.busy) {
    void (async () => {
      try {
        await runControl(stopLive, 'Stopping the live stream…');
      } finally {
        stop(active, 'Disconnected.');
      }
    })();
  } else {
    stop(active, active.phase === 'ready' ? 'Disconnected.' : 'Connection canceled.');
  }
});

download.addEventListener('click', () => {
  if (!lastVerified) return;
  const { payload } = lastVerified;
  saveFile('mooshimeter-config-' + payload.crc32 + '.json', 'application/json', JSON.stringify(payload, null, 2) + '\n');
});
shipOpen.addEventListener('click', () => shipDialog.showModal());
shipDialog.addEventListener('close', () => {
  const confirmed = shipDialog.returnValue === 'ship';
  shipDialog.returnValue = '';
  if (confirmed) void enterShippingMode();
});
live.addEventListener('click', () => runControl(session?.live ? stopLive : startLive, session?.live ? 'Stopping the live stream…' : 'Reading the meter settings…'));
for (const channel of ['CH1', 'CH2']) {
  const view = channels[channel];
  view.mode.addEventListener('change', () => runControl(active => active.meter.setMode(channel, view.mode.value), 'Changing input…'));
  view.range.addEventListener('change', () => runControl(active => active.meter.setRange(channel, view.range.value), 'Changing range…'));
  view.zero.addEventListener('click', () => runControl(active => active.meter.zero(channel), 'Updating relative zero…'));
}
rate.addEventListener('change', () => runControl(active => active.meter.setRate(rate.value), 'Changing sample rate…'));
depth.addEventListener('change', () => runControl(active => active.meter.setDepth(depth.value), 'Changing buffer depth…'));
strip.addEventListener('click', () => runControl(async active => {
  await active.meter.setWaveform(false);
  if (session === active) setView('strip');
}, 'Restoring numeric streaming…'));
waveform.addEventListener('click', () => runControl(async active => {
  await active.meter.setWaveform(true);
  if (session === active) setView('waveform');
}, 'Preparing waveform capture…'));
capture.addEventListener('click', () => runControl(async active => {
  await active.meter.captureWaveform();
  if (session === active) showMeasurement('Waveform captured.');
}, 'Capturing one waveform block…'));
hold.addEventListener('click', () => {
  holdChart = !holdChart;
  chart().setHold(holdChart);
  hold.setAttribute('aria-pressed', String(holdChart));
  hold.textContent = holdChart ? 'Resume chart' : 'Hold chart';
});
clear.addEventListener('click', () => {
  chart().clear();
  holdChart = false;
  hold.setAttribute('aria-pressed', 'false');
  hold.textContent = 'Hold chart';
});
record.addEventListener('click', () => {
  if (plotStats.recording) chart().stopRecording();
  else chart().startRecording();
});
exportCsv.addEventListener('click', () => {
  saveFile('mooshimeter-' + new Date().toISOString().replaceAll(':', '-') + '.csv',
    'text/csv;charset=utf-8', chart().exportCsv());
});
smoothing.addEventListener('change', () => smoothed.clear());
mathSelect.addEventListener('change', () => {
  smoothed.delete('MATH');
  mathMode = mathSelect.value;
  const option = MATH_OPTIONS[mathMode];
  const view = channels.MATH;
  view.value.textContent = '    —';
  view.unit.textContent = option.unit;
  view.meta.textContent = 'Waiting for fresh data';
  plot?.setMathLabel(option.label);
  session?.meter?.setMathMode(mathMode);
});
sound?.addEventListener('click', () => { void toggleSound(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) silenceContinuity();
});
showStatus(unavailable || 'Ready to select a Mooshimeter.', unavailable ? 'error' : '');
populate(mathSelect, Object.entries(MATH_OPTIONS).map(([value, { label }]) => ({ value, label })), mathMode);
updateButtons();
