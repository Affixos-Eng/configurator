/*
 * Web Bluetooth transport for SMP. Browser only (Chrome/Edge over HTTPS or localhost).
 *
 * NOTE (firmware behaviour): the device reboots as soon as the client
 * disconnects without an SMP reset, so never disconnect mid-session unless
 * you mean to abort.
 */
(function (root) {
  'use strict';
  const smp = root.Affixos.smp;

  const DFU_NAME_PREFIX = 'UWB-DFU-';

  class BleSmpTransport {
    constructor({ writeSize = 140, onDisconnect = () => {} } = {}) {
      this.device = null; this.char = null; this.client = null;
      this.writeSize = writeSize;
      this.onDisconnect = onDisconnect;
      this._onNotify = (e) => {
        const v = e.target.value;
        if (this.client) this.client.onNotification(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
      };
      this._onGattDisconnect = () => {
        if (this.client) this.client.abortAll(new Error('Bluetooth link dropped'));
        this.char = null;
        this.onDisconnect();
      };
    }

    static isSupported() { return typeof navigator !== 'undefined' && !!navigator.bluetooth; }
    get connected() { return !!(this.device && this.device.gatt && this.device.gatt.connected); }
    get name() { return this.device ? (this.device.name || '(unnamed)') : ''; }

    async connect() {
      this.device = await navigator.bluetooth.requestDevice({
        filters: [{ services: [smp.SMP_SERVICE_UUID] }, { namePrefix: DFU_NAME_PREFIX }],
        optionalServices: [smp.SMP_SERVICE_UUID],
      });
      this.device.addEventListener('gattserverdisconnected', this._onGattDisconnect);
      const server = await this.device.gatt.connect();
      let service;
      try {
        service = await server.getPrimaryService(smp.SMP_SERVICE_UUID);
      } catch (e) {
        try { server.disconnect(); } catch (_) {}
        const err = new Error('Connected, but the device does not expose the SMP service. It is probably not in DFU mode ' +
          '(or the OS cached its earlier config-mode GATT table: toggle Bluetooth off/on or forget the device, then re-enter DFU mode).');
        err.name = 'NoSmpService';
        throw err;
      }
      this.char = await service.getCharacteristic(smp.SMP_CHAR_UUID);
      const props = this.char.properties;
      this._useNoRsp = !!props.writeWithoutResponse;
      this.client = new smp.SmpClient({
        write: (b) => this._write(b),
        writeSize: this.writeSize,
      });
      this.char.addEventListener('characteristicvaluechanged', this._onNotify);
      await this.char.startNotifications();
      return this.client;
    }

    _write(bytes) {
      if (!this.char) return Promise.reject(new Error('Not connected'));
      if (this._useNoRsp && this.char.writeValueWithoutResponse) return this.char.writeValueWithoutResponse(bytes);
      return this.char.writeValueWithResponse ? this.char.writeValueWithResponse(bytes) : this.char.writeValue(bytes);
    }

    setWriteSize(n) { this.writeSize = n; if (this.client) this.client.writeSize = n; }

    disconnect() {
      if (this.device && this.device.gatt && this.device.gatt.connected) this.device.gatt.disconnect();
    }
  }

  root.Affixos.BleSmpTransport = BleSmpTransport;
  root.Affixos.DFU_NAME_PREFIX = DFU_NAME_PREFIX;
})(self);
