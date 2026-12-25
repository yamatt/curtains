import Bluetooth from "./ble.js";
import SnowfallEffect from "./snowfall.js";

// How many recent frames the frame rate readout averages over
const STATS_WINDOW = 30;
// Cap the loop in case the device doesn't confirm writes, as they would then
// finish instantly and flood the BLE link
const MIN_FRAME_MS = 10;
const PREVIEW_FRAME_MS = 40; // frame time while not connected

/**
 * Snowfall using bulk (0xda) pixel packets, as fast as the device accepts them.
 * There is no fixed tick: each frame starts once the last one has been written.
 */
export default class SnowfallDaEffect extends SnowfallEffect {
  constructor() {
    super();
    this.loopId = 0;
    this.writing = null; // promise for the frame being written
    this.frames = []; // recent frames: { end, writeTimes, pixels }
  }

  async handleConnect() {
    // Setup commands must not overlap with frame writes
    const wasRunning = this.isRunning;
    if (wasRunning) this.stop();
    await this.writing;
    await super.handleConnect();
    if (wasRunning && this.bluetooth.isConnected()) await this.start();
  }

  async start() {
    await this.writing;
    this.frames = [];
    await super.start();
  }

  stop() {
    this.loopId++; // end the current loop even if it is mid-sleep
    super.stop();
  }

  startTimer() {
    this.runLoop();
  }

  async runLoop() {
    const id = ++this.loopId;
    while (this.isRunning && id === this.loopId) {
      const start = performance.now();
      this.tick();
      await this.writing;
      const frameTime = this.bluetooth.isConnected() ? MIN_FRAME_MS : PREVIEW_FRAME_MS;
      const rest = frameTime - (performance.now() - start);
      if (rest > 0) await new Promise(resolve => setTimeout(resolve, rest));
    }
  }

  processQueue() {
    if (!this.writing) {
      this.writing = this.writeFrame().finally(() => { this.writing = null; });
    }
    return this.writing;
  }

  async writeFrame() {
    const writeTimes = [];
    let pixels = 0;
    try {
      while (this.pixelQueue.length > 0 && this.bluetooth.isConnected()) {
        const updates = this.pixelQueue.splice(0, Bluetooth.MAX_PIXELS_PER_PACKET);
        const start = performance.now();
        await this.bluetooth.setPixels(updates);
        writeTimes.push(performance.now() - start);
        pixels += updates.length;
      }
    } catch (error) {
      this.stop();
      this.showStatus(`BLE write error: ${error.message}`, "error");
      return;
    }
    if (writeTimes.length > 0) this.recordFrame(writeTimes, pixels);
  }

  recordFrame(writeTimes, pixels) {
    this.frames.push({ end: performance.now(), writeTimes, pixels });
    if (this.frames.length > STATS_WINDOW) this.frames.shift();
    if (this.frames.length < 2) return;

    const elapsed = this.frames.at(-1).end - this.frames[0].end;
    const fps = (this.frames.length - 1) * 1000 / elapsed;
    const times = this.frames.flatMap(frame => frame.writeTimes);
    const average = times.reduce((sum, time) => sum + time, 0) / times.length;

    document.getElementById("write-stats").textContent =
      `${fps.toFixed(1)} fps\n` +
      `${average.toFixed(0)} ms per write (slowest ${Math.max(...times).toFixed(0)} ms)\n` +
      `${pixels} pixels in the last frame\n` +
      (this.bluetooth.confirmsWrites()
        ? "Curtains confirm each write"
        : "Curtains don't confirm writes, so timings are unreliable");
  }
}
