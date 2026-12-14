export const METER_SERVICE = '1bc5ffa0-0200-62ab-e411-f254e005dbd4';
export const METER_SERIN = '1bc5ffa1-0200-62ab-e411-f254e005dbd4';
export const METER_SEROUT = '1bc5ffa2-0200-62ab-e411-f254e005dbd4';

const owners = new WeakMap();

export class WebBleTransport {
  #device;
  #writer;
  #reader;
  #write;
  #closed = false;
  #cancelConnect;
  #operations = Promise.resolve();

  constructor({ onFragment, onDisconnect }) {
    this.onFragment = onFragment;
    this.onDisconnect = onDisconnect;
  }

  static requestDevice(bluetooth, { byName = false } = {}) {
    return bluetooth.requestDevice(byName ? {
      filters: [{ namePrefix: 'Mooshimeter' }],
      optionalServices: [METER_SERVICE],
    } : { filters: [{ services: [METER_SERVICE] }] });
  }

  async connect(device) {
    if (this.#closed || this.#device) throw new Error('Create a new transport session before connecting.');
    if (!device.gatt) throw new Error('The selected device does not expose a Bluetooth GATT server.');
    if (owners.has(device)) throw new Error('A connection to this device is already in progress.');
    this.#device = device;
    owners.set(device, this);
    device.addEventListener('gattserverdisconnected', this.#handleDisconnect);
    const cancelled = new Promise((_, reject) => {
      this.#cancelConnect = reject;
    });
    const timer = setTimeout(() => {
      this.close(new Error('Timed out connecting to the meter or discovering its GATT characteristics.'));
    }, 15000);
    try {
      await Promise.race([this.#discover(device), cancelled]);
    } catch (error) {
      this.close(error);
      throw error;
    } finally {
      clearTimeout(timer);
      this.#cancelConnect = undefined;
    }
  }

  async #discover(device) {
    const server = await device.gatt.connect();
    if (this.#closed) {
      // A connect operation can finish after it was cancelled.
      if (!owners.has(device) && server.connected) server.disconnect();
      this.#requireOpen();
    }
    let service;
    try {
      service = await server.getPrimaryService(METER_SERVICE);
    } catch (error) {
      if (error.name !== 'NotFoundError') throw error;
      throw new Error('Mooshimeter service not found. Check that the meter is running application firmware.', {
        cause: error,
      });
    }
    this.#requireOpen();
    try {
      this.#writer = await service.getCharacteristic(METER_SERIN);
      this.#requireOpen();
      this.#reader = await service.getCharacteristic(METER_SEROUT);
    } catch (error) {
      if (error.name !== 'NotFoundError') throw error;
      throw new Error('The meter is missing its Config Tree characteristics. Check its firmware version.', {
        cause: error,
      });
    }
    this.#requireOpen();

    if (this.#writer.properties.write && typeof this.#writer.writeValueWithResponse === 'function') {
      this.#write = bytes => this.#writer.writeValueWithResponse(bytes);
    } else if (this.#writer.properties.writeWithoutResponse &&
               typeof this.#writer.writeValueWithoutResponse === 'function') {
      this.#write = bytes => this.#writer.writeValueWithoutResponse(bytes);
    } else {
      throw new Error('No supported GATT write method is available for METER_SERIN.');
    }
    if (!this.#reader.properties.notify) {
      throw new Error('The meter does not advertise notifications on METER_SEROUT.');
    }
    this.#reader.addEventListener('characteristicvaluechanged', this.#handleNotification);
    await this.#reader.startNotifications();
    this.#requireOpen();
  }

  writeFragment(bytes) {
    if (bytes.length < 2 || bytes.length > 20) {
      return Promise.reject(new Error('A meter BLE fragment must contain 2 to 20 bytes.'));
    }
    const operation = this.#operations.then(() => {
      this.#requireOpen();
      if (!this.#write) throw new Error('The meter GATT characteristics are not ready.');
      return this.#write(bytes);
    });
    this.#operations = operation.catch(error => this.close(error));
    return operation;
  }

  close(error = new Error('Bluetooth connection cancelled.')) {
    if (this.#closed) return;
    this.#closed = true;
    this.#cancelConnect?.(error);
    this.#reader?.removeEventListener('characteristicvaluechanged', this.#handleNotification);
    if (!this.#device) return;
    this.#device.removeEventListener('gattserverdisconnected', this.#handleDisconnect);
    if (owners.get(this.#device) === this) {
      owners.delete(this.#device);
      if (this.#device.gatt.connected) this.#device.gatt.disconnect();
    }
  }

  #requireOpen() {
    if (this.#closed || !this.#device?.gatt.connected) {
      throw new Error('The meter Bluetooth connection is closed.');
    }
  }

  #handleDisconnect = () => {
    if (this.#closed) return;
    const error = new Error('The meter disconnected. Reconnect to request a fresh Config Tree.');
    this.close(error);
    this.onDisconnect(error);
  };

  #handleNotification = event => {
    const value = event.target.value;
    if (this.#closed || !value) return;
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    this.onFragment(bytes.slice());
  };
}
