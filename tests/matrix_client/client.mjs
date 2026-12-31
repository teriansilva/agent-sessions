/** Somebody's Element, driven by `tests/test_matrix_real_server.py`: one JSON object per line in,
 *  one answer per line out. It uses Element's own library and cryptography, so HQ is not only
 *  checked against the library HQ uses itself. */
import { createInterface } from "node:readline";

import * as sdk from "matrix-js-sdk";
import { encryptAttachment } from "matrix-encrypt-attachment";
import { OnlySignedDevicesIsolationMode } from "matrix-js-sdk/lib/crypto-api/index.js";
import { logger } from "matrix-js-sdk/lib/logger.js";

logger.setLevel("silent");
for (const k of ["log", "info", "warn", "debug", "trace"]) console[k] = () => {};

let client;
const [origin, user, password] = JSON.parse(process.env.MATRIX_CLIENT);

async function until(what, fn, ms = 60000) {
  const end = Date.now() + ms;
  for (;;) {
    const got = await fn();
    if (got) return got;
    if (Date.now() > end) throw new Error(`waited too long for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const events = (room) =>
  client.getRoom(room)?.getLiveTimeline().getEvents().filter((e) => e.getWireType() !== "m.room.member") ?? [];

const does = {
  async start({ signedOnly }) {
    const bare = sdk.createClient({ baseUrl: origin });
    const me = await bare.login("m.login.password", {
      identifier: { type: "m.id.user", user },
      password,
    });
    client = sdk.createClient({
      baseUrl: origin,
      userId: me.user_id,
      deviceId: me.device_id,
      accessToken: me.access_token,
    });
    await client.initRustCrypto({ useIndexedDB: false });
    const crypto = client.getCrypto();
    // Element's "exclude insecure devices": sends to, and reads from, confirmed sessions only.
    if (signedOnly) crypto.setDeviceIsolationMode(new OnlySignedDevicesIsolationMode());
    await client.startClient({ initialSyncLimit: 30 });
    await until("the first sync", () => client.isInitialSyncComplete());
    await crypto.bootstrapCrossSigning({
      authUploadDeviceSigningKeys: (make) =>
        make({ type: "m.login.password", identifier: { type: "m.id.user", user: me.user_id }, password }),
    });
    return { user: me.user_id };
  },
  async room({ invite, encrypted }) {
    const state = encrypted
      ? [{ type: "m.room.encryption", state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } }]
      : [];
    const got = await client.createRoom({ name: "Ops", invite, preset: "private_chat", initial_state: state });
    await until("the room", () => client.getRoom(got.room_id));
    return { room: got.room_id };
  },
  async invite({ room, user: who }) {
    await client.invite(room, who);
    return {};
  },
  async join({ room }) {
    await client.joinRoom(room);
    await until("the room", () => client.getRoom(room)?.getMyMembership() === "join");
    return {};
  },
  async members({ room, count }) {
    await until("the members", () => client.getRoom(room)?.getJoinedMemberCount() === count);
    return {};
  },
  async say({ room, text }) {
    const got = await client.sendMessage(room, { msgtype: "m.text", body: text });
    return { event: got.event_id, at: Date.now() };
  },
  async file({ room, name, base64 }) {
    const data = Buffer.from(base64, "base64");
    const plain = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    const { data: sealed, info } = await encryptAttachment(plain);
    const up = await client.uploadContent(new Blob([sealed]), { type: "application/octet-stream" });
    const got = await client.sendMessage(room, {
      msgtype: "m.file",
      body: name,
      info: { mimetype: "text/plain", size: data.length },
      file: { ...info, url: up.content_uri },
    });
    return { event: got.event_id };
  },
  /** The first message holding `text`, as it was sent and as this client reads it. */
  async read({ room, text }) {
    const ev = await until(`"${text}"`, () =>
      events(room).find((e) => (e.getContent().body ?? "").includes(text)),
    );
    const info = await client.getCrypto().getEncryptionInfoForEvent(ev);
    return {
      body: ev.getContent().body,
      sender: ev.getSender(),
      wire: ev.getWireType(),
      wireContent: JSON.stringify(ev.getWireContent()),
      shield: info?.shieldColour ?? null,
    };
  },
  async unreadable({ room }) {
    return { count: events(room).filter((e) => e.isDecryptionFailure()).length };
  },
  async stop() {
    client?.stopClient();
    setTimeout(() => process.exit(0), 50);
    return {};
  },
};

const answer = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
for await (const line of createInterface({ input: process.stdin })) {
  const { do: what, ...args } = JSON.parse(line);
  try {
    answer({ ok: await does[what](args) });
  } catch (e) {
    answer({ error: String(e?.message ?? e) });
  }
}
