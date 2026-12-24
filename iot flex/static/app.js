const fingers = ["Pinky", "Ring", "Middle", "Index", "Thumb"];
const elements = {
  syncBadge: document.querySelector("#sync-badge"),
  sensorCount: document.querySelector("#sensor-count"),
  sensorSub: document.querySelector("#sensor-sub"),
  modeStatus: document.querySelector("#mode-status"),
  modeSub: document.querySelector("#mode-sub"),
  confidenceValue: document.querySelector("#confidence-val"),
  confidenceSub: document.querySelector("#confidence-sub"),
  latestMatch: document.querySelector("#latest-match"),
  latestTime: document.querySelector("#latest-time"),
  bestCommand: document.querySelector("#best-command"),
  bestHint: document.querySelector("#best-hint"),
  scoresList: document.querySelector("#scores-list"),
  leftStatus: document.querySelector("#port-l"),
  rightStatus: document.querySelector("#port-r"),
  leftBadge: document.querySelector("#badge-l"),
  rightBadge: document.querySelector("#badge-r"),
  leftReadings: document.querySelector("#chips-l"),
  rightReadings: document.querySelector("#chips-r"),
  leftSelect: document.querySelector("#left-port-select"),
  rightSelect: document.querySelector("#right-port-select"),
  refreshPorts: document.querySelector("#refresh-ports"),
  connectButton: document.querySelector("#connect-ports"),
  portMessage: document.querySelector("#port-message"),
  calibrationHand: document.querySelector("#calibration-hand"),
  calibrationRows: document.querySelector("#calibration-rows"),
  calibrationMessage: document.querySelector("#calibration-message"),
  saveCalibration: document.querySelector("#save-calibration"),
};

const API_BASE_URL = ["5500", "5501"].includes(window.location.port)
  ? "http://127.0.0.1:8000"
  : "";
let refreshInProgress = false;
let connecting = false;
let scanningPorts = false;
let portListInitialized = false;
let portSelectionTouched = false;
let lastPortListKey = "";
let latestRawReadings = { L: null, R: null };
let latestNormalizedReadings = { L: null, R: null };
let latestReadingsAreLive = { L: false, R: false };

async function requestJson(path, options) {
  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), 5000);
  try {
    let response;
    try {
      response = await fetch(`${API_BASE_URL}${path}`, {
        ...options,
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error("API timed out. Restart the FastAPI server and try again.");
      }
      throw error;
    }

    let body;
    try {
      body = await response.json();
    } catch {
      body = {};
    }
    if (!response.ok) {
      const detail = body.detail;
      const detailMessage = typeof detail === "string"
        ? detail
        : Array.isArray(detail)
          ? detail.map((item) => {
            const location = Array.isArray(item.loc) ? item.loc.slice(1).join(".") : "request";
            return `${location}: ${item.msg ?? "invalid value"}`;
          }).join("; ")
          : "";
      throw new Error(detailMessage || `Request failed (${response.status})`);
    }
    return body;
  } finally {
    window.clearTimeout(timeoutId);
  }
}

function setPortMessage(message, type = "") {
  elements.portMessage.textContent = message;
  elements.portMessage.className = `port-message ${type}`.trim();
}

function fillPortSelect(select, ports, selectedValue) {
  const previousValue = select.value;
  const options = [new Option("Select COM port…", "")];
  for (const port of ports) {
    const label = port.description && port.description !== port.device
      ? `${port.device} — ${port.description}`
      : port.device;
    options.push(new Option(label, port.device));
  }
  select.replaceChildren(...options);
  const requestedValue = portSelectionTouched ? previousValue : selectedValue || previousValue;
  if (ports.some((port) => port.device === requestedValue)) {
    select.value = requestedValue;
  }
}

async function loadPorts(manual = false) {
  if (scanningPorts) return;
  scanningPorts = true;
  if (manual) elements.refreshPorts.disabled = true;
  try {
    const result = await requestJson("/ports", { headers: { Accept: "application/json" } });
    const ports = Array.isArray(result.ports) ? result.ports : [];
    const portListKey = ports
      .map((port) => `${port.device}:${port.description}`)
      .sort()
      .join("|");
    const listChanged = !portListInitialized || portListKey !== lastPortListKey;

    if (listChanged) {
      fillPortSelect(elements.leftSelect, ports, result.selected?.L);
      fillPortSelect(elements.rightSelect, ports, result.selected?.R);
      portListInitialized = true;
      lastPortListKey = portListKey;
    }

    if (manual || listChanged) {
      setPortMessage(ports.length
        ? `${ports.length} serial port${ports.length === 1 ? "" : "s"} found. Select a hand to use.`
        : "No serial ports found. Connect an ESP32, then refresh or wait for auto-scan.");
    }
  } catch (error) {
    if (manual || !portListInitialized) {
      setPortMessage(error.message || "Could not load COM ports.", "error");
    }
  } finally {
    scanningPorts = false;
    if (manual) elements.refreshPorts.disabled = false;
  }
}

function updatePort(hand, status) {
  const isLeft = hand === "L";
  const statusElement = isLeft ? elements.leftStatus : elements.rightStatus;
  const badgeElement = isLeft ? elements.leftBadge : elements.rightBadge;
  const value = String(status ?? "No status reported");
  const state = value.startsWith("connected")
    ? "connected"
    : value.startsWith("connecting")
      ? "connecting"
      : value.startsWith("disconnected")
        ? "error"
        : "waiting";

  statusElement.textContent = value;
  badgeElement.className = `status-tag ${state}`;
  badgeElement.textContent = state === "connected"
    ? "CONNECTED"
    : state === "connecting"
      ? "CONNECTING"
      : state === "error"
        ? "ERROR"
        : value.startsWith("disabled") ? "NOT SELECTED" : "WAITING";
}

function updateReadings(container, values) {
  container.replaceChildren(...fingers.map((name, index) => {
    const value = Array.isArray(values) ? Number(values[index]) : Number.NaN;
    const valid = Number.isFinite(value);
    const normalized = valid ? Math.max(0, Math.min(1, value)) : 0;
    const row = document.createElement("div");
    row.className = "chip";

    const label = document.createElement("span");
    label.textContent = name;
    const reading = document.createElement("span");
    reading.className = "chip-value";
    reading.textContent = valid ? normalized.toFixed(2) : "—";
    const meter = document.createElement("span");
    meter.className = "chip-meter";
    const fill = document.createElement("span");
    fill.style.width = `${normalized * 100}%`;
    meter.append(fill);
    row.append(label, reading, meter);
    return row;
  }));
}

function buildCalibrationRows() {
  elements.calibrationRows.replaceChildren(...fingers
    .map((name, index) => ({ name, index }))
    .map(({ name, index }) => {
      const row = document.createElement("tr");
      row.dataset.index = String(index);

      const label = document.createElement("th");
      label.scope = "row";
      label.textContent = name;

      const rawCell = document.createElement("td");
      rawCell.className = "calibration-raw";
      const rawInput = document.createElement("input");
      rawInput.type = "number";
      rawInput.min = "0";
      rawInput.max = "4095";
      rawInput.step = "1";
      rawInput.className = "calibration-input";
      rawInput.dataset.kind = "raw";
      rawInput.dataset.index = String(index);
      rawInput.setAttribute("aria-label", `${name} raw calibration reference`);
      rawCell.append(rawInput);

      const percentCell = document.createElement("td");
      percentCell.className = "calibration-percent";
      const percentWrap = document.createElement("label");
      percentWrap.className = "calibration-percent-input";
      const percentInput = document.createElement("input");
      percentInput.type = "number";
      percentInput.min = "0";
      percentInput.max = "100";
      percentInput.step = "0.1";
      percentInput.className = "calibration-input";
      percentInput.dataset.kind = "percent";
      percentInput.dataset.index = String(index);
      percentInput.setAttribute("aria-label", `${name} target percentage`);
      const percentSuffix = document.createElement("span");
      percentSuffix.textContent = "%";
      percentWrap.append(percentInput, percentSuffix);
      percentCell.append(percentWrap);

      const bentCell = document.createElement("td");
      bentCell.dataset.value = "bent-state";
      const bentBadge = document.createElement("span");
      bentBadge.className = "calibration-state";
      bentBadge.textContent = "—";
      bentCell.append(bentBadge);

      row.append(label, rawCell, percentCell, bentCell);
      return row;
    }));

  updateCalibrationReadings();
}

function updateCalibrationReadings() {
  const hand = elements.calibrationHand.value;
  const rawValues = latestRawReadings[hand];
  const normalizedValues = latestNormalizedReadings[hand];

  for (const row of elements.calibrationRows.querySelectorAll("tr")) {
    const index = Number(row.dataset.index);
    const raw = Array.isArray(rawValues) ? Number(rawValues[index]) : Number.NaN;
    const bend = Array.isArray(normalizedValues) ? Number(normalizedValues[index]) : Number.NaN;
    const rawInput = row.querySelector('input[data-kind="raw"]');
    const percentInput = row.querySelector('input[data-kind="percent"]');
    const stateBadge = row.querySelector(".calibration-state");

    if (Number.isFinite(raw)) {
      const normalizedInput = raw >= 0 && raw <= 1;
      rawInput.max = normalizedInput ? "1" : "4095";
      rawInput.step = normalizedInput ? "0.001" : "1";
      if (rawInput.dataset.dirty !== "true") {
        rawInput.value = normalizedInput ? raw.toFixed(3) : String(Math.round(raw));
      }
    } else if (rawInput.dataset.dirty !== "true") {
      rawInput.value = "";
    }
    if (Number.isFinite(bend) && percentInput.dataset.dirty !== "true") {
      percentInput.value = (Math.max(0, Math.min(1, bend)) * 100).toFixed(1);
    }

    const isBent = Number.isFinite(bend) && bend >= 0.5;
    stateBadge.textContent = Number.isFinite(bend) ? isBent ? "BENT" : "OPEN" : "—";
    stateBadge.className = `calibration-state ${isBent ? "bent" : "open"}`;
  }
}

function setCalibrationMessage(message, type = "") {
  elements.calibrationMessage.textContent = message;
  elements.calibrationMessage.className = `calibration-message ${type}`.trim();
}

async function saveCalibration() {
  const hand = elements.calibrationHand.value;
  const targetRaw = Array(5).fill(null);
  const targetPercent = Array(5).fill(null);

  for (const row of elements.calibrationRows.querySelectorAll("tr")) {
    const index = Number(row.dataset.index);
    const rawInput = row.querySelector('input[data-kind="raw"]');
    const percentInput = row.querySelector('input[data-kind="percent"]');
    const rawChanged = rawInput.dataset.dirty === "true";
    const percentChanged = percentInput.dataset.dirty === "true";
    if (!rawChanged && !percentChanged) continue;

    const raw = rawChanged ? rawInput.valueAsNumber : Number(latestRawReadings[hand]?.[index]);
    const percent = percentInput.valueAsNumber;
    const rawMaximum = Number(rawInput.max);
    if (!Number.isFinite(raw) || raw < 0 || raw > rawMaximum) {
      rawInput.focus();
      setCalibrationMessage(`Raw must be between 0 and ${rawMaximum}.`, "error");
      return;
    }
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
      percentInput.focus();
      setCalibrationMessage("Percentage must be between 0 and 100.", "error");
      return;
    }
    targetRaw[index] = raw;
    targetPercent[index] = percent / 100;
  }
  if (targetRaw.every((value) => value === null)) {
    setCalibrationMessage("Change a Raw value or % value before saving.", "error");
    return;
  }
  if (!latestReadingsAreLive[hand]) {
    setCalibrationMessage("Wait for live readings from the selected hand before saving.", "error");
    return;
  }

  elements.saveCalibration.disabled = true;
  setCalibrationMessage("Saving Raw and percentage calibration…");
  try {
    const result = await requestJson("/calibration", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        hand,
        target_raw: targetRaw,
        target_percent: targetPercent,
      }),
    });
    for (const input of elements.calibrationRows.querySelectorAll(".calibration-input")) {
      input.dataset.dirty = "false";
    }
    await refreshDashboard();
    buildCalibrationRows();
    setCalibrationMessage(
      `${hand === "L" ? "Left" : "Right"} hand Raw and percentage calibration saved.`,
      "success",
    );
  } catch (error) {
    setCalibrationMessage(error.message || "Could not save calibration.", "error");
  } finally {
    elements.saveCalibration.disabled = false;
  }
}

function updateScores(probabilities) {
  const scores = Object.entries(probabilities ?? {})
    .map(([name, value]) => [name, Number(value)])
    .filter(([, value]) => Number.isFinite(value))
    .sort((a, b) => b[1] - a[1]);

  if (!scores.length) {
    const message = document.createElement("p");
    message.className = "muted-copy";
    message.textContent = "Pose and direction are shown above; this app does not calculate gesture scores.";
    elements.scoresList.replaceChildren(message);
    return;
  }

  elements.scoresList.replaceChildren(...scores.map(([name, rawValue]) => {
    const value = Math.max(0, Math.min(1, rawValue));
    const row = document.createElement("div");
    row.className = "score-row";
    const label = document.createElement("span");
    label.className = "score-name";
    label.textContent = name;
    const track = document.createElement("span");
    track.className = "score-track";
    const fill = document.createElement("span");
    fill.className = "score-fill";
    fill.style.width = `${value * 100}%`;
    track.append(fill);
    const score = document.createElement("span");
    score.className = "score-value";
    score.textContent = `${Math.round(value * 100)}%`;
    row.append(label, track, score);
    return row;
  }));
}

function updatePrediction(prediction) {
  const label = prediction?.prediction ?? "Ready";
  elements.latestMatch.textContent = String(label);
  elements.bestCommand.textContent = `${label}.`;
  elements.bestHint.textContent = label === "..."
    ? "No configured gesture is a close match yet."
    : label === "Ready"
      ? "Connect both hands and send flex readings."
      : "Current flex pose and MPU direction from both connected hands.";

  const rawConfidence = prediction?.confidence;
  const confidence = Number(rawConfidence);
  const validConfidence = rawConfidence !== null
    && rawConfidence !== undefined
    && Number.isFinite(confidence);
  const percent = validConfidence ? Math.round(confidence * 100) : null;
  elements.confidenceValue.textContent = percent === null ? "—" : `${percent}%`;
  elements.confidenceSub.textContent = percent === null
    ? "Pose / direction only"
    : `${percent}% best rule match`;

  const timestamp = Number(prediction?.updated_at);
  const matchedAt = Number.isFinite(timestamp) && timestamp > 0
    ? new Date(timestamp * 1000).toLocaleTimeString()
    : "No match yet";
  elements.latestTime.textContent = matchedAt;
  updateScores(prediction?.probabilities);
}

async function refreshDashboard() {
  if (refreshInProgress) return;
  refreshInProgress = true;
  try {
    const status = await requestJson("/status", { headers: { Accept: "application/json" } });
    const count = Number(status.window_samples) || 0;
    elements.syncBadge.className = `pill ${count > 0 ? "online" : "muted"}`;
    elements.syncBadge.textContent = count === 2 ? "Both hands connected" : `${count} / 2 hands connected`;
    elements.sensorCount.textContent = `${count} / 2`;
    elements.sensorSub.textContent = count === 2
      ? "Both hands sending data"
      : count === 1 ? "One hand sending data" : "Waiting for sensor data";
    elements.modeStatus.textContent = status.mode ?? "USB Serial";
    elements.modeSub.textContent = `Baud rate: ${status.baud_rate ?? 115200}`;
    updatePort("L", status.ports?.L);
    updatePort("R", status.ports?.R);
    latestRawReadings = status.latest_raw_values ?? latestRawReadings;
    latestNormalizedReadings = status.latest_values ?? latestNormalizedReadings;
    latestReadingsAreLive = status.live_readings ?? latestReadingsAreLive;
    updateCalibrationReadings();
    updateReadings(elements.leftReadings, status.latest_values?.L);
    updateReadings(elements.rightReadings, status.latest_values?.R);
    updatePrediction(status.latest_prediction);
  } catch (error) {
    elements.syncBadge.className = "pill offline";
    elements.syncBadge.textContent = "API unavailable";
    setPortMessage(error.message || "Could not load device status.", "error");
  } finally {
    refreshInProgress = false;
  }
}

async function connectSelectedPorts() {
  const leftPort = elements.leftSelect.value;
  const rightPort = elements.rightSelect.value;
  if (!leftPort || !rightPort) {
    if (!leftPort && !rightPort) {
      setPortMessage("Select a COM port for at least one hand.", "error");
      return;
    }
  } else if (leftPort === rightPort) {
    setPortMessage("Choose two different COM ports.", "error");
    return;
  }

  connecting = true;
  elements.connectButton.disabled = true;
  setPortMessage("Connecting to the selected serial ports…");
  try {
    await requestJson("/connect", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        left_port: leftPort,
        right_port: rightPort,
      }),
    });
    const selectedHands = [
      leftPort ? `left hand (${leftPort})` : null,
      rightPort ? `right hand (${rightPort})` : null,
    ].filter(Boolean);
    setPortMessage(`Connecting ${selectedHands.join(" and ")}.`, "success");
    await refreshDashboard();
  } catch (error) {
    setPortMessage(error.message || "Could not connect to the selected ports.", "error");
  } finally {
    connecting = false;
    elements.connectButton.disabled = false;
  }
}

elements.leftSelect.addEventListener("change", () => { portSelectionTouched = true; });
elements.rightSelect.addEventListener("change", () => { portSelectionTouched = true; });
elements.refreshPorts.addEventListener("click", () => loadPorts(true));
elements.connectButton.addEventListener("click", connectSelectedPorts);
elements.calibrationHand.addEventListener("change", () => {
  for (const input of elements.calibrationRows.querySelectorAll(".calibration-input")) {
    input.dataset.dirty = "false";
  }
  updateCalibrationReadings();
  setCalibrationMessage("Edit a Raw reference or target percentage, then save.");
});
elements.calibrationRows.addEventListener("input", (event) => {
  if (event.target instanceof HTMLInputElement) event.target.dataset.dirty = "true";
});
elements.saveCalibration.addEventListener("click", saveCalibration);
buildCalibrationRows();
loadPorts(true);
refreshDashboard();
window.setInterval(refreshDashboard, 1500);
window.setInterval(() => loadPorts(), 3000);
