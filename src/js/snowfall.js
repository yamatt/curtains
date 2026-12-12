import Bluetooth from "./ble.js";

const GRID_W = 20;
const GRID_H = 20;
const MAX_FLAKES = 3;
const SPAWN_DELAY_TICKS = 3;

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
    document.getElementById("speed").addEventListener("input", (event) => {
      document.getElementById("speed-value").textContent = `${event.target.value} ms`;
      if (this.isRunning) this.startTimer();
    });

    this.drawPreview();
    this.showStatus("Connect to your curtain device, then tap Start.", "info");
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
    this.spawnFlakes();
    this.spawnCountdown = SPAWN_DELAY_TICKS;
    this.drawPreview();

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
    this.showStatus("Snowfall stopped.", "info");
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
    const count = Math.min(
      1 + Math.floor(Math.random() * MAX_FLAKES),
      MAX_FLAKES - this.flakes.length
    );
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
        const update = this.pixelQueue.shift();
        await this.bluetooth.setPixel(update.x, update.y, update.colorByte);
      }
    } catch (error) {
      this.showStatus(`BLE write error: ${error.message}`, "error");
    } finally {
      this.isWriting = false;
    }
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
