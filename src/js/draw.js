import Bluetooth from "./ble.js";
import PixelStream from "./pixel-stream.js";

// How often drawn pixels are sent. 15 times a second is the fastest rate tested
// to keep up, and everything drawn in between shares a packet.
const SEND_INTERVAL_MS = 1000 / 15;

export default class DrawingCanvas {
  constructor() {
    this.bluetooth = new Bluetooth();
    this.stream = new PixelStream(this.bluetooth);
    this.canvas = null;
    this.ctx = null;
    this.isDrawing = false;

    // Pointer input state. One stroke at a time: the first contact wins and any
    // other (a palm, a second finger) is ignored until it lifts.
    this.activePointerId = null;
    this.lastPoint = null;
    this.isErasing = false;
    this.stylusOnly = false;
    this.currentColor = { hue: 0, r: 255, g: 0, b: 0 }; // Red by default
    this.currentColorByte = 0x00; // Red
    this.recentColors = []; // Store up to 5 recent colors
    this.pixels = new Array(20 * 20).fill(0xFE); // Initialize with OFF

    // Special color modes
    this.isWhiteMode = false;
    this.isBlackMode = false;

    this.sendInterval = null;
  }

  init() {
    // Get canvas and context
    this.canvas = document.getElementById("led-canvas");
    this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });

    // Set up canvas rendering
    this.ctx.imageSmoothingEnabled = false;

    // Initialize with black background
    this.clearCanvas();

    // Set up event listeners
    this.setupEventListeners();

    // Initialize color display
    this.updateCurrentColorDisplay();

    // Honour the checkbox state the browser restored on reload
    const stylusOnly = document.getElementById("stylus-only");
    if (stylusOnly) {
      this.stylusOnly = stylusOnly.checked;
    }
    this.updatePointerInfo(null);

    this.startSending();

    this.showStatus("Ready. Connect to begin drawing.", "info");
  }

  setupEventListeners() {
    // Connection buttons
    document.getElementById("connect-btn").addEventListener("click", () => this.handleConnect());
    document.getElementById("disconnect-btn").addEventListener("click", () => this.handleDisconnect());

    // Canvas drawing events. Pointer events cover mouse, finger and stylus in a
    // single code path, and are the only ones that tell us which is which.
    this.canvas.addEventListener("pointerdown", (e) => this.handlePointerDown(e));
    this.canvas.addEventListener("pointermove", (e) => this.handlePointerMove(e));
    this.canvas.addEventListener("pointerup", (e) => this.handlePointerUp(e));
    this.canvas.addEventListener("pointercancel", (e) => this.handlePointerUp(e));
    // Safety net: if capture is taken away mid-stroke, end the stroke rather
    // than leave it stuck down.
    this.canvas.addEventListener("lostpointercapture", (e) => this.handlePointerUp(e));
    // A barrel-button press or long press raises a context menu that would
    // interrupt the stroke.
    this.canvas.addEventListener("contextmenu", (e) => e.preventDefault());

    // Stylus-only mode
    const stylusOnly = document.getElementById("stylus-only");
    if (stylusOnly) {
      stylusOnly.addEventListener("change", (e) => {
        this.stylusOnly = e.target.checked;
        this.showStatus(
          this.stylusOnly
            ? "Stylus-only mode: finger and palm contact ignored"
            : "All input accepted: finger, stylus and mouse",
          "info"
        );
      });
    }

    // Action buttons
    document.getElementById("clear-btn").addEventListener("click", () => this.clearCanvas());
    document.getElementById("send-all-btn").addEventListener("click", () => this.sendAllPixels());

    // Color selection
    document.getElementById("white-btn").addEventListener("click", () => this.selectWhite());
    document.getElementById("black-btn").addEventListener("click", () => this.selectBlack());
    document.getElementById("hue-slider").addEventListener("input", (e) => this.selectHue(e.target.value));
  }

  getCanvasCoordinates(event) {
    const rect = this.canvas.getBoundingClientRect();
    const scaleX = this.canvas.width / rect.width;
    const scaleY = this.canvas.height / rect.height;

    const x = Math.floor((event.clientX - rect.left) * scaleX);
    const y = Math.floor((event.clientY - rect.top) * scaleY);

    return { x, y };
  }

  isPenPointer(event) {
    return event.pointerType === "pen" || event.pointerType === "eraser";
  }

  isEraserPointer(event) {
    // The pen's eraser end is reported either as its own pointer type or as the
    // eraser button bit. Treat the barrel button as an eraser too, so the pen
    // can rub out without a trip to the colour buttons.
    if (event.pointerType === "eraser") return true;
    if ((event.buttons & 32) !== 0) return true;
    if (event.pointerType === "pen" && (event.buttons & 2) !== 0) return true;
    return false;
  }

  shouldHandlePointer(event) {
    if (this.stylusOnly) {
      return this.isPenPointer(event);
    }
    // Ignore secondary mouse buttons so a right-click does not start a stroke.
    if (event.pointerType === "mouse" && event.button > 0) {
      return false;
    }
    return true;
  }

  handlePointerDown(event) {
    if (!this.shouldHandlePointer(event)) return;
    // A stroke is already in progress: this is a palm or a second finger.
    if (this.activePointerId !== null) return;

    event.preventDefault();

    this.activePointerId = event.pointerId;
    this.isErasing = this.isEraserPointer(event);
    this.isDrawing = true;
    this.lastPoint = null;

    // Capture keeps the stroke alive when the pen strays off the canvas and
    // picks it up again when it returns.
    try {
      this.canvas.setPointerCapture(event.pointerId);
    } catch (error) {
      // Capture is a convenience; drawing still works without it.
    }

    // Record the colour once per stroke, not once per pixel: rebuilding the
    // swatch list on every sample is far too slow for a stylus.
    if (!this.isErasing) {
      this.addToRecentColors();
    }

    this.updatePointerInfo(event);
    this.drawFromEvent(event);
  }

  handlePointerMove(event) {
    if (!this.isDrawing || event.pointerId !== this.activePointerId) return;

    event.preventDefault();

    // The eraser end can be engaged part-way through a stroke.
    this.isErasing = this.isEraserPointer(event);

    // A stylus samples faster than the screen refreshes, so Chrome batches the
    // intermediate positions into this one event. Replaying them is what keeps
    // a quick stroke a line rather than a dotted trail.
    const samples = typeof event.getCoalescedEvents === "function"
      ? event.getCoalescedEvents()
      : [];

    if (samples.length > 0) {
      for (const sample of samples) {
        this.drawFromEvent(sample);
      }
    } else {
      this.drawFromEvent(event);
    }

    this.updatePointerInfo(event);
  }

  handlePointerUp(event) {
    if (event.pointerId !== this.activePointerId) return;

    try {
      if (this.canvas.hasPointerCapture(event.pointerId)) {
        this.canvas.releasePointerCapture(event.pointerId);
      }
    } catch (error) {
      // Already released.
    }

    this.activePointerId = null;
    this.isErasing = false;
    this.stopDrawing();
  }

  stopDrawing() {
    this.isDrawing = false;
    this.lastPoint = null;
  }

  drawFromEvent(event) {
    if (!this.isDrawing) return;

    const { x, y } = this.getCanvasCoordinates(event);

    if (this.lastPoint) {
      this.drawLine(this.lastPoint.x, this.lastPoint.y, x, y);
    } else {
      this.paintPixel(x, y);
    }

    this.lastPoint = { x, y };
  }

  drawLine(x0, y0, x1, y1) {
    // Bresenham, so that pixels between two samples are filled in.
    const dx = Math.abs(x1 - x0);
    const dy = -Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;

    let err = dx + dy;
    let x = x0;
    let y = y0;

    // The start point was painted by the previous sample, so step first and
    // paint after.
    while (x !== x1 || y !== y1) {
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        x += sx;
      }
      if (e2 <= dx) {
        err += dx;
        y += sy;
      }
      this.paintPixel(x, y);
    }
  }

  paintPixel(x, y) {
    if (x < 0 || x >= 20 || y < 0 || y >= 20) return;

    const colorByte = this.isErasing ? Bluetooth.PixelColors.OFF : this.currentColorByte;

    // Update local pixel array (column-major order for LED matrix)
    const index = x * 20 + y;

    // Nothing to do if the pixel is already this colour.
    if (this.pixels[index] === colorByte) return;

    this.pixels[index] = colorByte;

    // Draw on canvas
    this.ctx.fillStyle = this.isErasing ? "#000000" : this.getCurrentFillStyle();
    this.ctx.fillRect(x, y, 1, 1);

    if (this.bluetooth.isConnected()) {
      this.stream.set(x, y, colorByte);
    }
  }

  getCurrentFillStyle() {
    if (this.isBlackMode) return "#000000";
    if (this.isWhiteMode) return "#FFFFFF";
    return `hsl(${this.currentColor.hue}, 100%, 50%)`;
  }

  updatePointerInfo(event) {
    const info = document.getElementById("pointer-info");
    if (!info) return;

    if (!event) {
      info.textContent = "Input: waiting for first touch";
      return;
    }

    const parts = [event.pointerType || "unknown"];
    if (typeof event.pressure === "number" && event.pressure > 0) {
      parts.push(`pressure ${event.pressure.toFixed(2)}`);
    }
    if (this.isErasing) {
      parts.push("erasing");
    }

    info.textContent = `Input: ${parts.join(" \u00b7 ")}`;
  }

  startSending() {
    this.sendInterval = setInterval(() => this.sendPending(), SEND_INTERVAL_MS);
  }

  async sendPending() {
    if (this.stream.busy || !this.stream.hasPending() || !this.bluetooth.isConnected()) {
      return;
    }
    try {
      await this.stream.flush();
    } catch (error) {
      // The pixels are kept, so the next send tries them again
      console.error("Error sending pixels:", error);
      this.showStatus(`Error sending pixels, retrying: ${error.message}`, "error");
    }
  }

  async sendAllPixels() {
    if (!this.bluetooth.isConnected()) {
      this.showStatus("Please connect to device first", "error");
      return;
    }

    this.showStatus("Sending all pixels to device...", "info");

    try {
      this.pixels.forEach((colorByte, index) => {
        this.stream.set(Math.floor(index / 20), index % 20, colorByte);
      });
      await this.stream.finish();
      this.showStatus("Successfully sent all 400 pixels to device!", "success");
    } catch (error) {
      this.showStatus(`Error sending pixels: ${error.message}`, "error");
      console.error(error);
    }
  }

  async clearCanvas() {
    // Clear canvas to black
    this.ctx.fillStyle = "#000000";
    this.ctx.fillRect(0, 0, 20, 20);

    // Reset pixel array to OFF
    this.pixels.fill(0xFE);

    // Clear the LED matrix if connected
    if (this.bluetooth.isConnected()) {
      try {
        this.stream.clear();
        await this.stream.flush();
        this.showStatus("Canvas and LED matrix cleared", "success");
      } catch (error) {
        this.showStatus(`Cleared canvas but error clearing LEDs: ${error.message}`, "error");
        console.error(error);
      }
    }
  }

  selectWhite() {
    this.isWhiteMode = true;
    this.isBlackMode = false;
    this.currentColorByte = Bluetooth.PixelColors.WHITE;
    this.currentColor = { hue: 0, r: 255, g: 255, b: 255 };
    this.updateCurrentColorDisplay();
    this.addToRecentColors();
  }

  selectBlack() {
    this.isWhiteMode = false;
    this.isBlackMode = true;
    this.currentColorByte = Bluetooth.PixelColors.OFF;
    this.currentColor = { hue: 0, r: 0, g: 0, b: 0 };
    this.updateCurrentColorDisplay();
    this.addToRecentColors();
  }

  selectHue(hue) {
    this.isWhiteMode = false;
    this.isBlackMode = false;
    this.currentColor.hue = parseInt(hue);

    // Convert hue to RGB for display
    const rgb = this.hslToRgb(this.currentColor.hue, 100, 50);
    this.currentColor.r = rgb.r;
    this.currentColor.g = rgb.g;
    this.currentColor.b = rgb.b;

    // Convert to device color byte
    this.currentColorByte = Bluetooth.hslToPixelColor(this.currentColor.hue, 100, 50);

    this.updateCurrentColorDisplay();
  }

  hslToRgb(h, s, l) {
    s /= 100;
    l /= 100;

    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs((h / 60) % 2 - 1));
    const m = l - c / 2;

    let r, g, b;
    if (h < 60) {
      [r, g, b] = [c, x, 0];
    } else if (h < 120) {
      [r, g, b] = [x, c, 0];
    } else if (h < 180) {
      [r, g, b] = [0, c, x];
    } else if (h < 240) {
      [r, g, b] = [0, x, c];
    } else if (h < 300) {
      [r, g, b] = [x, 0, c];
    } else {
      [r, g, b] = [c, 0, x];
    }

    return {
      r: Math.round((r + m) * 255),
      g: Math.round((g + m) * 255),
      b: Math.round((b + m) * 255)
    };
  }

  updateCurrentColorDisplay() {
    const colorBox = document.getElementById("current-color");
    if (this.isBlackMode) {
      colorBox.style.backgroundColor = "#000000";
    } else if (this.isWhiteMode) {
      colorBox.style.backgroundColor = "#FFFFFF";
    } else {
      colorBox.style.backgroundColor = `hsl(${this.currentColor.hue}, 100%, 50%)`;
    }
  }

  addToRecentColors() {
    const colorKey = this.isBlackMode ? "black" :
                     this.isWhiteMode ? "white" :
                     `hue-${this.currentColor.hue}`;

    // Remove if already exists
    this.recentColors = this.recentColors.filter(c => c.key !== colorKey);

    // Add to front
    this.recentColors.unshift({
      key: colorKey,
      isBlack: this.isBlackMode,
      isWhite: this.isWhiteMode,
      hue: this.currentColor.hue,
      colorByte: this.currentColorByte
    });

    // Keep only 5 most recent
    this.recentColors = this.recentColors.slice(0, 5);

    this.updateRecentColorsDisplay();
  }

  updateRecentColorsDisplay() {
    const container = document.getElementById("recent-colors-list");
    container.innerHTML = "";

    this.recentColors.forEach(color => {
      const box = document.createElement("div");
      box.className = "recent-color-box";

      if (color.isBlack) {
        box.style.backgroundColor = "#000000";
      } else if (color.isWhite) {
        box.style.backgroundColor = "#FFFFFF";
      } else {
        box.style.backgroundColor = `hsl(${color.hue}, 100%, 50%)`;
      }

      box.addEventListener("click", () => {
        this.isBlackMode = color.isBlack;
        this.isWhiteMode = color.isWhite;
        this.currentColor.hue = color.hue;
        this.currentColorByte = color.colorByte;

        if (!color.isBlack && !color.isWhite) {
          document.getElementById("hue-slider").value = color.hue;
        }

        this.updateCurrentColorDisplay();
      });

      container.appendChild(box);
    });
  }

  async handleConnect() {
    const deviceName = document.getElementById("device-name").value;
    const charUuid = document.getElementById("char-uuid").value;

    if (!charUuid) {
      this.showStatus("Please enter characteristic UUID", "error");
      return;
    }

    this.showStatus("Connecting to device...", "info");

    try {
      await this.bluetooth.connect(deviceName || "");
      this.bluetooth.setCharacteristic(charUuid);

      // Enter draw mode on the LED matrix
      this.showStatus("Connected! Entering draw mode...", "info");
      await this.stream.begin();

      this.showStatus("Connected and ready! You can now draw and send to device.", "success");
    } catch (error) {
      this.showStatus(`Connection failed: ${error.message}`, "error");
      console.error(error);
    }
  }

  async handleDisconnect() {
    if (!this.bluetooth.isConnected()) {
      this.showStatus("No device connected", "error");
      return;
    }

    this.stream.discard();

    this.showStatus("Disconnecting...", "info");
    this.bluetooth.disconnect();

    this.showStatus("Disconnected successfully", "success");
  }

  showStatus(message, type = "info") {
    const statusEl = document.getElementById("status");
    statusEl.textContent = message;
    statusEl.className = `status ${type}`;
  }
}
