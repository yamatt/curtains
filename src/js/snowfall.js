import Bluetooth from "./ble.js";

const GRID_W = 20;
const GRID_H = 20;
// The effect tops itself up to this many falling flakes. Flakes you place by
// hand count towards it, so once there are this many in the air the effect
// stops adding its own until some have landed.
const MAX_FLAKES = 5;
const SPAWN_DELAY_TICKS = 3;
// How many recent writes the frame rate readout averages over
const WRITE_STATS_WINDOW = 20;

export default class SnowfallEffect {
  constructor() {
    this.bluetooth = new Bluetooth();
    this.flakes = [];
    this.settled = new Set();
    this.spawnCountdown = 0;
    this.isRunning = false;
    this.gameLoopId = null;
    this.canvas = null;
    this.ctx = null;
    this.pixelQueue = [];
    this.isWriting = false;
    this.prevPixels = new Map();
    this.writeStats = []; // recent writes: { start, end, pixels }
  }

  init() {
    this.canvas = document.getElementById("preview-canvas");
    this.ctx = this.canvas.getContext("2d");
    this.ctx.imageSmoothingEnabled = false;

    document.getElementById("connect-btn").addEventListener("click",
      () => this.handleConnect());
    document.getElementById("disconnect-btn").addEventListener("click",
      () => this.handleDisconnect());
    document.getElementById("start-btn").addEventListener("click",
      () => this.start());
    document.getElementById("stop-btn").addEventListener("click",
      () => this.stop());
    // Place a single flake per press. Only pointerdown is handled, with no
    // move handler at all, so dragging a finger across the preview cannot
    // paint a trail of flakes and flood the BLE link.
    this.canvas.addEventListener("pointerdown", (event) => this.handlePlacement(event));
    this.canvas.addEventListener("contextmenu", (event) => event.preventDefault());

    document.getElementById("speed").addEventListener("input", (event) => {
      document.getElementById("speed-value").textContent = `${event.target.value} ms`;
      if (this.isRunning) this.startTimer();
    });

    this.drawPreview();
    this.updateFlakeCount();
    this.showStatus("Connect to your curtain device, then tap Start.", "info");
  }

  handlePlacement(event) {
    // Ignore secondary mouse buttons; a pen or finger always places.
    if (event.pointerType === "mouse" && event.button > 0) return;
    event.preventDefault();

    if (!this.isRunning) {
      this.showStatus("Tap Start before placing snowflakes.", "info");
      return;
    }

    const rect = this.canvas.getBoundingClientRect();
    const x = Math.floor(((event.clientX - rect.left) / rect.width) * GRID_W);
    const y = Math.floor(((event.clientY - rect.top) / rect.height) * GRID_H);

    this.placeFlake(x, y);
  }

  placeFlake(x, y) {
    if (x < 0 || x >= GRID_W || y < 0 || y >= GRID_H) return;

    // Two flakes in one cell would share a key in the occupancy set and move as
    // one, so a press on something already lit does nothing.
    const key = this.key(x, y);
    if (this.settled.has(key)) return;
    if (this.flakes.some(flake => flake.x === x && flake.y === y)) return;

    this.flakes.push({ x, y });

    // Show it straight away rather than waiting for the next tick. That is one
    // pixel on the wire per press.
    this.drawPreview();
    this.updateFlakeCount();
    if (this.bluetooth.isConnected()) this.queueLEDUpdate();
  }

  updateFlakeCount() {
    const element = document.getElementById("flake-count");
    if (!element) return;
    const falling = this.flakes.length;
    const topped = falling >= MAX_FLAKES ? " (effect paused)" : "";
    element.textContent = `${falling} falling${topped}`;
  }

  startTimer() {
    if (this.gameLoopId) clearInterval(this.gameLoopId);
    const speed = Number(document.getElementById("speed").value);
    this.gameLoopId = setInterval(() => this.tick(), speed);
  }

  async start() {
    if (this.isRunning) return;

    this.isRunning = true;
    this.flakes = [];
    this.settled.clear();
    this.spawnCountdown = 0;
    this.pixelQueue = [];
    this.prevPixels = new Map();
    this.writeStats = [];
    this.spawnFlakes();
    this.spawnCountdown = SPAWN_DELAY_TICKS;
    this.drawPreview();
    this.updateFlakeCount();

    document.getElementById("start-btn").disabled = true;
    document.getElementById("stop-btn").disabled = false;

    if (this.bluetooth.isConnected()) {
      try {
        await this.bluetooth.enterDrawMode();
        await this.bluetooth.clearPixels();
        this.queueLEDUpdate();
      } catch (error) {
        this.isRunning = false;
        document.getElementById("start-btn").disabled = false;
        document.getElementById("stop-btn").disabled = true;
        this.showStatus(`Failed to clear display: ${error.message}`, "error");
        return;
      }
    }

    this.startTimer();
    this.showStatus("Snowfall started.", "success");
  }

  stop() {
    this.isRunning = false;
    if (this.gameLoopId) {
      clearInterval(this.gameLoopId);
      this.gameLoopId = null;
    }

    document.getElementById("start-btn").disabled = false;
    document.getElementById("stop-btn").disabled = true;
    this.pixelQueue = [];
    this.updateFlakeCount();
    this.showStatus("Snowfall stopped. Tap Start to place flakes.", "info");
  }

  tick() {
    const reachedTop = this.moveFlakes();

    if (reachedTop) {
      this.flakes = [];
      this.settled.clear();
      this.spawnCountdown = SPAWN_DELAY_TICKS;
      this.spawnFlakes();
    } else {
      if (this.spawnCountdown > 0) this.spawnCountdown--;
      if (this.spawnCountdown === 0 && this.flakes.length < MAX_FLAKES) {
        this.spawnFlakes();
        this.spawnCountdown = SPAWN_DELAY_TICKS;
      }
    }

    this.drawPreview();
    this.updateFlakeCount();
    if (this.bluetooth.isConnected()) this.queueLEDUpdate();
  }

  moveFlakes() {
    const occupied = new Set(this.settled);
    for (const flake of this.flakes) occupied.add(this.key(flake.x, flake.y));

    const remaining = [];
    const flakesByHeight = [...this.flakes].sort((a, b) => b.y - a.y);
    let reachedTop = false;

    for (const flake of flakesByHeight) {
      occupied.delete(this.key(flake.x, flake.y));
      const nextY = flake.y + 1;

      if (nextY >= GRID_H) {
        this.settled.add(this.key(flake.x, flake.y));
        occupied.add(this.key(flake.x, flake.y));
        continue;
      }

      const down = this.key(flake.x, nextY);
      if (!occupied.has(down)) {
        flake.y = nextY;
        occupied.add(down);
        remaining.push(flake);
        continue;
      }

      const diagonals = [-1, 1]
        .map(direction => ({ x: flake.x + direction, y: nextY }))
        .filter(position =>
          position.x >= 0 &&
          position.x < GRID_W &&
          !occupied.has(this.key(position.x, position.y))
        );

      if (diagonals.length > 0) {
        const destination = diagonals[Math.floor(Math.random() * diagonals.length)];
        flake.x = destination.x;
        flake.y = destination.y;
        occupied.add(this.key(flake.x, flake.y));
        remaining.push(flake);
      } else {
        this.settled.add(this.key(flake.x, flake.y));
        occupied.add(this.key(flake.x, flake.y));
        if (flake.y === 0) reachedTop = true;
      }
    }

    this.flakes = remaining;
    return reachedTop;
  }

  spawnFlakes() {
    // Hand-placed flakes can push the count past the limit; add nothing until
    // it comes back down.
    const room = MAX_FLAKES - this.flakes.length;
    if (room <= 0) return;

    const count = Math.min(1 + Math.floor(Math.random() * MAX_FLAKES), room);
    const occupied = new Set(this.settled);
    for (const flake of this.flakes) occupied.add(this.key(flake.x, flake.y));

    for (let i = 0; i < count; i++) {
      const availableColumns = [];
      for (let x = 0; x < GRID_W; x++) {
        if (!occupied.has(this.key(x, 0))) availableColumns.push(x);
      }
      if (availableColumns.length === 0) return;

      const x = availableColumns[Math.floor(Math.random() * availableColumns.length)];
      const flake = { x, y: 0 };
      this.flakes.push(flake);
      occupied.add(this.key(x, 0));
    }
  }

  key(x, y) {
    return `${x},${y}`;
  }

  getVisiblePixels() {
    const pixels = new Map();
    for (const key of this.settled) pixels.set(key, Bluetooth.PixelColors.WHITE);
    for (const flake of this.flakes) {
      pixels.set(this.key(flake.x, flake.y), Bluetooth.PixelColors.WHITE);
    }
    return pixels;
  }

  drawPreview() {
    const w = this.canvas.width;
    const h = this.canvas.height;
    const cellW = w / GRID_W;
    const cellH = h / GRID_H;
    this.ctx.fillStyle = "#000";
    this.ctx.fillRect(0, 0, w, h);
    this.ctx.fillStyle = "#fff";

    for (const key of this.getVisiblePixels().keys()) {
      const [x, y] = key.split(",").map(Number);
      this.ctx.fillRect(
        Math.round(x * cellW),
        Math.round(y * cellH),
        Math.ceil(cellW),
        Math.ceil(cellH)
      );
    }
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

  async processQueue() {
    if (this.isWriting) return;
    this.isWriting = true;

    try {
      while (this.pixelQueue.length > 0 && this.bluetooth.isConnected()) {
        const updates = this.pixelQueue.splice(0, Bluetooth.MAX_PIXELS_PER_PACKET);
        const start = performance.now();
        await this.bluetooth.setPixels(updates);
        this.recordWrite(start, performance.now(), updates.length);
      }
    } catch (error) {
      this.showStatus(`BLE write error: ${error.message}`, "error");
    } finally {
      this.isWriting = false;
    }
  }

  recordWrite(start, end, pixels) {
    this.writeStats.push({ start, end, pixels });
    if (this.writeStats.length > WRITE_STATS_WINDOW) this.writeStats.shift();

    const stats = this.writeStats;
    if (stats.length < 2) return;
    const times = stats.map(write => write.end - write.start);
    const average = times.reduce((sum, time) => sum + time, 0) / times.length;
    const actualFps = (stats.length - 1) * 1000 / (end - stats[0].end);
    const maxFps = 1000 / Math.max(average, 0.1);

    document.getElementById("write-stats").textContent =
      `${actualFps.toFixed(1)} fps now, about ${maxFps.toFixed(0)} fps possible\n` +
      `${average.toFixed(0)} ms per write (slowest ${Math.max(...times).toFixed(0)} ms), ` +
      `${pixels} pixels in the last one\n` +
      (this.bluetooth.confirmsWrites()
        ? "Curtains confirm each write"
        : "Curtains don't confirm writes, so timings are unreliable");
  }

  async handleConnect() {
    const deviceName = document.getElementById("device-name").value;
    const charUuid = document.getElementById("char-uuid").value;

    if (!charUuid) {
      this.showStatus("Please enter a characteristic UUID.", "error");
      return;
    }

    this.showStatus("Connecting...", "info");
    let stage = "Device connection";
    try {
      await this.bluetooth.connect(deviceName || "");
      this.bluetooth.setCharacteristic(charUuid);
      stage = "Pixel draw mode setup";
      await this.bluetooth.enterDrawMode();
      this.prevPixels = new Map();
      if (this.isRunning) {
        stage = "Display clear";
        await this.bluetooth.clearPixels();
        this.queueLEDUpdate();
      }
      this.showStatus("Connected.", "success");
    } catch (error) {
      this.showStatus(`${stage} failed: ${error.message}`, "error");
    }
  }

  handleDisconnect() {
    this.stop();
    this.bluetooth.disconnect();
    this.prevPixels = new Map();
    this.pixelQueue = [];
    this.showStatus("Disconnected.", "info");
  }

  showStatus(message, type = "info") {
    const element = document.getElementById("status");
    element.textContent = message;
    element.className = `status ${type}`;
  }
}
