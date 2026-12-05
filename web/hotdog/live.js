"use strict";

const get = (id) => document.getElementById(id);
const frame = get("frame");
const state = get("stream-state");
const pairButton = get("pair-button");
const stopButton = get("stop-button");
const details = get("pair-details");
const note = get("pair-note");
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

get("server-address").textContent = location.origin;

function request(path, method = "GET") {
  return fetch(path, {
    method, cache: "no-store", headers: { Authorization: `Bearer ${key}` },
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
}

function hideCode() {
  details.hidden = true;
  get("pair-code").textContent = "";
  clearTimeout(codeTimer);
}

function showPhase(phase, deviceName) {
  const label = labels[phase];
  if (state.textContent !== label) state.textContent = label;
  state.classList.toggle("running", phase === "sharing");
  get("device-name").textContent = deviceName || "ยังไม่มีเครื่องที่เชื่อมต่อ";
  pairButton.disabled = phase !== "waiting";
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
      updateImage("");
      if (session) {
        hideCode();
        note.textContent = "จับคู่กับ Android แล้ว";
      }
    }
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
