import { useEffect, useRef, useState } from "react";
import { FILE_CHUNK_SIZE, MAX_LARGE_FILE_SIZE, readReply, RelayError, uploadInChunks } from "./upload";
import type { FileTransfer } from "./upload";

type Phase = "connected" | "sharing" | "stale";
type Capability = "control" | "termux" | "files" | "largeFiles";
export type ProgramCommand = "program-status" | "program-start" | "program-stop";
export type Gesture = {
  kind: "tap" | "swipe";
  sequence: number;
  imageWidth: number;
  imageHeight: number;
  x: number;
  y: number;
  toX: number;
  toY: number;
};
type Task = {
  id: string;
  kind: ProgramCommand | Gesture["kind"] | "save-file";
  status: "uploading" | "queued" | "working" | "done" | "failed";
  result: string;
  transfer?: FileTransfer;
};
type Session = {
  status: Phase;
  session: string;
  pairing: string;
  name: string;
  sequence: number;
  capabilities: Partial<Record<Capability, boolean>>;
  program: string;
  task: Task | null;
};
type Frame = { url: string; session: string; sequence: number };
type Pairing = { id: string; code: string; expires_in: number };
type DeviceRequest = "command" | "stop";

const initialNotice = "แอปต้องได้รับอนุญาตให้แชร์จาก Android ก่อนส่งภาพ";
const noAction = "จับคู่และให้สิทธิ์จากแอป Android ก่อนสั่งงาน";
const programLabels: Readonly<Record<string, string>> = {
  running: "กำลังทำงาน", stopped: "หยุดอยู่", starting: "กำลังเปิด",
  stopping: "กำลังหยุด", unavailable: "Termux ไม่พร้อม", unknown: "ไม่ทราบสถานะ",
};
const failures: Readonly<Record<string, string>> = {
  timeout: "ไม่ได้รับผลจาก Android ภายในเวลาที่กำหนด",
  termux_unavailable: "Termux ไม่พร้อม ตรวจสิทธิ์ Run commands in Termux และการติดตั้ง hotdog",
  storage_failed: "Android บันทึกไฟล์ไม่สำเร็จ",
  root_unavailable: "Android แตะหรือปัดไม่ได้ ตรวจสิทธิ์ root",
  screen_changed: "ขนาดจอเปลี่ยน ให้รอภาพใหม่แล้วลองอีกครั้ง",
  not_approved: "คำสั่งนี้ไม่ได้รับอนุญาตบน Android",
  cancelled: "ยกเลิกการอัปโหลดแล้ว",
  relay_storage_failed: "เซิร์ฟเวอร์บันทึกไฟล์ไม่ได้",
};

function request(key: string, path: string, { headers, signal, ...options }: RequestInit = {}, timeoutMs = 12_000) {
  const outgoing = new Headers(headers);
  outgoing.set("Authorization", `Bearer ${key}`);
  const timeout = AbortSignal.timeout(timeoutMs);
  return fetch(path, {
    ...options, headers: outgoing, cache: "no-store",
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
}

function taskIsPending(task: Task | null) {
  return task?.status === "uploading" || task?.status === "queued" || task?.status === "working";
}

function describeTask(task: Task | null) {
  if (!task) return noAction;
  if (taskIsPending(task)) {
    if (task.status === "uploading") return "กำลังอัปโหลดไฟล์";
    return task.kind === "save-file" ? "ส่งขึ้นเซิร์ฟเวอร์แล้ว รอ Android บันทึก" : "รอผลจาก Android";
  }
  if (task.status === "failed") return failures[task.result] ?? "Android ดำเนินการไม่สำเร็จ";
  if (task.kind === "save-file") return `บันทึกแล้ว: Download/hotdog/${task.result}`;
  return programLabels[task.result] ?? "Android รับคำสั่งแล้ว";
}

export function useRelay() {
  // Keep the viewer credential in memory; reopening a tab requires login again.
  const [viewerKey, setViewerKey] = useState("");
  const [sessions, setSessions] = useState<Session[]>([]);
  const [selectedId, selectSession] = useState("");
  const [frame, setFrame] = useState<Frame | null>(null);
  const [pairing, setPairing] = useState<Pairing | null>(null);
  const [pairNotice, setPairNotice] = useState(initialNotice);
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});
  const [operation, setOperation] = useState<"connect" | "pair" | "cancel" | null>(null);
  const [deviceRequests, setDeviceRequests] = useState(new Map<string, DeviceRequest>());
  const inFlight = useRef(new Map<string, DeviceRequest>());
  const uploads = useRef(new Map<string, AbortController>());
  const [uploadProgress, setUploadProgress] = useState<Record<string, FileTransfer>>({});
  const sessionRevision = useRef(0);
  const taskRevision = useRef(0);
  const [unreachable, setUnreachable] = useState(false);

  useEffect(() => {
    if (!viewerKey) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    let displayed: Pick<Frame, "sequence" | "session"> | null = null;

    async function refresh() {
      const sessionVersion = sessionRevision.current;
      const taskVersion = taskRevision.current;
      try {
        const response = await request(viewerKey, "/api/sessions", { signal });
        if (signal.aborted) return;
        if (response.status === 401) {
          setSessions([]);
          selectSession("");
          setFrame(null);
          setActionErrors({});
          setPairing(null);
          setViewerKey("");
          setUnreachable(false);
          setPairNotice("Viewer key ไม่ถูกต้องหรือเซิร์ฟเวอร์เริ่มใหม่");
          return;
        }
        if (!response.ok) throw new Error("Unable to read sessions");
        const data: { sessions: Session[] } = await response.json();
        if (signal.aborted || sessionRevision.current !== sessionVersion) return;
        const pending = new Set(inFlight.current.keys());
        const tasksChanged = taskRevision.current !== taskVersion;
        setSessions((previous) => data.sessions.map((item) => {
          if (!tasksChanged && !pending.has(item.session)) return item;
          const local = previous.find((session) => session.session === item.session);
          return local ? { ...item, task: local.task } : item;
        }));
        setUnreachable(false);
        const next = data.sessions.find((item) => item.session === selectedId) ?? data.sessions[0];
        if (next?.status !== "sharing") {
          setFrame(null);
          displayed = null;
        } else if (next.session !== displayed?.session || next.sequence !== displayed.sequence) {
          const image = await request(viewerKey, `/api/frame?session=${encodeURIComponent(next.session)}`, { signal });
          if (signal.aborted || sessionRevision.current !== sessionVersion) return;
          if (image.status === 204) {
            setFrame(null);
            displayed = null;
          } else {
            if (!image.ok) throw new Error("Unable to read frame");
            const blob = await image.blob();
            if (signal.aborted || sessionRevision.current !== sessionVersion) return;
            displayed = { session: next.session, sequence: Number(image.headers.get("X-Frame-Sequence")) };
            setFrame({ ...displayed, url: URL.createObjectURL(blob) });
          }
        }
      } catch {
        if (signal.aborted) return;
        displayed = null;
        setFrame(null);
        setUnreachable(true);
      } finally {
        if (!signal.aborted) timer = setTimeout(refresh, 500);
      }
    }

    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [viewerKey, selectedId]);

  useEffect(() => () => {
    if (frame) URL.revokeObjectURL(frame.url);
  }, [frame]);

  useEffect(() => {
    if (!pairing) return;
    const timer = setTimeout(() => {
      setPairing(null);
      setPairNotice("รหัสหมดอายุ สร้างรหัสใหม่เพื่อจับคู่");
    }, pairing.expires_in * 1000);
    return () => clearTimeout(timer);
  }, [pairing]);

  useEffect(() => {
    if (!pairing) return;
    const added = sessions.find((item) => item.pairing === pairing.id);
    if (added) {
      setPairing(null);
      setPairNotice(`จับคู่ ${added.name} แล้ว`);
    }
  }, [sessions, pairing]);

  async function connect(key: string) {
    if (operation || !key) return;
    setOperation("connect");
    try {
      const response = await request(key, "/api/sessions");
      if (response.status === 401) {
        setPairNotice("Viewer key ไม่ถูกต้องหรือเซิร์ฟเวอร์เริ่มใหม่");
      } else if (response.ok) {
        const data: { sessions: Session[] } = await response.json();
        setSessions(data.sessions);
        setViewerKey(key);
        setPairNotice("สร้างรหัสเพื่อเพิ่ม Cloud Phone ได้อีก");
      } else {
        throw new Error("Session unavailable");
      }
    } catch {
      setPairNotice("ติดต่อเซิร์ฟเวอร์ไม่ได้ ลองเชื่อมต่ออีกครั้ง");
    } finally {
      setOperation(null);
    }
  }

  async function createPairing() {
    if (!viewerKey || operation || pairing) return;
    setOperation("pair");
    try {
      const response = await request(viewerKey, "/api/pairing", { method: "POST" });
      if (response.status === 409) {
        setPairNotice("ช่องเชื่อมต่อเต็ม ให้ยุติการแชร์สักเครื่องหรือรอรหัสที่ยังไม่ใช้หมดอายุ");
      } else if (response.ok) {
        setPairing(await response.json() as Pairing);
        setPairNotice("กรอกรหัสในแอป แล้วกดอนุญาตแชร์จอ");
      } else {
        throw new Error("Pairing unavailable");
      }
    } catch {
      setPairNotice("ติดต่อเซิร์ฟเวอร์ไม่ได้ ลองสร้างรหัสอีกครั้ง");
    } finally {
      setOperation(null);
    }
  }

  async function cancelPairing() {
    if (!viewerKey || operation || !pairing) return;
    setOperation("cancel");
    try {
      const response = await request(viewerKey, "/api/pairing", {
        method: "DELETE", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: pairing.code }),
      });
      if (!response.ok) throw new Error("Unable to cancel code");
      setPairing(null);
      setPairNotice("ยกเลิกรหัสแล้ว");
    } catch {
      setPairNotice("ยกเลิกรหัสไม่ได้ รหัสจะหมดอายุเอง");
    } finally {
      setOperation(null);
    }
  }

  const session = sessions.find((item) => item.session === selectedId) ?? sessions[0] ?? null;
  const deviceRequest = session && deviceRequests.get(session.session);

  function beginDeviceRequest(id: string, kind: DeviceRequest) {
    if (inFlight.current.has(id)) return false;
    inFlight.current.set(id, kind);
    setDeviceRequests(new Map(inFlight.current));
    setActionErrors((previous) => {
      const next = { ...previous };
      delete next[id];
      return next;
    });
    return true;
  }

  function finishDeviceRequest(id: string) {
    inFlight.current.delete(id);
    setDeviceRequests(new Map(inFlight.current));
  }

  function reportError(id: string, message: string) {
    setActionErrors((previous) => ({ ...previous, [id]: message }));
  }

  async function stopSharing() {
    if (!session || !beginDeviceRequest(session.session, "stop")) return;
    const id = session.session;
    try {
      const response = await request(viewerKey, `/api/session?${new URLSearchParams({ session: id })}`, { method: "DELETE" });
      if (!response.ok) throw new Error("Unable to end session");
      sessionRevision.current++;
      setSessions((current) => current.filter((item) => item.session !== id));
      setFrame((current) => current?.session === id ? null : current);
      setPairNotice(`ยุติการแชร์ ${session.name} แล้ว`);
    } catch {
      reportError(id, "ยุติจากเว็บไม่สำเร็จ ให้กดหยุดจากแอป Android");
    } finally {
      finishDeviceRequest(id);
    }
  }

  const visibleFrame = !unreachable && session?.status === "sharing" && frame?.session === session.session ? frame : null;
  const canUse = (capability: Capability) =>
    Boolean(visibleFrame && deviceRequest !== "stop" && session?.capabilities[capability]);
  const task = session?.task ?? null;
  const busy = Boolean(deviceRequest) || taskIsPending(task);
  const localTransfer = session && uploadProgress[session.session];
  const fileLimit = session && !session.capabilities.largeFiles ? FILE_CHUNK_SIZE : MAX_LARGE_FILE_SIZE;

  async function submit(post: (session: string) => Promise<Task>) {
    if (!session || !visibleFrame || busy || !beginDeviceRequest(session.session, "command")) return false;
    const id = session.session;
    try {
      const accepted = await post(id);
      taskRevision.current++;
      setSessions((current) => current.map((item) => item.session === id ? { ...item, task: accepted } : item));
      return true;
    } catch (error) {
      const status = error instanceof RelayError ? error.status : null;
      reportError(id, status === 409 ? "สถานะเปลี่ยนหรือเครื่องกำลังรับคำสั่ง ลองอีกครั้ง"
        : status === 403 ? "Android ยังไม่อนุญาต หรือแอปต้องอัปเดต"
        : status === 413 ? `ไฟล์ใหญ่เกิน ${fileLimit / (1024 * 1024)} MB`
        : status === 507 ? "พื้นที่เก็บไฟล์ชั่วคราวบนเซิร์ฟเวอร์ไม่พอ"
        : status === 400 ? "ชื่อไฟล์หรือข้อมูลคำสั่งไม่ถูกต้อง"
        : error instanceof DOMException && error.name === "AbortError" ? "ยกเลิกการอัปโหลดแล้ว"
        : "ส่งไม่สำเร็จ ตรวจการเชื่อมต่อแล้วลองอีกครั้ง");
      return false;
    } finally {
      finishDeviceRequest(id);
    }
  }

  function sendFile(file: File) {
    return submit(async (id) => {
      if (!session?.capabilities.largeFiles) {
        const params = new URLSearchParams({ session: id, name: file.name });
        return readReply<Task>(await request(viewerKey, `/api/file?${params}`, {
          method: "POST", body: file, headers: { "Content-Type": "application/octet-stream" },
        }));
      }
      const controller = new AbortController();
      uploads.current.set(id, controller);
      setUploadProgress((current) => ({ ...current, [id]: { size: file.size, received: 0, delivered: 0 } }));
      try {
        return await uploadInChunks<Task>(file, id,
          (path, options) => request(viewerKey, path, options, options.method === "PUT" ? 35_000 : 12_000),
          (progress) => setUploadProgress((current) => ({ ...current, [id]: progress })),
          controller.signal);
      } finally {
        uploads.current.delete(id);
        setUploadProgress((current) => {
          const next = { ...current };
          delete next[id];
          return next;
        });
      }
    });
  }

  return {
    signedIn: Boolean(viewerKey), sessions, session, selectSession,
    frame: visibleFrame, unreachable, pairing, operation, busy, canUse,
    stopping: deviceRequest === "stop", submitting: deviceRequest === "command",
    pairNotice: unreachable ? "ติดต่อเซิร์ฟเวอร์ไม่ได้ กำลังลองใหม่" : pairNotice,
    program: !unreachable && session?.status === "sharing" ? session.program : "unknown",
    programLabels,
    fileLimit,
    transfer: localTransfer || (taskIsPending(task) ? task?.transfer : undefined),
    canCancelUpload: Boolean(session && uploads.current.has(session.session)),
    actionNotice: (session && actionErrors[session.session])
      || (deviceRequest === "command" ? "กำลังส่งไปยังเซิร์ฟเวอร์" : describeTask(task)),
    connect, createPairing, cancelPairing, stopSharing,
    sendCommand: (command: { kind: ProgramCommand } | Gesture) =>
      submit(async (id) => readReply<Task>(await request(viewerKey, `/api/task?${new URLSearchParams({ session: id })}`, {
        method: "POST", body: JSON.stringify(command), headers: { "Content-Type": "application/json" },
      }))),
    sendFile,
    cancelUpload: () => { if (session) uploads.current.get(session.session)?.abort(); },
  };
}
