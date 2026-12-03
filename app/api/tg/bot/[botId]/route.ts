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
  if (!SECRET || !MONGODB_URI) return new Response("server misconfigured", { status: 500 });
  if (!safeEqual(req.headers.get("x-telegram-bot-api-secret-token") ?? "", SECRET)) return new Response("forbidden", { status: 403 });

  const { botId } = await params;
  if (!ObjectId.isValid(botId)) return new Response("not found", { status: 404 });
  let update: any;
  try { update = await req.json(); }
  catch { return new Response("bad request", { status: 400 }); }

  const message = update?.message;
  const fromId = String(message?.from?.id ?? "");
  const chatId = String(message?.chat?.id ?? "");
  if (!message || !fromId || !chatId) return new Response("ok");

  const database = await db();
  const bots = database.collection("bots");
  const record = await bots.findOne({ _id: new ObjectId(botId), telegramOwnerId: fromId });
  if (!record?.encryptedToken) return new Response("forbidden", { status: 403 });

  const token = decryptChildToken(record.encryptedToken);
  if (typeof message.text === "string" && message.text.startsWith("/start")) {
    const activation = await bots.updateOne({ _id: record._id, telegramOwnerId: fromId }, {
      $set: { chatId, status: "active", lastError: null },
    });
    if (activation.matchedCount !== 1) {
      console.error("Child bot activation update matched no record", {
        recordId: record._id.toString(),
        telegramBotId: record.telegramBotId ?? null,
        username: record.username ?? null,
      });
      return new Response("not found", { status: 404 });
    }
    console.info("Child bot activated", {
      recordId: record._id.toString(),
      telegramBotId: record.telegramBotId ?? null,
      username: record.username ?? null,
    });
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: "Your StoreIt storage bot is ready. You can return to StoreIt and upload files." }),
    });
    if (!response.ok) console.warn("Could not send child bot welcome message", botId);
  }
  return new Response("ok");
}
