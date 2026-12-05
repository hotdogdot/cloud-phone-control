export const FILE_CHUNK_SIZE = 4 * 1024 * 1024;
export const MAX_LARGE_FILE_SIZE = 500 * 1024 * 1024;

export type FileTransfer = { size: number; received: number; delivered: number };
type UploadTask = { status: string; transfer?: FileTransfer };
type Send = (path: string, options: RequestInit) => Promise<Response>;

export class RelayError extends Error {
  constructor(readonly status: number) {
    super(`Relay returned ${status}`);
  }
}

export async function readReply<T>(response: Response): Promise<T> {
  if (!response.ok) throw new RelayError(response.status);
  return response.json();
}

async function retry<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      if (attempt === 2 || (error instanceof RelayError
        && error.status !== 408 && error.status !== 429 && (error.status < 500 || error.status === 507))) throw error;
      signal.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
    }
  }
}

export async function uploadInChunks<T extends UploadTask>(
  file: File, session: string, send: Send, onProgress: (progress: FileTransfer) => void, signal: AbortSignal,
): Promise<T> {
  const id = crypto.randomUUID().replaceAll("-", "");
  const params = new URLSearchParams({ session, id });
  const path = `/api/upload?${params}`;

  async function step(pathname: string, method: "POST" | "PUT", body: string | Blob, type: string) {
    const status = await retry(async () => readReply<T>(await send(pathname, {
      method, body, signal, headers: { "Content-Type": type },
    })), signal);
    if (status.status === "failed" || !status.transfer || status.transfer.size !== file.size) {
      throw new Error("Invalid transfer state");
    }
    onProgress(status.transfer);
    return { task: status, transfer: status.transfer };
  }

  try {
    let progress = await step(path, "POST", JSON.stringify({ id, name: file.name, size: file.size }), "application/json");
    while (progress.task.status === "uploading") {
      const offset = progress.transfer.received;
      if (offset < 0 || offset >= file.size || offset % FILE_CHUNK_SIZE) throw new Error("Invalid upload offset");
      const end = Math.min(offset + FILE_CHUNK_SIZE, file.size);
      progress = await step(`${path}&offset=${offset}`, "PUT", file.slice(offset, end), "application/octet-stream");
      if (progress.transfer.received !== end) throw new Error("Incomplete upload");
    }
    if (progress.transfer.received !== file.size) throw new Error("Incomplete upload");
    return progress.task;
  } catch (error) {
    // If the last response was lost, the device may already be receiving the file.
    const cancel = await send(path, { method: "DELETE" }).catch(() => null);
    if (cancel?.status === 409) {
      const current = await send(`/api/session?${new URLSearchParams({ session })}`, { method: "GET" })
        .then((response) => readReply<{ task?: T & { id: string } }>(response)).catch(() => null);
      if (current?.task?.id === id) return current.task;
    }
    throw error;
  }
}
