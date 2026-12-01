/*
 * Flipper Zero RPC über Bluetooth (Web Bluetooth) – ohne Abhängigkeiten.
 *
 * Der Flipper spricht über Bluetooth sein "RPC"-Protokoll: Protobuf-Nachrichten,
 * jeweils mit vorangestellter Länge (varint). Hier ist nur der Teil umgesetzt,
 * den die App braucht: Dateien auflisten/lesen/schreiben/löschen, Apps starten
 * und Tasten am Flipper drücken.
 */
(function (root) {
  'use strict';

  const enc = new TextEncoder();
  const dec = new TextDecoder();

  // Bluetooth-Kennungen des "Serial"-Dienstes im Flipper
  const BLE_UUID = {
    service: '8fe5b3d5-2e7f-4a98-2a48-7acc60fe0000',
    fromFlipper: '19ed82ae-ed21-4c9d-4145-228e61fe0000', // Flipper -> Handy (indicate)
    toFlipper: '19ed82ae-ed21-4c9d-4145-228e62fe0000', // Handy -> Flipper (write)
    flow: '19ed82ae-ed21-4c9d-4145-228e63fe0000', // freier Puffer im Flipper (uint32, big endian)
  };

  // Feldnummern in PB_Main (flipper.proto)
  const FIELD = {
    empty: 4,
    pingRequest: 5,
    pingResponse: 6,
    listRequest: 7,
    listResponse: 8,
    readRequest: 9,
    readResponse: 10,
    writeRequest: 11,
    deleteRequest: 12,
    mkdirRequest: 13,
    appStartRequest: 16,
    appLockStatusRequest: 17,
    appLockStatusResponse: 18,
    guiInputRequest: 23,
  };

  const STATUS = {
    OK: 0,
    NOT_IMPLEMENTED: 3,
    STORAGE_EXIST: 6,
    STORAGE_NOT_EXIST: 7,
    STORAGE_ALREADY_OPEN: 13,
    APP_CANT_START: 16,
    APP_SYSTEM_LOCKED: 17,
  };

  const STATUS_TEXT = {
    1: 'Allgemeiner Fehler am Flipper',
    2: 'Flipper konnte die Anfrage nicht lesen',
    3: 'Wird von dieser Flipper-Firmware nicht unterstützt',
    4: 'Flipper ist gerade beschäftigt',
    5: 'SD-Karte nicht bereit (steckt eine im Flipper?)',
    6: 'Datei oder Ordner gibt es schon',
    7: 'Datei oder Ordner nicht gefunden',
    8: 'Ungültige Angabe',
    9: 'Zugriff verweigert',
    10: 'Ungültiger Dateiname',
    11: 'Interner Speicherfehler',
    12: 'Nicht unterstützt',
    13: 'Datei ist am Flipper gerade geöffnet (z. B. in Bad USB)',
    14: 'Befehl wurde unterbrochen',
    15: 'Ungültige Angaben',
    16: 'App konnte am Flipper nicht gestartet werden',
    17: 'Am Flipper ist gerade eine andere App offen',
    18: 'Ordner ist nicht leer',
  };

  const KEY = { UP: 0, DOWN: 1, RIGHT: 2, LEFT: 3, OK: 4, BACK: 5 };
  const INPUT = { PRESS: 0, RELEASE: 1, SHORT: 2, LONG: 3 };

  class RpcError extends Error {
    constructor(code) {
      super(STATUS_TEXT[code] || 'Flipper-Fehlercode ' + code);
      this.name = 'RpcError';
      this.code = code;
    }
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function concat(chunks) {
    let len = 0;
    for (const c of chunks) len += c.length;
    const out = new Uint8Array(len);
    let o = 0;
    for (const c of chunks) {
      out.set(c, o);
      o += c.length;
    }
    return out;
  }

  // ---------------------------------------------------------------- Protobuf

  function varintBytes(v) {
    const out = [];
    v = Number(v);
    while (v > 127) {
      out.push((v % 128) | 128);
      v = Math.floor(v / 128);
    }
    out.push(v);
    return Uint8Array.from(out);
  }

  /** Liest ein varint ab pos. Gibt [wert, neuePos] zurück oder null, wenn die Daten noch nicht reichen. */
  function readVarint(buf, pos) {
    let result = 0;
    let mul = 1;
    for (let i = 0; i < 10; i++) {
      if (pos >= buf.length) return null;
      const b = buf[pos++];
      result += (b & 127) * mul;
      if (!(b & 128)) return [result, pos];
      mul *= 128;
    }
    throw new Error('Protobuf: varint zu lang');
  }

  class PbWriter {
    constructor() {
      this.parts = [];
    }
    raw(u8) {
      this.parts.push(u8);
      return this;
    }
    key(field, wireType) {
      return this.raw(varintBytes(field * 8 + wireType));
    }
    /** uint32/enum/bool – Nullwerte werden wie in proto3 weggelassen */
    uint(field, v) {
      if (v) this.key(field, 0).raw(varintBytes(v));
      return this;
    }
    bool(field, v) {
      return this.uint(field, v ? 1 : 0);
    }
    bytes(field, u8) {
      return this.key(field, 2).raw(varintBytes(u8.length)).raw(u8);
    }
    string(field, s) {
      return s ? this.bytes(field, enc.encode(s)) : this;
    }
    message(field, writer) {
      return this.bytes(field, writer.finish());
    }
    finish() {
      return concat(this.parts);
    }
  }

  /** Zerlegt eine Protobuf-Nachricht in Map<feldnummer, wert[]> */
  function pbDecode(buf) {
    const fields = new Map();
    let pos = 0;
    while (pos < buf.length) {
      let r = readVarint(buf, pos);
      if (!r) throw new Error('Protobuf: abgeschnittene Daten');
      const field = Math.floor(r[0] / 8);
      const wireType = r[0] % 8;
      pos = r[1];
      let val;
      if (wireType === 0) {
        r = readVarint(buf, pos);
        if (!r) throw new Error('Protobuf: abgeschnittene Daten');
        val = r[0];
        pos = r[1];
      } else if (wireType === 2) {
        r = readVarint(buf, pos);
        if (!r || r[1] + r[0] > buf.length) throw new Error('Protobuf: abgeschnittene Daten');
        val = buf.subarray(r[1], r[1] + r[0]);
        pos = r[1] + r[0];
      } else if (wireType === 1) {
        pos += 8;
        continue;
      } else if (wireType === 5) {
        pos += 4;
        continue;
      } else {
        throw new Error('Protobuf: unbekannter Typ ' + wireType);
      }
      if (!fields.has(field)) fields.set(field, []);
      fields.get(field).push(val);
    }
    return fields;
  }

  function one(fields, n, fallback) {
    const v = fields.get(n);
    return v ? v[v.length - 1] : fallback;
  }

  /** PB_Main mit Längen-Präfix */
  function encodeFrame(commandId, hasNext, field, content, status) {
    const body = new PbWriter()
      .uint(1, commandId)
      .uint(2, status || 0)
      .bool(3, hasNext)
      .message(field, content || new PbWriter())
      .finish();
    return concat([varintBytes(body.length), body]);
  }

  function decodeMain(body) {
    const f = pbDecode(body);
    const msg = {
      commandId: one(f, 1, 0),
      status: one(f, 2, 0),
      hasNext: !!one(f, 3, 0),
      field: null,
      content: new Uint8Array(0),
    };
    for (const [n, vals] of f) {
      if (n >= 4) {
        msg.field = n;
        msg.content = vals[vals.length - 1];
      }
    }
    return msg;
  }

  function decodeFile(buf) {
    const f = pbDecode(buf);
    return {
      isDir: one(f, 1, 0) === 1,
      name: f.has(2) ? dec.decode(one(f, 2)) : '',
      size: one(f, 3, 0),
      data: one(f, 4, new Uint8Array(0)),
    };
  }

  // ------------------------------------------------------------------ RPC

  class FlipperRpc {
    constructor(transport) {
      this.t = transport;
      this.nextId = 1;
      this.pending = new Map();
      this.rx = new Uint8Array(0);
      this.onClose = null;
      transport.onData = (u8) => this._onData(u8);
      transport.onClose = () => {
        this._failAll(new Error('Verbindung zum Flipper getrennt'));
        if (this.onClose) this.onClose();
      };
    }

    _onData(u8) {
      const buf = concat([this.rx, u8]);
      let pos = 0;
      for (;;) {
        const r = readVarint(buf, pos);
        if (!r) break;
        const end = r[1] + r[0];
        if (end > buf.length) break;
        const body = buf.subarray(r[1], end);
        pos = end;
        let msg;
        try {
          msg = decodeMain(body);
        } catch (e) {
          console.warn('Konnte Antwort nicht lesen', e);
          continue;
        }
        this._dispatch(msg);
      }
      this.rx = buf.slice(pos);
    }

    _dispatch(msg) {
      const p = this.pending.get(msg.commandId);
      if (!p) return;
      if (msg.status !== STATUS.OK) {
        this._finish(msg.commandId);
        p.reject(new RpcError(msg.status));
        return;
      }
      p.parts.push(msg);
      p.arm();
      if (!msg.hasNext) {
        this._finish(msg.commandId);
        p.resolve(p.parts);
      }
    }

    _finish(id) {
      const p = this.pending.get(id);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(id);
      }
    }

    _failAll(err) {
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      this.rx = new Uint8Array(0);
    }

    /**
     * Schickt einen Befehl. `contents` darf ein Array sein: dann wird er in
     * mehreren Teilen (has_next) mit derselben command_id gesendet.
     * Liefert alle Antwortteile.
     */
    request(field, contents, timeoutMs) {
      const list = Array.isArray(contents) ? contents : [contents];
      const id = this.nextId++;
      if (this.nextId > 0xfffffff) this.nextId = 1;
      timeoutMs = timeoutMs || 15000;
      return new Promise((resolve, reject) => {
        const p = { parts: [], resolve, reject, timer: null };
        p.arm = () => {
          clearTimeout(p.timer);
          p.timer = setTimeout(() => {
            this.pending.delete(id);
            reject(new Error('Der Flipper antwortet nicht (Zeitüberschreitung)'));
          }, timeoutMs);
        };
        p.arm();
        this.pending.set(id, p);
        (async () => {
          for (let i = 0; i < list.length; i++) {
            if (!this.pending.has(id)) return; // Flipper hat schon mit Fehler geantwortet
            await this.t.write(encodeFrame(id, i < list.length - 1, field, list[i]));
            p.arm();
          }
        })().catch((e) => {
          this._finish(id);
          reject(e);
        });
      });
    }

    async ping() {
      await this.request(FIELD.pingRequest, new PbWriter(), 8000);
    }

    async list(path) {
      const parts = await this.request(FIELD.listRequest, new PbWriter().string(1, path));
      const files = [];
      for (const m of parts) {
        if (m.field !== FIELD.listResponse) continue;
        for (const raw of pbDecode(m.content).get(1) || []) {
          const f = decodeFile(raw);
          files.push({ name: f.name, isDir: f.isDir, size: f.size });
        }
      }
      return files;
    }

    async read(path) {
      const parts = await this.request(FIELD.readRequest, new PbWriter().string(1, path));
      const chunks = [];
      for (const m of parts) {
        if (m.field !== FIELD.readResponse) continue;
        const f = pbDecode(m.content);
        if (f.has(1)) chunks.push(decodeFile(one(f, 1)).data);
      }
      return concat(chunks);
    }

    async readText(path) {
      return dec.decode(await this.read(path));
    }

    /** Schreibt (überschreibt) eine Datei. Große Dateien gehen in 512-Byte-Teilen raus. */
    async write(path, data) {
      if (typeof data === 'string') data = enc.encode(data);
      const CHUNK = 512;
      const count = Math.max(1, Math.ceil(data.length / CHUNK));
      const contents = [];
      for (let i = 0; i < count; i++) {
        const file = new PbWriter().bytes(4, data.subarray(i * CHUNK, (i + 1) * CHUNK));
        contents.push(new PbWriter().string(1, path).message(2, file));
      }
      await this.request(FIELD.writeRequest, contents, 20000);
    }

    async remove(path, recursive) {
      await this.request(FIELD.deleteRequest, new PbWriter().string(1, path).bool(2, recursive));
    }

    async mkdir(path) {
      await this.request(FIELD.mkdirRequest, new PbWriter().string(1, path));
    }

    async startApp(name, args) {
      await this.request(FIELD.appStartRequest, new PbWriter().string(1, name).string(2, args || ''));
    }

    /** true, wenn am Flipper gerade eine App läuft */
    async isLocked() {
      const parts = await this.request(FIELD.appLockStatusRequest, new PbWriter(), 8000);
      for (const m of parts) {
        if (m.field === FIELD.appLockStatusResponse) return one(pbDecode(m.content), 1, 0) === 1;
      }
      return false;
    }

    /** Drückt eine Taste am Flipper (kurz oder lang) */
    async pressKey(key, long) {
      const send = (type) =>
        this.request(FIELD.guiInputRequest, new PbWriter().uint(1, key).uint(2, type), 8000);
      await send(INPUT.PRESS);
      await send(long ? INPUT.LONG : INPUT.SHORT);
      await send(INPUT.RELEASE);
    }
  }

  // ------------------------------------------------------- Bluetooth-Verbindung

  const BLE_CHUNK = 128; // Bytes pro Bluetooth-Schreibvorgang (sicher unter der üblichen MTU)

  class BleTransport {
    constructor() {
      this.onData = null;
      this.onClose = null;
      this.connected = false;
      this.free = 0;
      this._flowWaiters = [];
      this._chain = Promise.resolve();
      // feste Funktionsreferenzen, damit Listener bei Neuverbindung nicht doppelt hängen
      this._onRx = (ev) => {
        const v = ev.target.value;
        if (this.onData) this.onData(new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice());
      };
      this._onFlow = (ev) => this._setFree(ev.target.value);
      this._onGone = () => {
        const was = this.connected;
        this.connected = false;
        if (was && this.onClose) this.onClose();
      };
    }

    static supported() {
      return !!(typeof navigator !== 'undefined' && navigator.bluetooth && navigator.bluetooth.requestDevice);
    }

    get name() {
      return (this.device && this.device.name) || 'Flipper';
    }

    /** Öffnet die Geräteauswahl */
    async pick(showAll) {
      const opts = showAll
        ? { acceptAllDevices: true, optionalServices: [BLE_UUID.service] }
        : { filters: [{ namePrefix: 'Flipper' }], optionalServices: [BLE_UUID.service] };
      this.device = await navigator.bluetooth.requestDevice(opts);
      this.device.addEventListener('gattserverdisconnected', this._onGone);
    }

    async connect() {
      const server = await this.device.gatt.connect();
      let svc;
      try {
        svc = await server.getPrimaryService(BLE_UUID.service);
      } catch (e) {
        throw new Error(
          'Am Gerät wurde kein Flipper-Datendienst gefunden. Ist es wirklich ein Flipper Zero und ist am Flipper Bluetooth eingeschaltet?'
        );
      }
      let tx = await svc.getCharacteristic(BLE_UUID.toFlipper);
      let rx = await svc.getCharacteristic(BLE_UUID.fromFlipper);
      const canWrite = (c) => c.properties.write || c.properties.writeWithoutResponse;
      if (!canWrite(tx) && canWrite(rx)) [tx, rx] = [rx, tx]; // falls die Richtung vertauscht ist
      this.txChar = tx;
      this.rxChar = rx;
      rx.addEventListener('characteristicvaluechanged', this._onRx);
      await rx.startNotifications();

      try {
        this.flowChar = await svc.getCharacteristic(BLE_UUID.flow);
        this.flowChar.addEventListener('characteristicvaluechanged', this._onFlow);
        await this.flowChar.startNotifications();
        this._setFree(await this.flowChar.readValue());
      } catch (e) {
        console.warn('Flusskontrolle nicht verfügbar', e);
        this.flowChar = null;
        this.free = 1024;
      }
      this.connected = true;
    }

    disconnect() {
      this.connected = false;
      if (this.device && this.device.gatt.connected) this.device.gatt.disconnect();
    }

    _setFree(dv) {
      if (!dv || dv.byteLength < 4) return;
      this.free = dv.getUint32(0, false);
      const waiters = this._flowWaiters;
      this._flowWaiters = [];
      waiters.forEach((f) => f());
    }

    async _waitFree() {
      for (let attempt = 0; this.free <= 0; attempt++) {
        if (attempt >= 10) throw new Error('Der Flipper nimmt keine Daten mehr an');
        await new Promise((res) => {
          const t = setTimeout(res, 1000);
          this._flowWaiters.push(() => {
            clearTimeout(t);
            res();
          });
        });
        if (this.free <= 0 && this.flowChar) {
          try {
            this._setFree(await this.flowChar.readValue());
          } catch (e) {
            /* nochmal warten */
          }
        }
      }
    }

    /** Schreibvorgänge laufen strikt nacheinander */
    write(u8) {
      const job = this._chain.then(() => this._write(u8));
      this._chain = job.catch(() => {});
      return job;
    }

    async _write(u8) {
      let off = 0;
      while (off < u8.length) {
        if (!this.connected) throw new Error('Nicht mit dem Flipper verbunden');
        await this._waitFree();
        const n = Math.min(BLE_CHUNK, this.free, u8.length - off);
        const part = u8.slice(off, off + n);
        if (this.txChar.writeValueWithResponse) await this.txChar.writeValueWithResponse(part);
        else await this.txChar.writeValue(part);
        this.free = Math.max(0, this.free - n);
        off += n;
      }
    }
  }

  // ----------------------------------------------- Demo-Flipper (ohne Gerät)

  /** Simuliert einen Flipper im Browser – zum Ausprobieren und Testen. */
  class DemoTransport {
    constructor() {
      this.onData = null;
      this.onClose = null;
      this.connected = true;
      this.name = 'Flipper Demo';
      this.rx = new Uint8Array(0);
      this.fs = new Map([
        ['/ext', 'dir'],
        ['/ext/badusb', 'dir'],
        ['/ext/badusb/assets', 'dir'],
        [
          '/ext/badusb/demo_hallo.txt',
          enc.encode(
            'REM Demo: schreibt einen Text in den Windows-Editor\nDELAY 1000\nGUI r\nDELAY 500\nSTRING notepad\nENTER\nDELAY 1000\nSTRINGLN Hallo vom Flipper Zero!\n'
          ),
        ],
      ]);
      this.locked = false;
      this.openFile = null;
      this.writing = null;
      this.outQueue = Promise.resolve();
    }
    async pick() {}
    async connect() {
      this.connected = true;
    }
    disconnect() {
      this.connected = false;
      if (this.onClose) this.onClose();
    }

    async write(u8) {
      if (!this.connected) throw new Error('Nicht verbunden');
      await sleep(3);
      this.rx = concat([this.rx, u8]);
      let pos = 0;
      for (;;) {
        const r = readVarint(this.rx, pos);
        if (!r) break;
        const end = r[1] + r[0];
        if (end > this.rx.length) break;
        const msg = decodeMain(this.rx.subarray(r[1], end));
        pos = end;
        this._handle(msg);
      }
      this.rx = this.rx.slice(pos);
    }

    _send(frame) {
      // in zufällige Stücke zerteilen – so wie echte Bluetooth-Pakete ankommen
      this.outQueue = this.outQueue.then(async () => {
        let off = 0;
        while (off < frame.length) {
          const n = 1 + Math.floor(Math.random() * 60);
          const part = frame.slice(off, off + n);
          off += n;
          await sleep(2);
          if (this.onData) this.onData(part);
        }
      });
    }
    _reply(id, field, w, hasNext) {
      this._send(encodeFrame(id, hasNext, field, w));
    }
    _err(id, code) {
      this._send(encodeFrame(id, false, FIELD.empty, null, code));
    }

    _handle(m) {
      const f = pbDecode(m.content);
      const str = (n) => (f.has(n) ? dec.decode(one(f, n)) : '');
      const id = m.commandId;
      switch (m.field) {
        case FIELD.pingRequest:
          return this._reply(id, FIELD.pingResponse);
        case FIELD.listRequest: {
          const dir = str(1);
          if (this.fs.get(dir) !== 'dir') return this._err(id, STATUS.STORAGE_NOT_EXIST);
          const entries = [];
          for (const [p, v] of this.fs) {
            if (p.slice(0, p.lastIndexOf('/')) === dir) {
              entries.push(
                new PbWriter()
                  .uint(1, v === 'dir' ? 1 : 0)
                  .string(2, p.slice(p.lastIndexOf('/') + 1))
                  .uint(3, v === 'dir' ? 0 : v.length)
              );
            }
          }
          if (!entries.length) return this._reply(id, FIELD.listResponse, new PbWriter());
          for (let i = 0; i < entries.length; i += 2) {
            const w = new PbWriter();
            entries.slice(i, i + 2).forEach((e) => w.message(1, e));
            this._reply(id, FIELD.listResponse, w, i + 2 < entries.length);
          }
          return;
        }
        case FIELD.readRequest: {
          const data = this.fs.get(str(1));
          if (!(data instanceof Uint8Array)) return this._err(id, STATUS.STORAGE_NOT_EXIST);
          const count = Math.max(1, Math.ceil(data.length / 512));
          for (let i = 0; i < count; i++) {
            const file = new PbWriter().bytes(4, data.subarray(i * 512, (i + 1) * 512));
            this._reply(id, FIELD.readResponse, new PbWriter().message(1, file), i < count - 1);
          }
          return;
        }
        case FIELD.writeRequest: {
          const path = str(1);
          if (!this.writing || this.writing.id !== id) {
            if (this.openFile === path) return this._err(id, STATUS.STORAGE_ALREADY_OPEN);
            this.writing = { id, chunks: [] };
          }
          const file = f.has(2) ? pbDecode(one(f, 2)) : new Map();
          this.writing.chunks.push(one(file, 4, new Uint8Array(0)));
          if (!m.hasNext) {
            this.fs.set(path, concat(this.writing.chunks));
            this.writing = null;
            this._reply(id, FIELD.empty);
          }
          return;
        }
        case FIELD.deleteRequest: {
          const path = str(1);
          if (!this.fs.has(path)) return this._err(id, STATUS.STORAGE_NOT_EXIST);
          for (const p of [...this.fs.keys()]) if (p === path || p.startsWith(path + '/')) this.fs.delete(p);
          return this._reply(id, FIELD.empty);
        }
        case FIELD.mkdirRequest: {
          const path = str(1);
          if (this.fs.has(path)) return this._err(id, STATUS.STORAGE_EXIST);
          this.fs.set(path, 'dir');
          return this._reply(id, FIELD.empty);
        }
        case FIELD.appStartRequest: {
          if (this.locked) return this._err(id, STATUS.APP_SYSTEM_LOCKED);
          if (str(1) !== 'Bad USB') return this._err(id, STATUS.APP_CANT_START);
          this.locked = true;
          this.openFile = str(2) || null;
          return this._reply(id, FIELD.empty);
        }
        case FIELD.appLockStatusRequest:
          return this._reply(id, FIELD.appLockStatusResponse, new PbWriter().bool(1, this.locked));
        case FIELD.guiInputRequest: {
          if (one(f, 1, 0) === KEY.BACK && one(f, 2, 0) === INPUT.SHORT && this.locked) {
            this.locked = false;
            this.openFile = null;
          }
          return this._reply(id, FIELD.empty);
        }
        default:
          return this._err(id, STATUS.NOT_IMPLEMENTED);
      }
    }
  }

  const api = {
    FlipperRpc,
    BleTransport,
    DemoTransport,
    RpcError,
    STATUS,
    KEY,
    _internal: { PbWriter, pbDecode, encodeFrame, decodeMain, readVarint, varintBytes },
  };
  root.FlipperBle = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
