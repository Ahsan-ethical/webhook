import crypto from "node:crypto";
import { MongoClient, ObjectId } from "mongodb";

const SECRET = process.env.TELEGRAM_WEBHOOK_SECRET ?? "";
const MONGODB_URI = process.env.MONGODB_URI ?? "";
let mongoPromise: Promise<MongoClient> | undefined;

async function db() {
  if (!MONGODB_URI) throw new Error("MONGODB_URI is not configured");
  mongoPromise ??= new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 10_000 }).connect();
  return (await mongoPromise).db();
}

function safeEqual(a: string, b: string): boolean {
  const A = Buffer.from(a);
  const B = Buffer.from(b);
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

function decryptChildToken(payload: string): string {
  const keyHex = process.env.TOKEN_ENCRYPTION_KEY ?? "";
  if (!/^[a-fA-F0-9]{64}$/.test(keyHex)) throw new Error("TOKEN_ENCRYPTION_KEY must be 64 hex characters");
  const packed = Buffer.from(payload, "base64");
  if (packed.length < 29) throw new Error("Stored token is invalid");
  const decipher = crypto.createDecipheriv("aes-256-gcm", Buffer.from(keyHex, "hex"), packed.subarray(0, 12));
  decipher.setAuthTag(packed.subarray(12, 28));
  return Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString("utf8");
}

export async function POST(req: Request, { params }: { params: Promise<{ botId: string }> }) {
  const { botId } = await params;
  if (!SECRET || !MONGODB_URI) {
    console.error("[tg/child] request rejected: server misconfigured", { recordId: botId, secretConfigured: Boolean(SECRET), mongoConfigured: Boolean(MONGODB_URI) });
    return new Response("server misconfigured", { status: 500 });
  }
  if (!safeEqual(req.headers.get("x-telegram-bot-api-secret-token") ?? "", SECRET)) {
    console.warn("[tg/child] request rejected: invalid webhook secret", { recordId: botId });
    return new Response("forbidden", { status: 403 });
  }

  if (!ObjectId.isValid(botId)) {
    console.warn("[tg/child] request rejected: invalid record id", { recordId: botId });
    return new Response("not found", { status: 404 });
  }
  let update: any;
  try { update = await req.json(); }
  catch {
    console.warn("[tg/child] request rejected: invalid JSON", { recordId: botId });
    return new Response("bad request", { status: 400 });
  }
  const updateId = update?.update_id ?? null;

  const message = update?.message;
  const fromId = String(message?.from?.id ?? "");
  const chatId = String(message?.chat?.id ?? "");
  const isStartCommand = typeof message?.text === "string" && message.text.startsWith("/start");
  if (!message || !fromId || !chatId) {
    console.info("[tg/child] update ignored: no usable message", { updateId, recordId: botId, updateType: message ? "message_without_sender_or_chat" : "other" });
    return new Response("ok");
  }

  const database = await db();
  const bots = database.collection("bots");
  const record = await bots.findOne({ _id: new ObjectId(botId) });
  const ownerMatches = Boolean(record && String(record.telegramOwnerId) === fromId);
  if (!record || !ownerMatches || !record.encryptedToken) {
    console.warn("[tg/child] update rejected: bot record or owner check failed", {
      updateId,
      recordId: botId,
      recordFound: Boolean(record),
      ownerMatches,
      tokenPresent: Boolean(record?.encryptedToken),
    });
    return new Response("forbidden", { status: 403 });
  }

  const token = decryptChildToken(record.encryptedToken);
  if (isStartCommand) {
    console.info("[tg/child] /start accepted", { updateId, recordId: botId, telegramBotId: record.telegramBotId ?? null, username: record.username ?? null, ownerMatches });
    const activation = await bots.updateOne({ _id: record._id, telegramOwnerId: fromId }, {
      $set: { chatId, status: "active", lastError: null },
    });
    if (activation.matchedCount !== 1) {
      console.error("Child bot activation update matched no record", {
        recordId: record._id.toString(),
        telegramBotId: record.telegramBotId ?? null,
        username: record.username ?? null,
        updateId,
      });
      return new Response("not found", { status: 404 });
    }
    console.info("[tg/child] Child bot activated", {
      updateId,
      recordId: record._id.toString(),
      telegramBotId: record.telegramBotId ?? null,
      username: record.username ?? null,
    });
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: "Your StoreIt storage bot is ready. You can return to StoreIt and upload files." }),
    });
    if (!response.ok) console.warn("[tg/child] could not send welcome message", { recordId: botId, httpStatus: response.status });
  } else {
    console.info("[tg/child] message ignored: not a /start command", {
      updateId,
      recordId: botId,
      telegramBotId: record.telegramBotId ?? null,
      username: record.username ?? null,
    });
  }
  return new Response("ok");
}
