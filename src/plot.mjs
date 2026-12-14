const CHANNELS = ['CH1', 'CH2', 'MATH'];
const COLORS = ['#82e1c1', '#8eb7ff', '#ffbd7f'];
const HISTORY_LIMIT = 4096;
const RECORDING_LIMIT = 50_000;
const HISTORY_MS = 30_000;
const columns = ['kind', 'time_utc', 'timestamp_quality', 'segment', 'channel', 'mode',
  'range', 'rate_hz', 'depth', 'value', 'unit', 'quality', 'block', 'sample_index'];

function csvCell(value) {
  if (value == null) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  let text = String(value);
  if (/^\s*[=+\-@]/.test(text) || /^[\t\r\n]/.test(text)) text = "'" + text;
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

class History {
  items = new Array(HISTORY_LIMIT);
  cursor = 0;
  count = 0;

  add(value) {
    this.items[this.cursor] = value;
    this.cursor = (this.cursor + 1) % HISTORY_LIMIT;
    this.count = Math.min(this.count + 1, HISTORY_LIMIT);
  }

  *[Symbol.iterator]() {
    for (let i = 0; i < this.count; i++) {
      yield this.items[(this.cursor - this.count + i + HISTORY_LIMIT) % HISTORY_LIMIT];
    }
  }
}

export class MeterPlot {
  #canvas;
  #context;
  #onStats;
  #onHover;
  #resize;
  #pointer;
  #mathLabel = 'Real Power';
  #request = null;
  #histories = new Map();
  #stats = {};
  #segment = 0;
  #revision;
  #latest = 0;
  #frame;
  #view = 'strip';
  #held;
  #rows = [];
  #recording = false;
  #limitReached = false;
  #block = 0;

  constructor({ canvas, onStats = () => {}, onHover = () => {} }) {
    this.#canvas = canvas;
    this.#context = canvas.getContext('2d');
    this.#onStats = onStats;
    this.#onHover = onHover;
    this.#resize = new ResizeObserver(() => this.#schedule());
    this.#resize.observe(canvas);
    canvas.addEventListener('pointermove', this.#movePointer);
    canvas.addEventListener('pointerleave', this.#leavePointer);
    canvas.addEventListener('pointercancel', this.#leavePointer);
    this.#schedule();
  }

  reading(reading, displayed = reading.value) {
    const { channel, value, unit, time, revision, quality, mode, range, rate, depth } = reading;
    if (!CHANNELS.includes(channel) || !Number.isFinite(time)) return;
    this.#updateRevision(revision, time);
    const valid = Number.isFinite(value) && (quality == null || ['ok', 'valid', 'good', 'fresh'].includes(quality));
    const history = this.#histories.get(channel) ?? new History();
    this.#histories.set(channel, history);
    history.add({ time, value: valid ? displayed : null, unit, segment: this.#segment });
    this.#latest = Math.max(this.#latest, time);
    if (valid) {
      const old = this.#stats[channel];
      this.#stats[channel] = old?.unit === unit ? {
        min: Math.min(old.min, value), max: Math.max(old.max, value),
        avg: old.avg + (value - old.avg) / (old.count + 1), count: old.count + 1, unit,
      } : { min: value, max: value, avg: value, count: 1, unit };
    }
    this.#record(['reading', new Date(time).toISOString(), 'arrival', this.#segment, channel, mode,
      range, rate, depth, valid ? value : null, unit, quality ?? 'valid']);
    this.#schedule();
  }

  waveform(frame) {
    if (!Number.isFinite(frame.time) || !Number.isFinite(frame.rate) || frame.rate <= 0) return;
    this.#updateRevision(frame.revision, frame.time);
    this.#frame = frame;
    const block = ++this.#block;
    if (this.#recording) {
      for (const [channel, trace] of Object.entries(frame.channels)) {
        const { values, unit, mode, range } = trace;
        for (let i = 0; i < values.length && this.#recording; i++) {
          const time = frame.time - (values.length - 1 - i) * 1000 / frame.rate;
          this.#record(['waveform', new Date(time).toISOString(), 'estimated', this.#segment,
            channel, mode, range, frame.rate, values.length, values[i], unit, 'valid', block, i]);
        }
      }
    }
    this.#schedule();
  }

  setView(view) {
    this.#view = view;
    this.#schedule();
  }

  setMathLabel(label) {
    if (this.#mathLabel === label) return;
    this.#mathLabel = label;
    this.#histories.delete('MATH');
    delete this.#stats.MATH;
    // Keep the held primary traces while removing the old math series.
    if (this.#held) this.#held.strip = this.#held.strip.filter(trace => trace.channel !== 'MATH');
    this.#schedule();
  }

  setHold(held) {
    this.#held = held ? this.#snapshot() : undefined;
    this.#schedule();
  }

  gap(time = Date.now()) {
    this.#segment++;
    this.#stats = {};
    this.#frame = undefined;
    this.#record(['gap', new Date(time).toISOString(), 'host', this.#segment]);
    this.#schedule();
  }

  clear() {
    this.#histories.clear();
    this.#latest = 0;
    this.#held = undefined;
    this.gap();
  }

  startRecording() {
    if (this.#recording) return;
    this.#rows = [];
    this.#limitReached = false;
    this.#recording = true;
    this.#schedule();
  }

  stopRecording() {
    this.#recording = false;
    this.#schedule();
  }

  exportCsv() {
    return [columns.join(','), ...this.#rows].join('\r\n') + '\r\n';
  }

  dispose() {
    this.#resize.disconnect();
    this.#canvas.removeEventListener('pointermove', this.#movePointer);
    this.#canvas.removeEventListener('pointerleave', this.#leavePointer);
    this.#canvas.removeEventListener('pointercancel', this.#leavePointer);
    if (this.#request !== null) cancelAnimationFrame(this.#request);
    this.#request = null;
  }

  #movePointer = event => {
    const { left, top } = this.#canvas.getBoundingClientRect();
    this.#pointer = { x: event.clientX - left, y: event.clientY - top };
    this.#schedule();
  };

  #leavePointer = () => {
    this.#pointer = undefined;
    this.#schedule();
  };

  #updateRevision(revision, time) {
    if (revision === undefined || revision === this.#revision) return;
    if (this.#revision !== undefined) this.gap(time);
    this.#revision = revision;
  }

  #record(row) {
    if (!this.#recording) return;
    this.#rows.push(columns.map((_, index) => csvCell(row[index])).join(','));
    if (this.#rows.length < RECORDING_LIMIT) return;
    this.#limitReached = true;
    this.#recording = false;
  }

  #schedule() {
    if (this.#request !== null) return;
    this.#request = requestAnimationFrame(() => {
      this.#request = null;
      this.#onStats({ channels: { ...this.#stats }, recording: this.#recording,
        rows: this.#rows.length, limitReached: this.#limitReached });
      this.#draw(this.#held ?? this.#snapshot());
    });
  }

  #snapshot() {
    const start = this.#latest - HISTORY_MS;
    const strip = CHANNELS.map(channel => {
      const history = this.#histories.get(channel);
      const points = history ? [...history].filter(point => point.time >= start) : [];
      const unit = points.at(-1)?.unit;
      return { channel, unit, points: points.map(point => ({
        x: (point.time - start) / HISTORY_MS,
        time: point.time,
        value: point.unit === unit ? point.value : null,
        segment: point.segment,
      })) };
    });
    return { strip, waveform: this.#frame };
  }

  #draw(snapshot) {
    const { width, height } = this.#canvas.getBoundingClientRect();
    if (width < 1 || height < 1 || !this.#context) {
      this.#onHover(null);
      return;
    }
    const scale = Math.min(globalThis.devicePixelRatio || 1, 3);
    const pixelsWide = Math.round(width * scale);
    const pixelsHigh = Math.round(height * scale);
    if (this.#canvas.width !== pixelsWide) this.#canvas.width = pixelsWide;
    if (this.#canvas.height !== pixelsHigh) this.#canvas.height = pixelsHigh;
    const ctx = this.#context;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = '12px ui-monospace, monospace';
    let traces = snapshot.strip;
    let axis = 'Last 30 s';
    if (this.#view === 'waveform') {
      const frame = snapshot.waveform;
      const count = Math.max(1, ...Object.values(frame?.channels ?? {}).map(trace => trace.values.length));
      axis = frame ? ((count - 1) * 1000 / frame.rate).toPrecision(3) + ' ms capture' : 'Waveform';
      traces = CHANNELS.map(channel => {
        const trace = frame?.channels[channel];
        return { channel, unit: trace?.unit, points: trace ? Array.from(trace.values, (value, index) => ({
          x: index / Math.max(1, count - 1), value, segment: 0,
          offsetMs: index * 1000 / frame.rate,
        })) : [] };
      });
    }
    traces = traces.filter(trace => trace.points.some(point => Number.isFinite(point.value)));
    ctx.fillStyle = '#abc0bd';
    ctx.fillText(axis, 12, height - 7);
    if (!traces.length) {
      ctx.fillText('Waiting for data', 12, 22);
      this.#onHover(null);
      return;
    }
    const panel = (height - 24) / traces.length;
    let hovering = null;
    traces.forEach((trace, index) => {
      const point = this.#drawTrace(trace, width, index * panel, panel);
      if (point) hovering = point;
    });
    this.#onHover(hovering);
  }

  #drawTrace({ channel, unit, points }, width, top, height) {
    const ctx = this.#context;
    const values = points.map(point => point.value).filter(Number.isFinite);
    const low = Math.min(...values);
    const high = Math.max(...values);
    const padding = (high - low || Math.abs(high) || 1) * 0.07;
    const left = Math.min(86, width * 0.35);
    const span = Math.max(1, width - left - 12);
    const y = value => top + 16 + (high + padding - value) / (high - low + 2 * padding) * Math.max(1, height - 22);
    const color = COLORS[CHANNELS.indexOf(channel)];
    ctx.fillStyle = color;
    const label = channel === 'MATH' ? this.#mathLabel : channel;
    ctx.fillText(label + (unit ? ' · ' + unit : ''), 12, top + 12, left - 15);
    ctx.fillStyle = '#abc0bd';
    ctx.fillText(high.toPrecision(4), 12, top + 29);
    if (height > 53) ctx.fillText(low.toPrecision(4), 12, top + height - 7);
    ctx.strokeStyle = '#36494d';
    ctx.strokeRect(left, top + 15, span, Math.max(1, height - 20));
    ctx.strokeStyle = color;
    ctx.beginPath();
    let bucket;
    let previousSegment;
    const draw = () => {
      if (!bucket) return;
      const x = left + bucket.x + 0.5;
      if (previousSegment !== bucket.segment) ctx.moveTo(x, y(bucket.first));
      else ctx.lineTo(x, y(bucket.first));
      ctx.lineTo(x, y(bucket.min));
      ctx.lineTo(x, y(bucket.max));
      ctx.lineTo(x, y(bucket.last) + (bucket.min === bucket.max ? 0.5 : 0));
      previousSegment = bucket.segment;
      bucket = undefined;
    };
    for (const point of points) {
      if (!Number.isFinite(point.value)) {
        draw();
        previousSegment = undefined;
        continue;
      }
      const x = Math.min(span - 1, Math.floor(point.x * span));
      if (!bucket || bucket.x !== x || bucket.segment !== point.segment) {
        draw();
        bucket = { x, segment: point.segment, first: point.value, last: point.value,
          min: point.value, max: point.value };
      } else {
        bucket.last = point.value;
        bucket.min = Math.min(bucket.min, point.value);
        bucket.max = Math.max(bucket.max, point.value);
      }
    }
    draw();
    ctx.stroke();

    const pointer = this.#pointer;
    if (!pointer || pointer.x < left || pointer.x > left + span ||
        pointer.y < top || pointer.y >= top + height) return null;
    const fraction = (pointer.x - left) / span;
    let nearest;
    let distance = Infinity;
    for (const point of points) {
      const difference = Math.abs(point.x - fraction);
      if (difference < distance) {
        nearest = point;
        distance = difference;
      }
    }
    if (!nearest || !Number.isFinite(nearest.value) ||
        (this.#view === 'strip' && distance * span > 14)) return null;

    const x = left + nearest.x * span;
    const py = y(nearest.value);
    ctx.strokeStyle = '#abc0bd';
    ctx.beginPath();
    ctx.moveTo(x, top + 16);
    ctx.lineTo(x, top + height - 6);
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, py, 3, 0, Math.PI * 2);
    ctx.fill();
    return { channel, unit, ...nearest, x, y: py };
  }
}
