// SPDX-License-Identifier: MPL-2.0
/** Shared offline fixtures for @roost/qq-media tests. */

export function makePng(width = 128, height = 128, padding = 0) {
  const base = [
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52,
    (width >>> 24) & 0xff, (width >>> 16) & 0xff, (width >>> 8) & 0xff, width & 0xff,
    (height >>> 24) & 0xff, (height >>> 16) & 0xff, (height >>> 8) & 0xff, height & 0xff,
    0x08, 0x06, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00,
  ];
  const bytes = new Uint8Array(base.length + padding + 12);
  bytes.set(base, 0);
  let offset = base.length + padding;
  // IEND chunk
  bytes.set([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82], offset);
  return bytes;
}

export function makeJpeg(width = 64, height = 64, padding = 0) {
  const sof = [
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >>> 8) & 0xff, height & 0xff,
    (width >>> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ];
  const bytes = new Uint8Array(2 + padding + sof.length + 2);
  bytes.set([0xff, 0xd8], 0);
  bytes.set(sof, 2 + padding);
  bytes.set([0xff, 0xd9], bytes.length - 2);
  return bytes;
}

export function bytesResponse(bytes, { status = 200, contentType = "image/png", headers = {} } = {}) {
  const responseHeaders = new Headers({ "content-type": contentType, ...headers });
  return new Response(bytes, { status, headers: responseHeaders });
}

export function redirectResponse(location, status = 302) {
  return new Response(null, { status, headers: { location } });
}

export function createMemoryFs(now = () => Date.now()) {
  const files = new Map();
  const calls = { writes: 0, reads: 0, removes: 0, lists: 0 };
  const fs = {
    files,
    calls,
    async readFile(path) {
      calls.reads += 1;
      const entry = files.get(path);
      return entry ? new Uint8Array(entry.bytes) : undefined;
    },
    async writeFileAtomic(path, data) {
      calls.writes += 1;
      files.set(path, { bytes: new Uint8Array(data), mtimeMs: now() });
    },
    async mkdirp() {},
    async remove(path) {
      calls.removes += 1;
      files.delete(path);
    },
    async list(dir) {
      calls.lists += 1;
      const prefix = `${dir}/`;
      const out = [];
      for (const [path, entry] of files) {
        if (!path.startsWith(prefix)) continue;
        out.push({ name: path.slice(prefix.length), size: entry.bytes.length, mtimeMs: entry.mtimeMs });
      }
      return out;
    },
    seed(path, bytes, mtimeMs = now()) {
      files.set(path, { bytes: new Uint8Array(bytes), mtimeMs });
    },
  };
  return fs;
}

export function createFakeTimers() {
  let nextId = 1;
  const tasks = new Map();
  return {
    setTimeout(fn, ms) {
      const id = nextId++;
      tasks.set(id, { fn, ms });
      return id;
    },
    clearTimeout(handle) {
      tasks.delete(handle);
    },
    get pending() {
      return tasks.size;
    },
    fireAll() {
      for (const [id, task] of [...tasks]) {
        tasks.delete(id);
        task.fn();
      }
    },
  };
}

export function chatMessage({ segments, channelType = "group", channelId }) {
  const id = channelId ?? (channelType === "group" ? "group-a" : "user-1");
  return {
    id: "out-1",
    platform: "qq-official",
    botId: "app-1",
    channel: { id, type: channelType },
    sender: { id: "app-1" },
    segments,
    timestamp: 1,
  };
}
