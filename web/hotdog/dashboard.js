"use strict";

// Demo data and files live only in this tab. This page does not contact a device.
const devices = [
  { name: "Redfinger 01", provider: "Redfinger", online: true, sharing: true, running: true, files: [] },
  { name: "UgPhone 01", provider: "UgPhone", online: true, sharing: false, running: false, files: [] },
  { name: "UgPhone 02", provider: "UgPhone", online: false, sharing: false, running: false, files: [] },
];
let selected = devices[0];
let controlEnabled = false;
let gestureStart = null;

const elements = Object.fromEntries(
  Array.from(document.querySelectorAll("[id]:not(symbol)"), (element) => [element.id, element]),
);
const activity = elements["activity-list"];
const clock = new Intl.DateTimeFormat("th-TH", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const sizeFormat = new Intl.NumberFormat("th-TH", { maximumFractionDigits: 1 });
const phone = elements.phone;
const viewport = elements.viewport;
const fileInput = elements["file-input"];
const dropZone = elements["drop-zone"];

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function icon(name) {
  const namespace = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(namespace, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(namespace, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

function note(message) {
  const now = new Date();
  const item = node("li");
  const time = node("time", "", clock.format(now));
  time.dateTime = now.toISOString();
  item.append(time, node("span", "", message));
  activity.prepend(item);
  if (activity.childElementCount > 6) activity.lastElementChild.remove();
  elements.announcement.textContent = message;
}

const deviceButtons = devices.map((device) => {
  const button = node("button", "device-button");
  button.type = "button";
  const badge = node("span", "device-icon");
  badge.append(icon("phone"));
  const text = node("span", "device-text");
  text.append(node("strong", "", device.name), node("small", "", device.online ? "พร้อมทดลอง" : "ออฟไลน์"));
  button.append(badge, text, node("span", `dot ${device.online ? "online" : "offline"}`));
  button.addEventListener("click", () => {
    if (selected === device) return;
    selected = device;
    controlEnabled = false;
    gestureStart = null;
    render();
    note(`เลือก ${device.name}`);
  });
  elements.devices.append(button);
  return button;
});
elements["device-count"].textContent = String(devices.length).padStart(2, "0");

function render() {
  for (const [index, button] of deviceButtons.entries()) {
    button.setAttribute("aria-pressed", String(devices[index] === selected));
  }
  elements["current-device"].textContent = selected.name;
  elements["device-state-dot"].className = `dot ${selected.online ? "online" : "offline"}`;
  elements["screen-description"].textContent = selected.provider;
  elements["screen-source"].textContent = !selected.sharing ? "ไม่มีภาพ"
    : controlEnabled ? "แตะ ปัด หรือกดลูกศร" : "จอจำลอง";
  phone.hidden = !selected.sharing;
  phone.disabled = !selected.sharing || !controlEnabled;
  if (phone.disabled) {
    phone.querySelectorAll(".tap-indicator, .swipe-trail").forEach((marker) => marker.remove());
  }
  elements["screen-idle"].hidden = selected.sharing;
  elements["idle-title"].textContent = selected.online ? "ยังไม่ได้เปิดจอตัวอย่าง" : "เครื่องตัวอย่างออฟไลน์";
  elements["idle-description"].textContent = selected.online ? "กดเริ่มดูเพื่อเปิดจอจำลอง" : "เลือกเครื่องที่พร้อมทดลองจากรายการ";
  elements["view-mode"].disabled = !selected.sharing;
  elements["control-mode"].disabled = !selected.sharing;
  elements["view-mode"].setAttribute("aria-pressed", String(!controlEnabled));
  elements["control-mode"].setAttribute("aria-pressed", String(controlEnabled));
  elements["share-toggle"].textContent = selected.sharing ? "หยุดดูจอ" : "เริ่มดูจอ Demo";
  elements["share-toggle"].disabled = !selected.online;
  elements.fullscreen.disabled = !selected.sharing;
  elements["program-status"].textContent = !selected.online ? "ไม่ทราบสถานะ" : selected.running ? "กำลังทำงาน" : "หยุดอยู่";
  elements["program-pill"].classList.toggle("running", selected.online && selected.running);
  elements.start.disabled = !selected.online || selected.running;
  elements.stop.disabled = !selected.online || !selected.running;
  const terminalStatus = elements["phone-widget-status"];
  const terminalText = selected.running ? "กำลังทำงาน" : "หยุดอยู่";
  if (terminalStatus.textContent !== terminalText) {
    terminalStatus.replaceChildren(node("span", "terminal-output", terminalText));
  }
  phone.classList.toggle("running", selected.running);
  renderFiles();
}

function setRunning(running) {
  if (!selected.online || selected.running === running) return;
  selected.running = running;
  render();
  note(`${selected.name} · ${running ? "Start" : "Stop"} โปรแกรม (Demo)`);
}

elements.start.addEventListener("click", () => setRunning(true));
elements.stop.addEventListener("click", () => setRunning(false));
elements["share-toggle"].addEventListener("click", () => {
  if (!selected.online) return;
  selected.sharing = !selected.sharing;
  controlEnabled = false;
  gestureStart = null;
  render();
  note(`${selected.name} · ${selected.sharing ? "เปิด" : "หยุดดู"}จอตัวอย่าง`);
});

function setControl(enabled) {
  if (!selected.sharing || controlEnabled === enabled) return;
  controlEnabled = enabled;
  gestureStart = null;
  render();
  note(enabled ? "เปิดโหมดทดลองควบคุมจอ" : "กลับสู่โหมดดูอย่างเดียว");
}

elements["view-mode"].addEventListener("click", () => setControl(false));
elements["control-mode"].addEventListener("click", () => setControl(true));
elements.fullscreen.hidden = !document.fullscreenEnabled;
elements.fullscreen.addEventListener("click", async () => {
  try {
    await viewport.requestFullscreen();
  } catch {
    note("เบราว์เซอร์ไม่อนุญาตให้ขยายจอในหน้านี้");
  }
});

const swipeKeys = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };

function phonePoint(clientX, clientY) {
  const bounds = phone.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(phone.clientWidth, clientX - bounds.left - phone.clientLeft)),
    y: Math.max(0, Math.min(phone.clientHeight, clientY - bounds.top - phone.clientTop)),
  };
}

function showGesture(start, end = start) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const distance = Math.hypot(dx, dy);
  const swipe = distance > 15;
  const marker = node("span", swipe ? "swipe-trail" : "tap-indicator");
  marker.setAttribute("aria-hidden", "true");
  marker.style.left = `${swipe ? start.x : end.x}px`;
  marker.style.top = `${swipe ? start.y : end.y}px`;
  let kind = "แตะ";
  if (swipe) {
    marker.style.width = `${distance}px`;
    marker.style.setProperty("--swipe-angle", `${Math.atan2(dy, dx)}rad`);
    const direction = Math.abs(dx) >= Math.abs(dy) ? (dx > 0 ? "ขวา" : "ซ้าย") : (dy > 0 ? "ลง" : "ขึ้น");
    kind = `ปัด${direction}`;
  }
  phone.append(marker);
  setTimeout(() => marker.remove(), 520);
  note(`${selected.name} · ทดลอง${kind}`);
}

phone.addEventListener("pointerdown", (event) => {
  if (!controlEnabled || !event.isPrimary || event.button !== 0) return;
  gestureStart = { id: event.pointerId, point: phonePoint(event.clientX, event.clientY) };
  phone.setPointerCapture(event.pointerId);
});
phone.addEventListener("lostpointercapture", () => { gestureStart = null; });
phone.addEventListener("pointerup", (event) => {
  if (!controlEnabled || gestureStart?.id !== event.pointerId) return;
  const start = gestureStart.point;
  gestureStart = null;
  showGesture(start, phonePoint(event.clientX, event.clientY));
});
phone.addEventListener("click", (event) => {
  if (!controlEnabled || event.detail !== 0) return;
  showGesture({ x: phone.clientWidth / 2, y: phone.clientHeight / 2 });
});
phone.addEventListener("keydown", (event) => {
  if (!controlEnabled || !Object.hasOwn(swipeKeys, event.key)) return;
  event.preventDefault();
  if (event.repeat) return;
  const [dx, dy] = swipeKeys[event.key];
  const x = phone.clientWidth / 2;
  const y = phone.clientHeight / 2;
  showGesture({ x: x - dx * 16, y: y - dy * 16 }, { x: x + dx * 16, y: y + dy * 16 });
});

function fileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${sizeFormat.format(bytes / 1024)} KB`;
  return `${sizeFormat.format(bytes / (1024 * 1024))} MB`;
}

function renderFiles() {
  const list = elements["file-list"];
  const items = selected.files.map((file, index) => {
    const item = node("li");
    const remove = node("button", "icon-button");
    remove.type = "button";
    remove.setAttribute("aria-label", `นำ ${file.name} ออกจากรายการ`);
    remove.append(icon("close"));
    remove.addEventListener("click", () => {
      selected.files.splice(index, 1);
      renderFiles();
      fileInput.focus();
      note(`นำ ${file.name} ออกจากรายการของ ${selected.name}`);
    });
    item.append(icon("file"), node("span", "file-name", file.name),
      node("span", "file-size", fileSize(file.size)), remove);
    return item;
  });
  list.replaceChildren(...items);
  list.hidden = items.length === 0;
}

function addFiles(files) {
  if (!files.length) return;
  selected.files.push(...files);
  renderFiles();
  note(`${selected.name} · เลือก ${files.length} ไฟล์ในเบราว์เซอร์`);
}

fileInput.addEventListener("change", () => {
  addFiles(fileInput.files);
  fileInput.value = "";
});
dropZone.addEventListener("dragover", (event) => {
  if (!event.dataTransfer.types.includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
  dropZone.classList.add("drag-over");
});
dropZone.addEventListener("dragleave", (event) => {
  if (!dropZone.contains(event.relatedTarget)) dropZone.classList.remove("drag-over");
});
dropZone.addEventListener("drop", (event) => {
  event.preventDefault();
  dropZone.classList.remove("drag-over");
  addFiles(event.dataTransfer.files);
});

render();
note("เปิดพื้นที่ทดลอง · ยังไม่ได้เชื่อมต่อ Cloud Phone");
