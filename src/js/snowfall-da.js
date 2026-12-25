import Bluetooth from "./ble.js";
import SnowfallEffect from "./snowfall.js";

// How many recent frames the frame rate readout averages over
const STATS_WINDOW = 60;
// Marker mode: how many markers may be waiting for a reply before we pause
const MAX_MARKERS = 2;
const MARKER_TIMEOUT_MS = 3000;
const PREVIEW_FRAME_MS = 40; // frame time while not connected

/**
 * Debug page for testing how fast the device accepts pixel updates. It has its
 * own sending code, separate from PixelStream, so that it can be tuned.
 * There is no fixed tick: each frame starts once the last one has been written.
 *
 * A confirmed write takes a slow round trip, so only every Nth write waits for
 * one. Writes arrive in order, so that confirmation covers the ones before it
 * and at most N packets are ever queued.
 *
 * In marker mode nothing waits for a confirmation. Every Nth write is followed
 * by a marker command, and sending only pauses if the replies fall behind.
 */
export default class SnowfallDaEffect extends SnowfallEffect {
  constructor() {
    super();
    this.bluetooth.waitForConfirmation = true;
    this.pixelQueue = [];
    this.prevPixels = new Map();
    this.loopId = 0;
    this.writing = null; // promise for the frame being written
    this.frames = []; // recent frames: { end, writeTimes (confirmations or marker replies), pixels }
    this.unconfirmed = 0; // writes sent since the last confirmed one
    this.markers = []; // send times of markers still waiting for a reply
    this.markerTimes = []; // reply times since the last frame was recorded
    this.onMarkerReply = null;
    this.writeCount = 0;
    this.replyCount = 0;
    this.lastReply = "";
  }

  init() {
    super.init();
    document.getElementById("max-fps").addEventListener("input", (event) => {
      document.getElementById("max-fps-value").textContent = `${event.target.value} fps`;
      this.frames = [];
    });
    document.getElementById("markers").addEventListener("change", () => {
      this.resetProgress();
    });
    document.getElementById("batch").addEventListener("input", (event) => {
      document.getElementById("batch-value").textContent = event.target.value;
      this.frames = [];
    });
  }

  async handleConnect() {
    // Setup commands must not overlap with frame writes
    const wasRunning = this.isRunning;
    if (wasRunning) this.stop();
    await this.writing;
    await super.handleConnect();
    if (this.bluetooth.isConnected()) {
      // Held in `writing` so that Start waits for it
      this.writing = this.listenForReplies().finally(() => { this.writing = null; });
      await this.writing;
    }
    if (wasRunning && this.bluetooth.isConnected()) await this.start();
  }

  resetProgress() {
    this.frames = [];
    this.unconfirmed = 0;
    this.markers = [];
    this.markerTimes = [];
  }

  handleMarkerReply() {
    if (this.markers.length === 0) return;
    this.markerTimes.push(performance.now() - this.markers.shift());
    this.onMarkerReply?.();
  }

  async waitForMarkers() {
    while (this.markers.length >= MAX_MARKERS) {
      const replied = await new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), MARKER_TIMEOUT_MS);
        this.onMarkerReply = () => { clearTimeout(timer); resolve(true); };
      });
      this.onMarkerReply = null;
      if (!replied && this.markers.length >= MAX_MARKERS) {
        document.getElementById("markers").checked = false;
        this.resetProgress();
        this.showStatus("The curtains stopped replying to markers, so marker mode is off.", "error");
      }
    }
  }

  async listenForReplies() {
    try {
      await this.bluetooth.listen(bytes => {
        this.replyCount++;
        if (Bluetooth.isPixelCommandReply(bytes)) this.handleMarkerReply();
        this.lastReply = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join(" ");
        this.showReplies();
      });
      this.showReplies();
    } catch (error) {
      document.getElementById("replies").textContent =
        `Can't listen for replies: ${error.message}`;
    }
  }

  showReplies() {
    document.getElementById("replies").textContent =
      `${this.replyCount} replies to ${this.writeCount} writes` +
      (this.lastReply ? `\nLast reply: ${this.lastReply}` : "");
  }

  async start() {
    await this.writing;
    this.resetProgress();
    this.writeCount = 0;
    this.replyCount = 0;
    this.lastReply = "";
    await super.start();
  }

  stop() {
    this.loopId++; // end the current loop even if it is mid-sleep
    super.stop();
  }

  handleDisconnect() {
    super.handleDisconnect();
    this.pixelQueue = [];
  }

  async setUpDisplay() {
    await this.bluetooth.enterDrawMode();
  }

  async clearDisplay() {
    this.pixelQueue = [];
    this.prevPixels = new Map();
    await this.bluetooth.enterDrawMode();
    await this.bluetooth.clearPixels();
  }

  queueLEDUpdate() {
    const newPixels = this.getVisiblePixels();

    for (const key of this.prevPixels.keys()) {
      if (!newPixels.has(key)) {
        const [x, y] = key.split(",").map(Number);
        this.enqueuePixel({ x, y, colorByte: Bluetooth.PixelColors.OFF });
      }
    }

    for (const key of newPixels.keys()) {
      if (!this.prevPixels.has(key)) {
        const [x, y] = key.split(",").map(Number);
        this.enqueuePixel({ x, y, colorByte: Bluetooth.PixelColors.WHITE });
      }
    }

    this.prevPixels = newPixels;
    this.processQueue();
  }

  enqueuePixel(update) {
    const existingIndex = this.pixelQueue.findIndex(
      pixel => pixel.x === update.x && pixel.y === update.y
    );
    if (existingIndex === -1) this.pixelQueue.push(update);
    else this.pixelQueue[existingIndex] = update;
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
      const frameTime = this.bluetooth.isConnected()
        ? 1000 / Number(document.getElementById("max-fps").value)
        : PREVIEW_FRAME_MS;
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
        await this.waitForMarkers();
        const updates = this.pixelQueue.splice(0, Bluetooth.MAX_PIXELS_PER_PACKET);
        if (updates.length === 0) break; // stopped while waiting
        const batch = Number(document.getElementById("batch").value);
        const useMarkers = document.getElementById("markers").checked;
        const due = this.unconfirmed + 1 >= batch;
        const confirm = due && !useMarkers;
        const start = performance.now();
        await this.bluetooth.setPixels(updates, confirm);
        this.unconfirmed = due ? 0 : this.unconfirmed + 1;
        if (confirm) writeTimes.push(performance.now() - start);
        if (due && useMarkers) {
          this.markers.push(performance.now());
          await this.bluetooth.sendMarker();
        }
        pixels += updates.length;
        this.writeCount++;
      }
    } catch (error) {
      this.stop();
      this.showStatus(`BLE write error: ${error.message}`, "error");
      return;
    }
    writeTimes.push(...this.markerTimes.splice(0));
    if (pixels > 0) this.recordFrame(writeTimes, pixels);
    this.showReplies();
  }

  recordFrame(writeTimes, pixels) {
    this.frames.push({ end: performance.now(), writeTimes, pixels });
    if (this.frames.length > STATS_WINDOW) this.frames.shift();
    if (this.frames.length < 2) return;

    const elapsed = this.frames.at(-1).end - this.frames[0].end;
    const fps = (this.frames.length - 1) * 1000 / elapsed;
    const times = this.frames.flatMap(frame => frame.writeTimes);
    if (times.length === 0) return;
    const average = times.reduce((sum, time) => sum + time, 0) / times.length;

    document.getElementById("write-stats").textContent =
      `${fps.toFixed(1)} fps\n` +
      `${average.toFixed(0)} ms per confirmation (slowest ${Math.max(...times).toFixed(0)} ms)\n` +
      `${pixels} pixels in the last frame\n` +
      (document.getElementById("markers").checked
        ? "Tracking the curtains with markers"
        : this.bluetooth.confirmsWrites()
        ? "Waiting for the curtains to confirm"
        : "Curtains can't confirm writes, so timings are unreliable");
  }
}
