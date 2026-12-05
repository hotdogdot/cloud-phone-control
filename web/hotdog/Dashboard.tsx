import { useRef, useState } from "react";
import type { FormEvent, PointerEvent } from "react";
import { useRelay } from "./relay";
import { FILE_CHUNK_SIZE } from "./upload";

const symbols = {
  terminal: "M4 5h16v14H4z M8 9l3 3-3 3 M13 15h3",
  screen: "M3 5h18v12H3z M12 17v4 M8 21h8",
  phone: "M9 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M11 18h2",
  download: "M12 3v12m-4-4 4 4 4-4 M4 16v4h16v-4",
  upload: "M12 16V4m-4 4 4-4 4 4 M4 16v4h16v-4",
  expand: "M9 4H4v5m11-5h5v5m0 6v5h-5m-6 0H4v-5",
  link: "M10 13a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-2 2 M14 11a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l2-2",
  copy: "M8 8h12v12H8z M16 4H4v12",
  check: "m5 12 4 4L19 6",
  play: "m8 5 11 7-11 7z",
  stop: "M6 6h12v12H6z",
  refresh: "M20 6v5h-5 M19.4 11A8 8 0 1 0 20 15",
  result: "M5 6h14 M5 12h9 M5 18h5 M15 17l2 2 3-4",
};

function Icon({ name }: { name: keyof typeof symbols }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d={symbols[name]} />
    </svg>
  );
}

type Relay = ReturnType<typeof useRelay>;
const phaseLabels = {
  sharing: "กำลังแชร์จอ", connected: "รอภาพจาก Android", stale: "ไม่ได้รับภาพ",
};

function Pairing({ relay }: { relay: Relay }) {
  const [key, setKey] = useState("");
  const [copiedCode, setCopiedCode] = useState("");
  const [copyFailed, setCopyFailed] = useState(false);
  const code = relay.pairing?.code;

  async function pair(event: FormEvent) {
    event.preventDefault();
    await relay.connect(key.trim());
    setKey("");
  }

  async function copyCode(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedCode(value);
      setCopyFailed(false);
    } catch {
      setCopyFailed(true);
    }
  }

  return (
    <section className="panel pairing" aria-labelledby="pair-title">
      <div className="panel-heading">
        <Icon name="link" />
        <h2 id="pair-title">จับคู่ Cloud Phone</h2>
      </div>
      <div className="panel-body">
        {!relay.signedIn ? (
          <form className="pair-form" autoComplete="off" onSubmit={pair}>
            <label htmlFor="viewer-key">Viewer key</label>
            <input id="viewer-key" className="key-input" type="password" required value={key}
              placeholder="คีย์จากเซิร์ฟเวอร์" onChange={(event) => setKey(event.currentTarget.value)} />
            <button type="submit" className="button primary" disabled={Boolean(relay.operation) || !key.trim()}>
              <Icon name="link" /> {relay.operation === "connect" ? "กำลังเชื่อมต่อ" : "เชื่อมต่อ"}
            </button>
          </form>
        ) : !code && (
          <button type="button" className="button primary pair-device" disabled={Boolean(relay.operation)}
            onClick={() => { setCopyFailed(false); void relay.createPairing(); }}>
            <Icon name="link" /> {relay.operation === "pair" ? "กำลังสร้างรหัส" : "สร้างรหัสจับคู่"}
          </button>
        )}
        {code && (
          <div className="pair-code">
            <span>รหัสใช้ครั้งเดียว · 2 นาที</span>
            <div>
              <output id="pair-code">{code}</output>
              <button type="button" className="button icon-button" aria-label={copiedCode === code ? "คัดลอกแล้ว" : "คัดลอกรหัส"}
                title={copiedCode === code ? "คัดลอกแล้ว" : "คัดลอกรหัส"} onClick={() => void copyCode(code)}>
                <Icon name={copiedCode === code ? "check" : "copy"} />
              </button>
            </div>
            <p className="note">เปิดแอป Android ที่ <code>{location.origin}</code> แล้วกรอกรหัสด้านบน</p>
            {copyFailed && <p className="note" role="status">คัดลอกอัตโนมัติไม่ได้ ให้เลือกรหัสเพื่อคัดลอก</p>}
            <button type="button" className="button" disabled={Boolean(relay.operation)}
              onClick={() => void relay.cancelPairing()}>ยกเลิกรหัส</button>
          </div>
        )}
        <p className="note" role="status">{relay.pairNotice}</p>
      </div>
    </section>
  );
}

function screenPoint(event: PointerEvent<HTMLImageElement>) {
  const bounds = event.currentTarget.getBoundingClientRect();
  const scale = (value: number, length: number) => Math.round(10_000 * Math.max(0, Math.min(1, value / length)));
  return { x: scale(event.clientX - bounds.left, bounds.width), y: scale(event.clientY - bounds.top, bounds.height) };
}

type ScreenDrag = ReturnType<typeof screenPoint> & {
  pointerId: number;
  sequence: number;
  width: number;
  height: number;
};

function Screen({ relay }: { relay: Relay }) {
  const [mode, setMode] = useState<"view" | "control">("view");
  const [fullscreenError, setFullscreenError] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<ScreenDrag | null>(null);
  const frame = relay.frame;
  const allowed = relay.canUse("control");
  const controlling = mode === "control" && allowed;
  const phase = relay.session?.status;
  const status = relay.unreachable ? "เซิร์ฟเวอร์ขาดการเชื่อมต่อ"
    : phase ? phaseLabels[phase] : "ยังไม่เชื่อมต่อ";

  function pointerDown(event: PointerEvent<HTMLImageElement>) {
    const image = event.currentTarget;
    if (!controlling || relay.busy || !frame || !event.isPrimary || event.button !== 0
      || !image.complete || !image.naturalWidth) return;
    drag.current = {
      ...screenPoint(event), pointerId: event.pointerId, sequence: frame.sequence,
      width: image.naturalWidth, height: image.naturalHeight,
    };
    image.setPointerCapture(event.pointerId);
  }

  function pointerUp(event: PointerEvent<HTMLImageElement>) {
    const from = drag.current;
    drag.current = null;
    if (!controlling || !from || from.pointerId !== event.pointerId
      || from.width !== event.currentTarget.naturalWidth || from.height !== event.currentTarget.naturalHeight) return;
    const to = screenPoint(event);
    const kind = Math.hypot(to.x - from.x, to.y - from.y) > 400 ? "swipe" : "tap";
    void relay.sendCommand({
      kind, sequence: from.sequence, imageWidth: from.width, imageHeight: from.height,
      x: from.x, y: from.y, toX: to.x, toY: to.y,
    });
  }

  async function expand() {
    try {
      await viewport.current?.requestFullscreen();
      setFullscreenError(false);
    } catch {
      setFullscreenError(true);
    }
  }

  return (
    <section className="panel screen" aria-labelledby="screen-title">
      <div className="panel-heading screen-heading">
        <Icon name="screen" />
        <h2 id="screen-title">จอ Android</h2>
        <span className="screen-status" role="status"><span className={`signal ${frame ? "online" : ""}`} />{status}</span>
        <button type="button" className="button icon-button" aria-label="เต็มจอ" title="เต็มจอ"
          disabled={!frame} onClick={() => void expand()}><Icon name="expand" /></button>
      </div>
      <div ref={viewport} className={`viewport${frame ? " has-frame" : ""}`}>
        {frame ? (
          <img id="frame" key={frame.session} src={frame.url} draggable={false} alt="ภาพจอสดจาก Cloud Phone"
            className={controlling ? "controllable" : undefined} aria-busy={relay.busy}
            onPointerDown={pointerDown} onPointerUp={pointerUp}
            onLostPointerCapture={() => { drag.current = null; }} />
        ) : (
          <div className="screen-empty">
            <div className="screen-mark" aria-hidden="true"><Icon name="phone" /></div>
            <strong>{relay.session ? "กำลังรอภาพจากเครื่อง" : "จอ Cloud Phone จะปรากฏที่นี่"}</strong>
            <p>{relay.session ? status : "สร้างรหัสจับคู่แล้วกดอนุญาตแชร์จอในแอป hotdog."}</p>
          </div>
        )}
      </div>
      <div className="screen-toolbar">
        <div className="mode-toggle" role="group" aria-label="โหมดจอ">
          <button type="button" aria-pressed={!controlling} onClick={() => setMode("view")}>ดูอย่างเดียว</button>
          <button type="button" aria-pressed={controlling} disabled={!allowed} onClick={() => setMode("control")}>แตะ / ปัด</button>
        </div>
        <p className="note">{fullscreenError ? "เบราว์เซอร์เปิดเต็มจอไม่ได้"
          : controlling ? "แตะหรือปัดบนภาพโดยตรง" : "เปิดสิทธิ์ควบคุมในแอปเพื่อแตะหรือปัด"}</p>
        {relay.session && (
          <button type="button" className="button danger" disabled={relay.stopping || relay.submitting}
            onClick={() => void relay.stopSharing()}><Icon name="stop" />
            {relay.stopping ? "กำลังยุติการแชร์" : "ยุติการแชร์เครื่องนี้"}
          </button>
        )}
      </div>
    </section>
  );
}

function Termux({ relay }: { relay: Relay }) {
  const disabled = relay.busy || !relay.canUse("termux");
  return (
    <section className="panel" aria-labelledby="program-title">
      <div className="panel-heading"><Icon name="terminal" /><h2 id="program-title">โปรแกรมใน Termux</h2></div>
      <div className="panel-body">
        <div className="program-status">
          <code>hotdog.</code>
          <span role="status"><span className={`signal ${relay.program === "running" ? "online" : ""}`} />
            {relay.programLabels[relay.program] ?? relay.programLabels.unknown}
          </span>
        </div>
        <div className="actions">
          <button type="button" className="button" disabled={disabled}
            onClick={() => void relay.sendCommand({ kind: "program-status" })}><Icon name="refresh" /> เช็กสถานะ</button>
          <button type="button" className="button" disabled={disabled || relay.program === "running"}
            onClick={() => void relay.sendCommand({ kind: "program-start" })}><Icon name="play" /> Start</button>
          <button type="button" className="button danger" disabled={disabled || relay.program === "stopped"}
            onClick={() => void relay.sendCommand({ kind: "program-stop" })}><Icon name="stop" /> Stop</button>
        </div>
        {relay.session && !relay.session.capabilities.termux && <p className="note">เปิดสิทธิ์จัดการ Termux ในแอปก่อนจับคู่</p>}
      </div>
    </section>
  );
}

function Upload({ relay }: { relay: Relay }) {
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const disabled = relay.busy || !relay.canUse("files");
  const limitMB = relay.fileLimit / (1024 * 1024);
  const transfer = relay.transfer;
  const uploading = transfer && transfer.received < transfer.size;
  const transferred = transfer && (uploading ? transfer.received : transfer.delivered);
  const phase = uploading ? "อัปโหลดไปยังเซิร์ฟเวอร์" : "ส่งเข้า Android";

  function choose(files: FileList | null) {
    if (!files?.length) return;
    const selected = files[0];
    if (files.length !== 1 || selected.size < 1 || selected.size > relay.fileLimit) {
      setFile(null);
      setError(`เลือกไฟล์ทีละหนึ่งไฟล์ ขนาดมากกว่า 0 และไม่เกิน ${limitMB} MB`);
      return;
    }
    setError("");
    setFile(selected);
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    if (file && !disabled && await relay.sendFile(file)) {
      setFile(null);
      if (input.current) input.current.value = "";
    }
  }

  return (
    <section className="panel" aria-labelledby="files-title">
      <div className="panel-heading"><Icon name="upload" /><h2 id="files-title">ส่งไฟล์เข้าเครื่อง</h2></div>
      <form className="panel-body" onSubmit={send}>
        <p className="destination"><code>Download/hotdog/</code><span>สูงสุด {limitMB} MB</span></p>
        {relay.canUse("files") && relay.fileLimit === FILE_CHUNK_SIZE && (
          <p className="note">อัปเดต APK เป็น 0.3 เพื่อส่งไฟล์ได้ถึง 500 MB</p>
        )}
        <div className={`drop-zone${dragOver && !disabled ? " drag-over" : ""}`}
          onDragOver={(event) => { event.preventDefault(); if (!disabled) setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(event) => { event.preventDefault(); setDragOver(false); if (!disabled) choose(event.dataTransfer.files); }}>
          <span>{file ? file.name : "ลากไฟล์มาวาง หรือเลือกไฟล์"}</span>
          <button type="button" className="button" disabled={disabled}
            onClick={() => input.current?.click()}>เลือกไฟล์</button>
          <input ref={input} type="file" aria-label="เลือกไฟล์" hidden disabled={disabled}
            onChange={(event) => { choose(event.currentTarget.files); event.currentTarget.value = ""; }} />
        </div>
        {error && <p className="note error" role="alert">{error}</p>}
        {relay.session && !relay.session.capabilities.files && <p className="note">เปิดสิทธิ์รับไฟล์ในแอปก่อนจับคู่</p>}
        <button type="submit" className="button send-file" disabled={!file || disabled}>
          <Icon name="upload" /> ส่งไฟล์
        </button>
        {transfer && transferred !== undefined && (
          <div className="file-progress">
            <div className="destination">
              <label htmlFor="transfer-progress">{phase}</label>
              <span>{Math.floor(transferred / transfer.size * 100)}%</span>
            </div>
            <progress id="transfer-progress" max={transfer.size} value={transferred} />
            {relay.canCancelUpload && (
              <button type="button" className="button" onClick={relay.cancelUpload}>ยกเลิกอัปโหลด</button>
            )}
          </div>
        )}
      </form>
    </section>
  );
}

function DeviceList({ relay }: { relay: Relay }) {
  if (!relay.sessions.length) return null;
  return (
    <section className="devices" aria-labelledby="devices-title">
      <h2 id="devices-title">เครื่องที่จับคู่ <span>{relay.sessions.length}</span></h2>
      <ul className="device-list">
        {relay.sessions.map((device) => {
          const sharing = !relay.unreachable && device.status === "sharing";
          return (
            <li key={device.session}>
              <button type="button" className="device" aria-pressed={device.session === relay.session?.session}
                onClick={() => relay.selectSession(device.session)}>
                <Icon name="phone" />
                <span><strong>{device.name}</strong>
                  <small>{relay.unreachable ? "ขาดการเชื่อมต่อ" : phaseLabels[device.status]}</small>
                </span>
                <span className={`signal${sharing ? " online" : ""}`} />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function Dashboard() {
  const relay = useRelay();
  const device = relay.session?.session ?? "unpaired";

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <a className="wordmark" href="#workspace" aria-label="hotdog. พื้นที่ทำงาน">
            hotdog<span>.</span>
          </a>
          <span className="workspace-label">Cloud workspace</span>
          <a className="button apk" href="/downloads/hotdog.apk" download><Icon name="download" /> ดาวน์โหลด APK</a>
        </div>
      </header>
      <main id="workspace" className="workspace">
        <div className="workspace-heading">
          <div>
            <h1>ควบคุม Cloud Phone</h1>
            <p>ดูจอ Android จัดการ Termux และส่งไฟล์จากคอม</p>
          </div>
          <div className="active-device"><Icon name="phone" /><span>{relay.session?.name ?? "ยังไม่ได้จับคู่เครื่อง"}</span></div>
        </div>
        <DeviceList relay={relay} />
        <div className="dashboard">
          <Screen key={device} relay={relay} />
          <aside className="side-panels" aria-label="การเชื่อมต่อและคำสั่ง">
            <Pairing relay={relay} />
            <Termux relay={relay} />
            <Upload key={device} relay={relay} />
            <section className="panel feedback" aria-labelledby="result-title">
              <Icon name="result" />
              <div>
                <h2 id="result-title">ผลคำสั่งล่าสุด</h2>
                <p role="status" aria-atomic="true">
                  <span className="outcome" key={relay.actionNotice}>{relay.actionNotice}</span>
                </p>
              </div>
            </section>
          </aside>
        </div>
      </main>
    </>
  );
}
