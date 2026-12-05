"use strict";

const get = (id) => document.getElementById(id);
const frame = get("frame");
const state = get("stream-state");
const pairButton = get("pair-button");
const stopButton = get("stop-button");
const details = get("pair-details");
const note = get("pair-note");
const actionNote = get("action-note");
const control = get("enable-control");
const programButtons = [get("check-program"), get("start-program"), get("stop-program")];
const files = get("live-file");
const sendFile = get("send-file");
const labels = {
  waiting: "รอเชื่อมต่อ",
  connected: "รอภาพจาก Android",
  sharing: "กำลังแชร์จอ",
  stale: "ไม่ได้รับภาพ",
};
let key = "";
let timer;
let codeTimer;
let revision = 0;
let session = "";
let sequence = 0;
let imageUrl = "";
let phase = "waiting";
let capabilities = {};
let currentTask = null;
let lastResult = "";
let submitting = false;
let gesture = null;
const programs = {
  running: "กำลังทำงาน", stopped: "หยุดอยู่", starting: "กำลังเปิด",
  stopping: "กำลังหยุด", unavailable: "Termux ไม่พร้อม", unknown: "ไม่ทราบสถานะ",
};

get("server-address").textContent = location.origin;

function request(path, method = "GET", body, contentType) {
  const headers = { Authorization: `Bearer ${key}` };
  if (contentType) headers["Content-Type"] = contentType;
  return fetch(path, {
    method, cache: "no-store", headers, body,
  });
}

function updateImage(url) {
  const previous = imageUrl;
  imageUrl = url;
  if (url) frame.src = url;
  else frame.removeAttribute("src");
  frame.hidden = !url;
  get("frame-empty").hidden = Boolean(url);
  if (previous) URL.revokeObjectURL(previous);
  updateControls();
}

function hideCode() {
  details.hidden = true;
  get("pair-code").textContent = "";
  clearTimeout(codeTimer);
}

function showPhase(next, deviceName) {
  phase = next;
  const label = labels[next];
  if (state.textContent !== label) state.textContent = label;
  state.classList.toggle("running", next === "sharing");
  get("device-name").textContent = deviceName || "ยังไม่มีเครื่องที่เชื่อมต่อ";
  if (next !== "sharing") get("live-program-state").textContent = programs.unknown;
  pairButton.disabled = next !== "waiting";
  updateControls();
}

function updateControls() {
  const sharing = phase === "sharing" && Boolean(imageUrl);
  const busy = submitting || ["queued", "working"].includes(currentTask?.status);
  control.disabled = !sharing || !capabilities.control;
  if (control.disabled) {
    control.checked = false;
    gesture = null;
  }
  frame.classList.toggle("controllable", control.checked && !busy);
  get("control-hint").textContent = control.checked ? "แตะหรือปัดบนภาพ" : "ต้องอนุญาตบน Android ก่อน";
  for (const button of programButtons) button.disabled = !sharing || !capabilities.termux || busy;
  files.disabled = !sharing || !capabilities.files || busy;
  sendFile.disabled = files.disabled;
}

function showTask(task) {
  currentTask = task;
  if (!task) return;
  const mark = `${task.id}:${task.status}`;
  if (mark === lastResult) return;
  lastResult = mark;
  if (task.status === "queued" || task.status === "working") {
    actionNote.textContent = task.kind === "save-file" ? "ส่งขึ้น relay แล้ว รอ Android บันทึก" : "รอผลจาก Android";
    return;
  }
  if (task.status === "done") {
    actionNote.textContent = task.kind === "save-file" ? `บันทึกแล้ว: Download/hotdog/${task.result}`
      : programs[task.result] || "Android รับคำสั่งแล้ว";
    return;
  }
  const errors = {
    timeout: "ไม่ได้รับผลจาก Android ภายในเวลาที่กำหนด",
    termux_unavailable: "Termux ไม่พร้อม ตรวจสิทธิ์ Run commands in Termux และการติดตั้ง hotdog",
    storage_failed: "Android บันทึกไฟล์ไม่สำเร็จ",
    root_unavailable: "Android แตะหรือปัดไม่ได้ ตรวจสิทธิ์ root",
    screen_changed: "ขนาดจอเปลี่ยน ให้รอภาพใหม่แล้วลองอีกครั้ง",
    not_approved: "คำสั่งนี้ไม่ได้รับอนุญาตบน Android",
  };
  actionNote.textContent = errors[task.result] || "Android ดำเนินการไม่สำเร็จ";
}

async function readFrame(data, currentRevision) {
  const response = await request(`/api/frame?session=${encodeURIComponent(data.session)}`);
  if (revision !== currentRevision) return;
  if (response.status === 204) updateImage("");
  if (response.status !== 200) return;
  const image = await response.blob();
  if (revision !== currentRevision) return;
  updateImage(URL.createObjectURL(image));
  sequence = Number(response.headers.get("X-Frame-Sequence"));
}

async function refresh(currentRevision = revision) {
  try {
    const response = await request("/api/session");
    if (response.status === 401) {
      if (revision !== currentRevision) return;
      key = "";
      hideCode();
      updateImage("");
      showPhase("waiting");
      stopButton.disabled = true;
      note.textContent = "Viewer key ไม่ถูกต้องหรือเซิร์ฟเวอร์เริ่มใหม่";
      return;
    }
    if (!response.ok) throw new Error("Relay unavailable");
    const data = await response.json();
    if (revision !== currentRevision) return;
    if (session !== (data.session || "")) {
      session = data.session || "";
      sequence = 0;
      control.checked = false;
      gesture = null;
      updateImage("");
      if (session) {
        hideCode();
        note.textContent = "จับคู่กับ Android แล้ว";
      }
    }
    capabilities = data.capabilities || {};
    get("live-program-state").textContent = programs[data.program] || programs.unknown;
    showTask(data.task);
    showPhase(data.status, data.name);
    stopButton.disabled = !session && details.hidden;
    if (data.status !== "sharing") updateImage("");
    else if (sequence !== data.sequence || !imageUrl) await readFrame(data, currentRevision);
  } catch {
    if (revision !== currentRevision) return;
    updateImage("");
    showPhase("stale");
    pairButton.disabled = false;
    note.textContent = "ติดต่อเซิร์ฟเวอร์ไม่ได้ กำลังลองใหม่";
  } finally {
    if (key && currentRevision === revision) timer = setTimeout(() => refresh(currentRevision), 500);
  }
}

get("pair-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const enteredKey = get("viewer-key").value.trim();
  if (!enteredKey) return;
  const currentRevision = ++revision;
  clearTimeout(timer);
  hideCode();
  key = enteredKey;
  pairButton.disabled = true;
  stopButton.disabled = true;
  try {
    const response = await request("/api/pairing", "POST");
    if (revision !== currentRevision) return;
    if (response.status === 409) {
      note.textContent = "มีเครื่องเชื่อมต่ออยู่แล้ว";
    } else if (response.ok) {
      const data = await response.json();
      if (revision !== currentRevision) return;
      get("pair-code").textContent = data.code;
      details.hidden = false;
      note.textContent = "กรอกรหัสบนแอปแล้วกดอนุญาตแชร์จอ";
      codeTimer = setTimeout(() => {
        hideCode();
        note.textContent = "รหัสหมดอายุ สร้างรหัสใหม่เพื่อจับคู่";
      }, data.expires_in * 1000);
    } else if (response.status === 503 && (await response.json()).error === "relay_not_configured") {
      key = "";
      pairButton.disabled = false;
      note.textContent = "Vercel ยังไม่ได้ตั้งที่อยู่เซิร์ฟเวอร์แชร์จอ";
      return;
    } else if (response.status !== 401) {
      throw new Error("Pairing failed");
    }
  } catch {
    note.textContent = "สร้างรหัสไม่ได้ ลองใหม่อีกครั้ง";
  }
  if (revision === currentRevision) refresh(currentRevision);
});

stopButton.addEventListener("click", async () => {
  const currentRevision = ++revision;
  clearTimeout(timer);
  stopButton.disabled = true;
  pairButton.disabled = true;
  try {
    const response = await request("/api/session", "DELETE");
    if (!response.ok) throw new Error("Stop failed");
    hideCode();
    updateImage("");
    note.textContent = "ยุติการแชร์แล้ว ต้องจับคู่ใหม่ก่อนเริ่มอีกครั้ง";
  } catch {
    note.textContent = "ยุติจากเว็บไม่สำเร็จ ให้กดหยุดจากแอป Android";
  }
  refresh(currentRevision);
});

async function submitAction(path, body, contentType) {
  if (phase !== "sharing" || !session || submitting || ["queued", "working"].includes(currentTask?.status)) return;
  const revisionAtStart = revision;
  submitting = true;
  updateControls();
  try {
    const divider = path.includes("?") ? "&" : "?";
    const response = await request(`${path}${divider}session=${encodeURIComponent(session)}`, "POST", body, contentType);
    if (revisionAtStart !== revision) return;
    if (!response.ok) {
      actionNote.textContent = response.status === 409 ? "สถานะเปลี่ยนหรือเครื่องกำลังทำงาน ลองอีกครั้ง"
        : response.status === 403 ? "ยังไม่ได้อนุญาตคำสั่งนี้บน Android" : "ส่งคำสั่งไม่สำเร็จ";
      return;
    }
    const task = await response.json();
    if (revisionAtStart === revision) showTask(task);
  } catch {
    if (revisionAtStart === revision) actionNote.textContent = "ติดต่อ relay ไม่สำเร็จ";
  } finally {
    submitting = false;
    updateControls();
  }
}

function sendTask(data) {
  return submitAction("/api/task", JSON.stringify(data), "application/json");
}

control.addEventListener("change", updateControls);
programButtons.forEach((button, index) => {
  button.addEventListener("click", () => {
    if (capabilities.termux) sendTask({ kind: ["program-status", "program-start", "program-stop"][index] });
  });
});

function imagePoint(event) {
  const bounds = frame.getBoundingClientRect();
  const unit = (value, length) => Math.round(10_000 * Math.max(0, Math.min(1, value / length)));
  return { x: unit(event.clientX - bounds.left, bounds.width), y: unit(event.clientY - bounds.top, bounds.height) };
}

frame.addEventListener("pointerdown", (event) => {
  if (!control.checked || !frame.classList.contains("controllable") || !event.isPrimary || event.button !== 0) return;
  gesture = { id: event.pointerId, sequence, imageWidth: frame.naturalWidth,
    imageHeight: frame.naturalHeight, ...imagePoint(event) };
  frame.setPointerCapture(event.pointerId);
});
frame.addEventListener("lostpointercapture", () => { gesture = null; });
frame.addEventListener("pointerup", (event) => {
  if (!control.checked || gesture?.id !== event.pointerId) return;
  const { x, y, sequence: frameSequence, imageWidth, imageHeight } = gesture;
  gesture = null;
  const end = imagePoint(event);
  const swipe = Math.hypot(end.x - x, end.y - y) > 400;
  sendTask({ kind: swipe ? "swipe" : "tap", sequence: frameSequence, imageWidth, imageHeight,
    x, y, toX: end.x, toY: end.y });
});

get("send-file-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const file = files.files[0];
  if (!file || !capabilities.files) return;
  if (file.size === 0 || file.size > 4 * 1024 * 1024) {
    actionNote.textContent = "เลือกไฟล์ที่มีข้อมูลและขนาดไม่เกิน 4 MB";
    return;
  }
  await submitAction(`/api/file?name=${encodeURIComponent(file.name)}`, file, "application/octet-stream");
  files.value = "";
});
