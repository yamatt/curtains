import Bluetooth from "./ble.js";

const GRID_W = 20;
const GRID_H = 20;

// Cyan colour byte for blue fire: device hue 90 → (90/180)*360 = 180° CSS hue
const BLUE_FIRE_CYAN = 0x5A;
// Warm yellow for fire: device hue 14 → 28° CSS hue. The stock YELLOW (0x20)
// looks green on the curtains.
const FIRE_YELLOW = 0x0E;
const MATRIX_TRAIL_COLORS = [
  Bluetooth.PixelColors.WHITE,  // head – bright flash
  Bluetooth.PixelColors.GREEN,  // bright green
  0x30,                         // yellow-green (fading)
  0x20,                         // yellow (almost gone)
];

// 5x5 downward-pointing arrow (1 = lit)
const ARROW_SHAPE = [
  [0, 0, 1, 0, 0],
  [0, 0, 1, 0, 0],
  [1, 0, 1, 0, 1],
  [0, 1, 1, 1, 0],
  [0, 0, 1, 0, 0],
];
const ARROW_SIZE = ARROW_SHAPE.length;
const ARROW_X = Math.floor((GRID_W - ARROW_SIZE) / 2);

// Fire tuning. Each BLE pixel write is slow, so the fire is designed so that
// every tick changes at most FIRE_MAX_CHANGES_PER_TICK pixels: a few columns
// grow or shrink by one row, and colours are fixed per row so the rest of the
// column never needs re-sending.
const FIRE_MAX_CHANGES_PER_TICK = 5;
const FIRE_MIN_HEIGHT = 5;
const FIRE_MAX_HEIGHT = GRID_H - 3;
// Colour bands by row from the top (the base of the flame): [lastRow, heat]
const FIRE_BANDS = [
  [1, 1.0],   // rows 0-1   hottest
  [4, 0.75],  // rows 2-4
  [9, 0.5],   // rows 5-9
  [Infinity, 0.0], // rows 10+  coolest tips
];

// Firework: launched from the bottom centre, bursts into straight lines
const FIREWORK_START_X = Math.floor(GRID_W / 2);
const FIREWORK_START_Y = GRID_H - 1;
const FIREWORK_HOLD_TICKS = 8; // how long the finished burst stays lit
// Burst lines: [dx, dy, length]. Diagonals are shorter so the burst looks round.
const FIREWORK_RAYS = [
  [0, -1, 5], [1, 0, 5], [0, 1, 5], [-1, 0, 5],
  [1, -1, 4], [1, 1, 4], [-1, 1, 4], [-1, -1, 4],
];
const FIREWORK_RADIUS = Math.max(...FIREWORK_RAYS.map(ray => ray[2]));

export default class AnimationsPage {
  constructor() {
    this.bluetooth = new Bluetooth();

    this.isRunning = false;
    this.animationLoopId = null;
    this.tickCount = 0;
    this.currentAnimation = null; // 'emergency' | 'rainbow' | 'matrix' | 'fire' | 'arrow' | 'firework'
    this.selectId = 0;
    // Whether the device is in pixel draw mode (Emergency's solid colour
    // command takes it out of draw mode)
    this.inDrawMode = false;

    // Canvas preview
    this.canvas = null;
    this.ctx = null;

    // BLE queue management
    this.pixelQueue = [];
    this.isWriting = false;
    this.prevPixels = new Map();

    // Emergency state
    this.emergencyPhase = false; // false = off, true = orange

    // Rainbow state
    this.rainbowFlashRow = 0;
    this.rainbowFlashPhase = 0; // 0 = row lit, 1 = row off

    // Matrix state
    this.matrixDrops = []; // [{col, headY, speed, trailLen}]

    // Fire state
    this.fireMode = "normal"; // 'normal' | 'blue'
    this.fireHeights = new Array(GRID_W).fill(0); // rows from top that are lit per column
    this.fireTargets = new Array(GRID_W).fill(0); // height each column is heading towards

    // Arrow state: row of the arrow's top edge
    this.arrowY = 0;

    // Firework state
    this.firework = null; // {x, y, colorByte, step}
  }

  init() {
    this.canvas = document.getElementById("preview-canvas");
    this.ctx = this.canvas.getContext("2d");
    this.ctx.imageSmoothingEnabled = false;

    document.getElementById("connect-btn").addEventListener("click",
      () => this.handleConnect());
    document.getElementById("disconnect-btn").addEventListener("click",
      () => this.handleDisconnect());
    document.getElementById("stop-btn").addEventListener("click",
      () => this.stopAnimation());

    document.getElementById("btn-emergency").addEventListener("click",
      () => this.selectAnimation("emergency"));
    document.getElementById("btn-rainbow").addEventListener("click",
      () => this.selectAnimation("rainbow"));
    document.getElementById("btn-matrix").addEventListener("click",
      () => this.selectAnimation("matrix"));
    document.getElementById("btn-arrow").addEventListener("click",
      () => this.selectAnimation("arrow"));
    document.getElementById("btn-firework").addEventListener("click",
      () => this.selectAnimation("firework"));
    document.getElementById("btn-fire-normal").addEventListener("click", () => {
      this.fireMode = "normal";
      this.selectAnimation("fire");
    });
    document.getElementById("btn-fire-blue").addEventListener("click", () => {
      this.fireMode = "blue";
      this.selectAnimation("fire");
    });

    this.drawPreview();
    this.showStatus("Connect to device and select an animation.", "info");
  }

  async selectAnimation(name) {
    this.stopAnimation();
    this.currentAnimation = name;
    // Guards against a second click arriving while this one is still clearing
    const selectId = ++this.selectId;

    if (this.bluetooth.isConnected()) {
      // Let any pixel write that is already in flight finish first, otherwise
      // the clear can collide with it and the old animation is left on screen
      while (this.isWriting) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      if (selectId !== this.selectId) return;

      // Non-emergency animations use pixel draw mode. Like the drawing page,
      // only enter draw mode when not already in it, then send the single
      // full-clear command so the previous animation doesn't show through.
      if (name !== "emergency") {
        try {
          if (!this.inDrawMode) {
            await this.bluetooth.enterDrawMode();
            this.inDrawMode = true;
          }
          await this.bluetooth.clearPixels();
        } catch (err) {
          this.showStatus(`BLE setup error: ${err.message}`, "error");
        }
      }
      if (selectId !== this.selectId) return;
    }

    this.startAnimation();
  }

  startAnimation() {
    if (this.isRunning) return;
    this.isRunning = true;
    this.tickCount = 0;
    this.pixelQueue = [];
    this.prevPixels = new Map();

    // Reset per-animation state
    this.emergencyPhase = false;
    this.rainbowFlashRow = 0;
    this.rainbowFlashPhase = 0;
    this.matrixDrops = [];
    // Fire starts empty and grows down from the top a few pixels per tick
    this.fireHeights = new Array(GRID_W).fill(0);
    this.fireTargets = new Array(GRID_W).fill(0).map(() => this.randomFireHeight());
    this.arrowY = 0;
    this.firework = this.newFirework();

    document.getElementById("stop-btn").disabled = false;

    let interval = 100;
    if (this.currentAnimation === "emergency" ||
        this.currentAnimation === "rainbow") {
      interval = 500;
    } else if (this.currentAnimation === "arrow") {
      interval = 200;
    }
    this.animationLoopId = setInterval(() => this.tick(), interval);

    this.showStatus(`Running: ${this.getAnimationLabel()}`, "success");
    this.drawPreview();
  }

  getAnimationLabel() {
    switch (this.currentAnimation) {
      case "emergency": return "Emergency 🚨";
      case "rainbow":   return "Rainbow 🌈";
      case "matrix":    return "Matrix 💻";
      case "arrow":     return "Arrow ⬇️";
      case "firework":  return "Firework 🎆";
      case "fire":
        return this.fireMode === "normal" ? "Fire 🔥" : "Blue Fire 🔵";
      default: return this.currentAnimation;
    }
  }

  stopAnimation() {
    this.isRunning = false;
    if (this.animationLoopId) {
      clearInterval(this.animationLoopId);
      this.animationLoopId = null;
    }
    document.getElementById("stop-btn").disabled = true;
    this.pixelQueue = [];
    this.showStatus("Stopped.", "info");
  }

  tick() {
    this.tickCount++;

    switch (this.currentAnimation) {
      case "emergency": this.tickEmergency(); break;
      case "rainbow":   this.tickRainbow();   break;
      case "matrix":    this.tickMatrix();    break;
      case "fire":      this.tickFire();      break;
      case "arrow":     this.tickArrow();     break;
      case "firework":  this.tickFirework();  break;
    }

    this.drawPreview();

    // Emergency uses the solid-colour BLE command directly; all other
    // animations use the pixel-update draw mode.
    if (this.currentAnimation !== "emergency" &&
        this.bluetooth.isConnected() &&
        this.pixelQueue.length < 50) {
      this.queueLEDUpdate();
    }
  }

  // ─── Emergency ────────────────────────────────────────────────────────────

  tickEmergency() {
    this.emergencyPhase = !this.emergencyPhase;

    if (!this.bluetooth.isConnected()) return;
    this.inDrawMode = false;

    // setSolidColor(hue 0-360, saturation 0-1000, brightness 0-1000)
    const promise = this.emergencyPhase
      // Orange – hue 30°, saturation 100 % (1000), full brightness (1000)
      ? this.bluetooth.setSolidColor(30, 1000, 1000)
      // Off – brightness 0 turns the display black
      : this.bluetooth.setSolidColor(30, 1000, 0);

    promise.catch(err =>
      this.showStatus(`BLE error: ${err.message}`, "error")
    );
  }

  // ─── Rainbow ──────────────────────────────────────────────────────────────

  tickRainbow() {
    if (this.rainbowFlashPhase === 0) {
      // Row currently on → turn it off
      this.rainbowFlashPhase = 1;
    } else {
      // Row currently off → turn it back on, advance to next row
      this.rainbowFlashPhase = 0;
      this.rainbowFlashRow = (this.rainbowFlashRow + 1) % GRID_H;
    }
  }

  // ─── Matrix ───────────────────────────────────────────────────────────────

  tickMatrix() {
    // Move existing drops downward
    for (const drop of this.matrixDrops) {
      drop.headY += drop.speed;
    }

    // Remove drops that have fully scrolled off the bottom
    this.matrixDrops = this.matrixDrops.filter(
      d => d.headY - d.trailLen < GRID_H
    );

    // Randomly spawn a new drop
    if (Math.random() < 0.3 && this.matrixDrops.length < 10) {
      this.matrixDrops.push({
        col:      Math.floor(Math.random() * GRID_W),
        headY:    0,
        speed:    0.3 + Math.random() * 0.5,
        trailLen: MATRIX_TRAIL_COLORS.length,
      });
    }
  }

  // ─── Fire ─────────────────────────────────────────────────────────────────

  randomFireHeight() {
    return FIRE_MIN_HEIGHT +
      Math.floor(Math.random() * (FIRE_MAX_HEIGHT - FIRE_MIN_HEIGHT + 1));
  }

  tickFire() {
    // Only touch a handful of columns per tick, and move each by one row.
    // Because colours are fixed per row, one row of movement = one pixel write.
    let changes = 0;
    let attempts = 0;
    while (changes < FIRE_MAX_CHANGES_PER_TICK && attempts < GRID_W) {
      attempts++;
      const x = Math.floor(Math.random() * GRID_W);
      const h = this.fireHeights[x];
      const target = this.fireTargets[x];

      if (h === target) {
        // Reached its target: pick a new one nearby so the flame flickers
        // rather than jumping around
        const next = target + Math.floor(Math.random() * 7) - 3;
        this.fireTargets[x] = Math.max(FIRE_MIN_HEIGHT,
          Math.min(FIRE_MAX_HEIGHT, next));
        continue;
      }

      this.fireHeights[x] += h < target ? 1 : -1;
      changes++;
    }
  }

  // ─── Arrow ────────────────────────────────────────────────────────────────

  tickArrow() {
    // Move down one row; once the arrow reaches the bottom, restart at the top
    this.arrowY++;
    if (this.arrowY > GRID_H - ARROW_SIZE) {
      this.arrowY = 0;
    }
  }

  // ─── Firework ─────────────────────────────────────────────────────────────

  newFirework() {
    return {
      // Burst point: any pixel in the top half
      x: Math.floor(Math.random() * GRID_W),
      y: Math.floor(Math.random() * (GRID_H / 2)),
      colorByte: Math.floor(Math.random() * 180), // device hue range is 0-179
      step: -1, // not launched yet; the first tick lights the bottom pixel
    };
  }

  tickFirework() {
    // Wait for the curtain to catch up, so the burst is never cut short
    if (this.bluetooth.isConnected() && this.pixelQueue.length > 0) return;

    const fw = this.firework;
    fw.step++;

    const riseSteps = FIREWORK_START_Y - fw.y;
    if (fw.step > riseSteps + FIREWORK_RADIUS + FIREWORK_HOLD_TICKS) {
      this.firework = this.newFirework();
      // One full-clear command is much faster than turning each pixel off
      this.pixelQueue = [{ clear: true }];
      this.prevPixels = new Map();
    }
  }

  // ─── Pixel maps ───────────────────────────────────────────────────────────

  getAnimationPixels() {
    switch (this.currentAnimation) {
      case "emergency": return this.getEmergencyPixels();
      case "rainbow":   return this.getRainbowPixels();
      case "matrix":    return this.getMatrixPixels();
      case "fire":      return this.getFirePixels();
      case "arrow":     return this.getArrowPixels();
      case "firework":  return this.getFireworkPixels();
      default:          return new Map();
    }
  }

  getEmergencyPixels() {
    const pixels = new Map();
    if (this.emergencyPhase) {
      for (let x = 0; x < GRID_W; x++) {
        for (let y = 0; y < GRID_H; y++) {
          pixels.set(`${x},${y}`, Bluetooth.PixelColors.ORANGE);
        }
      }
    }
    // phase false → empty map; diff will turn all pixels off
    return pixels;
  }

  getRainbowPixels() {
    const pixels = new Map();
    for (let y = 0; y < GRID_H; y++) {
      // Skip the currently-flashing row when it is in the "off" phase
      if (y === this.rainbowFlashRow && this.rainbowFlashPhase === 1) continue;

      // Spread the full hue wheel across the 20 rows.
      // The device uses a compressed hue range of 0-180 (not 0-255), so we
      // scale: colorByte = (hue° / 360) * 180.
      const hue = (y / GRID_H) * 360;
      const colorByte = Math.round((hue / 360) * 180) & 0xFF;
      for (let x = 0; x < GRID_W; x++) {
        pixels.set(`${x},${y}`, colorByte);
      }
    }
    return pixels;
  }

  getMatrixPixels() {
    const pixels = new Map();

    for (const drop of this.matrixDrops) {
      const headY = Math.floor(drop.headY);

      for (let t = 0; t < MATRIX_TRAIL_COLORS.length; t++) {
        const py = headY - t;
        if (py < 0 || py >= GRID_H) continue;

        const key = `${drop.col},${py}`;
        // A head pixel always overrides older trail pixels in the same cell
        if (!pixels.has(key)) {
          pixels.set(key, MATRIX_TRAIL_COLORS[t]);
        }
      }
    }

    return pixels;
  }

  getFirePixels() {
    const pixels = new Map();
    for (let x = 0; x < GRID_W; x++) {
      const flameH = this.fireHeights[x];
      for (let y = 0; y < flameH; y++) {
        // y=0 is the top (hottest). Colour depends only on the row, so a
        // column changing height doesn't recolour the pixels above its tip.
        pixels.set(`${x},${y}`, this.getFireColorByte(this.getFireRowHeat(y)));
      }
    }
    return pixels;
  }

  getArrowPixels() {
    const pixels = new Map();
    for (let row = 0; row < ARROW_SIZE; row++) {
      for (let col = 0; col < ARROW_SIZE; col++) {
        if (ARROW_SHAPE[row][col]) {
          pixels.set(`${ARROW_X + col},${this.arrowY + row}`,
            Bluetooth.PixelColors.RED);
        }
      }
    }
    return pixels;
  }

  getFireworkPixels() {
    const pixels = new Map();
    const { x, y, colorByte, step } = this.firework;
    if (step < 0) return pixels;

    const riseSteps = FIREWORK_START_Y - y;
    if (step <= riseSteps) {
      // Rising: a white dot moving in a straight line, one row per step
      const dotX = Math.round(
        FIREWORK_START_X + (x - FIREWORK_START_X) * (step / riseSteps));
      pixels.set(`${dotX},${FIREWORK_START_Y - step}`,
        Bluetooth.PixelColors.WHITE);
      return pixels;
    }

    // Burst: each line grows outwards by one pixel per step
    pixels.set(`${x},${y}`, colorByte);
    const radius = step - riseSteps;
    for (let r = 1; r <= radius; r++) {
      for (const [dx, dy, length] of FIREWORK_RAYS) {
        const px = x + dx * r;
        const py = y + dy * r;
        if (r > length || px < 0 || px >= GRID_W || py < 0 || py >= GRID_H) {
          continue;
        }
        pixels.set(`${px},${py}`, colorByte);
      }
    }
    return pixels;
  }

  getFireRowHeat(y) {
    for (const [lastRow, heat] of FIRE_BANDS) {
      if (y <= lastRow) return heat;
    }
    return 0;
  }

  getFireColorByte(heat) {
    if (this.fireMode === "normal") {
      if (heat > 0.85) return Bluetooth.PixelColors.WHITE;
      if (heat > 0.65) return FIRE_YELLOW;
      if (heat > 0.35) return Bluetooth.PixelColors.ORANGE;
      return Bluetooth.PixelColors.RED;
    } else {
      // Blue fire: white → cyan → blue → purple
      if (heat > 0.85) return Bluetooth.PixelColors.WHITE;
      if (heat > 0.65) return BLUE_FIRE_CYAN;
      if (heat > 0.35) return Bluetooth.PixelColors.BLUE;
      return Bluetooth.PixelColors.PURPLE;
    }
  }

  // ─── Canvas preview ───────────────────────────────────────────────────────

  colorByteToCSS(colorByte) {
    switch (colorByte) {
      case Bluetooth.PixelColors.WHITE:  return "#FFFFFF";
      case Bluetooth.PixelColors.OFF:    return "#000000";
      case Bluetooth.PixelColors.GREEN:  return "#00CC00";
      case Bluetooth.PixelColors.RED:    return "#CC0000";
      case Bluetooth.PixelColors.ORANGE: return "#FF6600";
      case Bluetooth.PixelColors.BLUE:   return "#0044CC";
      case Bluetooth.PixelColors.YELLOW: return "#CCCC00";
      default: {
        const hue = (colorByte / 180) * 360;
        return `hsl(${hue}, 100%, 50%)`;
      }
    }
  }

  drawPreview() {
    const pixels = this.getAnimationPixels();
    const w = this.canvas.width;
    const h = this.canvas.height;
    const cellW = w / GRID_W;
    const cellH = h / GRID_H;

    this.ctx.fillStyle = "#000";
    this.ctx.fillRect(0, 0, w, h);

    pixels.forEach((colorByte, key) => {
      const [x, y] = key.split(",").map(Number);
      this.ctx.fillStyle = this.colorByteToCSS(colorByte);
      this.ctx.fillRect(
        Math.round(x * cellW),
        Math.round(y * cellH),
        Math.ceil(cellW),
        Math.ceil(cellH)
      );
    });
  }

  // ─── BLE pixel queue ──────────────────────────────────────────────────────

  queueLEDUpdate() {
    const newPixels = this.getAnimationPixels();

    // Turn off pixels that are no longer lit
    this.prevPixels.forEach((colorByte, key) => {
      if (!newPixels.has(key)) {
        const [x, y] = key.split(",").map(Number);
        this.pixelQueue.push({ x, y, colorByte: Bluetooth.PixelColors.OFF });
      }
    });

    // Set pixels that are new or have changed colour
    newPixels.forEach((colorByte, key) => {
      if (this.prevPixels.get(key) !== colorByte) {
        const [x, y] = key.split(",").map(Number);
        this.pixelQueue.push({ x, y, colorByte });
      }
    });

    this.prevPixels = newPixels;

    if (!this.isWriting) {
      this.processQueue();
    }
  }

  async processQueue() {
    if (this.isWriting) return;
    this.isWriting = true;
    while (this.pixelQueue.length > 0 && this.bluetooth.isConnected()) {
      const update = this.pixelQueue.shift();
      try {
        if (update.clear) {
          await this.bluetooth.clearPixels();
        } else {
          await this.bluetooth.setPixel(update.x, update.y, update.colorByte);
        }
      } catch (err) {
        this.showStatus(`BLE write error: ${err.message}`, "error");
        break;
      }
    }
    this.isWriting = false;
  }

  // ─── Connection handling ──────────────────────────────────────────────────

  async handleConnect() {
    const deviceName = document.getElementById("device-name").value;
    const charUuid   = document.getElementById("char-uuid").value;

    if (!charUuid) {
      this.showStatus("Please enter a characteristic UUID.", "error");
      return;
    }

    this.showStatus("Connecting...", "info");
    try {
      await this.bluetooth.connect(deviceName || "");
      this.bluetooth.setCharacteristic(charUuid);
      await this.bluetooth.enterDrawMode();
      this.inDrawMode = true;
      this.showStatus("Connected! Select an animation to start.", "success");
    } catch (err) {
      this.showStatus(`Connection failed: ${err.message}`, "error");
    }
  }

  async handleDisconnect() {
    this.stopAnimation();
    this.bluetooth.disconnect();
    this.inDrawMode = false;
    this.prevPixels = new Map();
    this.pixelQueue = [];
    this.showStatus("Disconnected.", "info");
  }

  showStatus(message, type = "info") {
    const el = document.getElementById("status");
    el.textContent = message;
    el.className = `status ${type}`;
  }
}
