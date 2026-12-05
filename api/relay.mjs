const routes = new Map([
  ["pairing", { path: "/api/pairing", methods: ["POST", "DELETE"], limit: 2048 }],
  ["sessions", { path: "/api/sessions", methods: ["GET"] }],
  ["session", { path: "/api/session", methods: ["GET", "DELETE"], query: ["session"] }],
  ["frame", { path: "/api/frame", methods: ["GET"], query: ["session"] }],
  ["task", { path: "/api/task", methods: ["POST"], limit: 2048, query: ["session"] }],
  ["file", { path: "/api/file", methods: ["POST"], limit: 4 * 1024 * 1024, query: ["session", "name"] }],
  ["upload", { path: "/api/upload", methods: ["POST", "PUT", "DELETE"], limit: 2048,
    putLimit: 4 * 1024 * 1024, timeout: 25_000, query: ["session", "id", "offset"] }],
  ["device-pair", { path: "/api/device/pair", methods: ["POST"], limit: 2048 }],
  ["device-frame", { path: "/api/device/frame", methods: ["POST"], limit: 384 * 1024 }],
  ["device-task", { path: "/api/device/task", methods: ["GET"] }],
  ["device-file", { path: "/api/device/file", methods: ["GET"], timeout: 25_000, query: ["id", "offset"] }],
  ["device-result", { path: "/api/device/result", methods: ["POST"], limit: 2048 }],
  ["device-session", { path: "/api/device/session", methods: ["DELETE"] }],
]);

const responseHeaders = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

function failure(code, status) {
  return Response.json({ error: code }, { status, headers: responseHeaders });
}

function relayOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Error("An HTTPS origin is required");
  }
  return url.origin;
}

export default {
  async fetch(request) {
    const incoming = new URL(request.url);
    const route = routes.get(incoming.searchParams.get("route"));
    if (!route) return failure("not_found", 404);
    if (!route.methods.includes(request.method)) return failure("method_not_allowed", 405);

    let upstream;
    try {
      upstream = new URL(route.path, relayOrigin(process.env.HOTDOG_RELAY_ORIGIN));
    } catch {
      return failure("relay_not_configured", 503);
    }
    for (const name of route.query || []) {
      const value = incoming.searchParams.get(name);
      if (value !== null) upstream.searchParams.set(name, value);
    }

    let body;
    try {
      const limit = request.method === "PUT" ? route.putLimit : route.limit;
      if (limit) {
        if (Number(request.headers.get("content-length")) > limit) {
          return failure("body_too_large", 413);
        }
        body = await request.arrayBuffer();
        if (body.byteLength > limit) return failure("body_too_large", 413);
      }
      const headers = new Headers();
      for (const name of ["authorization", "content-type"]) {
        const value = request.headers.get(name);
        if (value) headers.set(name, value);
      }
      const result = await fetch(upstream, {
        method: request.method, headers, body, redirect: "error",
        signal: AbortSignal.timeout(route.timeout ?? 6500),
      });
      const outgoing = new Headers(responseHeaders);
      for (const name of ["content-type", "x-frame-sequence", "x-chunk-sha256"]) {
        const value = result.headers.get(name);
        if (value) outgoing.set(name, value);
      }
      return new Response(result.body, { status: result.status, headers: outgoing });
    } catch {
      return failure("relay_unreachable", 502);
    }
  },
};
