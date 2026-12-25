import Bluetooth from "./ble.js";

// Every Nth write is followed by a marker
const WRITES_PER_MARKER = 4;
// How many markers may be waiting for a reply before sending pauses
const MAX_MARKERS = 2;
const MARKER_TIMEOUT_MS = 1500;
// Timeouts in a row before giving up on markers
const MAX_TIMEOUTS = 3;
// A failed write is tried again this many times before it is reported
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 50;
// 15 fps is the fastest rate tested to stay smooth
const FRAME_MS = 1000 / 15;

/**
 * Sends pixel changes to the curtains quickly without building up a backlog.
 *
 * Pixel updates get no reply, so every few writes are followed by a marker
 * command, which does. Sending pauses if those replies fall behind. If the
 * device never replies, every Nth write waits for a confirmation instead,
 * which is slower but just as safe.
 *
 * Nothing else may write to the device at the same time; use exclusive() for
 * other commands.
 */
export default class PixelStream {
  constructor(bluetooth) {
    this.bluetooth = bluetooth;
    this.bluetooth.waitForConfirmation = true;
    this.lock = Promise.resolve();
    this.flushing = null;
    this.pending = new Map(); // pixel index → { x, y, colorByte }
    this.clearPending = false;
    this.shown = new Map(); // "x,y" → colorByte, as last passed to show()
    this.generation = 0; // changes when pending pixels are thrown away
    this.reset();
  }

  reset() {
    this.ready = false; // set once begin() has finished
    this.discard();
    this.shown = new Map();
    this.useMarkers = true;
    this.unmarked = 0; // writes since the last marker or confirmation
    this.markers = 0; // markers still waiting for a reply
    this.timeouts = 0;
    this.onReply?.(); // nothing is left to wait for
    this.onReply = null;
  }

  /** Set up a new connection: enter draw mode and listen for replies */
  async begin() {
    this.reset();
    await this.exclusive(async () => {
      await this.bluetooth.enterDrawMode();
      try {
        await this.bluetooth.listen(bytes => {
          if (Bluetooth.isPixelCommandReply(bytes)) this.handleReply();
        });
      } catch (error) {
        console.warn("Can't listen for replies, using confirmations:", error);
        this.useMarkers = false;
      }
    });
    this.ready = true;
  }

  /** Run a function that writes to the device once other writes are done */
  async exclusive(write) {
    const previous = this.lock;
    let release;
    this.lock = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      return await write();
    } finally {
      release();
    }
  }

  set(x, y, colorByte) {
    this.pending.set(x * 20 + y, { x, y, colorByte });
  }

  /** Clear the whole display, replacing any changes not sent yet */
  clear() {
    this.discard();
    this.shown = new Map();
    this.clearPending = true;
  }

  /**
   * Make the display show exactly these pixels, sending only what has changed
   * since the last call. If the device is behind, it skips to the latest frame.
   * @param {Map<string, number>} pixels - "x,y" → colorByte
   */
  show(pixels) {
    if (!this.ready || !this.bluetooth.isConnected()) return Promise.resolve();
    for (const key of this.shown.keys()) {
      if (!pixels.has(key)) this.setKey(key, Bluetooth.PixelColors.OFF);
    }
    for (const [key, colorByte] of pixels) {
      if (this.shown.get(key) !== colorByte) this.setKey(key, colorByte);
    }
    this.shown = new Map(pixels);
    return this.flush();
  }

  setKey(key, colorByte) {
    const [x, y] = key.split(",").map(Number);
    this.set(x, y, colorByte);
  }

  /**
   * Keep the display up to date with whatever getPixels returns
   * @param {() => Map<string, number>} getPixels
   * @param {(error: Error) => void} onError
   */
  follow(getPixels, onError) {
    setInterval(() => {
      if (!this.busy) this.show(getPixels()).catch(onError);
    }, FRAME_MS);
  }

  discard() {
    this.pending.clear();
    this.clearPending = false;
    this.generation++;
  }

  hasPending() {
    return this.clearPending || this.pending.size > 0;
  }

  get busy() {
    return this.flushing !== null;
  }

  /** Send everything pending. Rejects if a write fails, keeping the changes. */
  flush() {
    if (!this.flushing) {
      this.flushing = this.sendPending().finally(() => { this.flushing = null; });
    }
    return this.flushing;
  }

  /** Send everything pending and wait until the device has processed it */
  async finish() {
    await this.flush();
    if (this.useMarkers && this.unmarked > 0) {
      await this.exclusive(() => this.sendMarker());
    }
    await this.waitForMarkers(0);
  }

  async sendPending() {
    let failures = 0;
    while (this.hasPending() && this.bluetooth.isConnected()) {
      await this.waitForMarkers(MAX_MARKERS - 1);
      try {
        await this.exclusive(() => this.sendNext());
        failures = 0;
      } catch (error) {
        if (++failures > MAX_RETRIES) throw error;
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
      }
    }
  }

  async sendNext() {
    const generation = this.generation;
    if (this.clearPending) {
      this.clearPending = false;
      try {
        await this.bluetooth.clearPixels();
      } catch (error) {
        if (generation === this.generation) this.clearPending = true;
        throw error;
      }
      return;
    }

    const updates = [...this.pending.values()].slice(0, Bluetooth.MAX_PIXELS_PER_PACKET);
    if (updates.length === 0) return; // discarded while waiting
    for (const { x, y } of updates) this.pending.delete(x * 20 + y);

    const due = this.unmarked + 1 >= WRITES_PER_MARKER;
    try {
      await this.bluetooth.setPixels(updates, due && !this.useMarkers);
    } catch (error) {
      if (generation === this.generation) {
        for (const { x, y, colorByte } of updates) {
          if (!this.pending.has(x * 20 + y)) this.set(x, y, colorByte);
        }
      }
      throw error;
    }
    this.unmarked = due ? 0 : this.unmarked + 1;
    if (due && this.useMarkers) await this.sendMarker();
  }

  async sendMarker() {
    this.unmarked = 0;
    this.markers++;
    try {
      await this.bluetooth.sendMarker();
    } catch (error) {
      this.markers--; // never sent, so no reply will come
      throw error;
    }
  }

  handleReply() {
    this.timeouts = 0;
    if (this.markers === 0) return; // reply to another command
    this.markers--;
    this.onReply?.();
  }

  async waitForMarkers(allowed) {
    while (this.markers > allowed && this.bluetooth.isConnected()) {
      const replied = await new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), MARKER_TIMEOUT_MS);
        this.onReply = () => { clearTimeout(timer); resolve(true); };
      });
      this.onReply = null;
      if (replied) continue;

      // A reply was lost, or the device doesn't reply at all
      this.markers = 0;
      this.timeouts++;
      if (this.timeouts >= MAX_TIMEOUTS) {
        console.warn("No replies to markers, using confirmations");
        this.useMarkers = false;
      }
    }
  }
}
