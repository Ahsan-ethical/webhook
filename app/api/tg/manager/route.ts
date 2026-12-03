import crypto from "node:crypto";
import { MongoClient } from "mongodb";
import { waitUntil } from "@vercel/functions";

export const maxDuration = 30;

const SECRET = process.env.TELEGRAM_WEBHOOK_SECRET ?? "";
const TOKEN = process.env.MANAGER_BOT_TOKEN ?? "";
const MONGODB_URI = process.env.MONGODB_URI ?? "";
const WEBHOOK_BASE_URL = (process.env.WEBHOOK_BASE_URL || "https://webhook-chi-navy.vercel.app").replace(/\/+$/, "");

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

function encryptChildToken(token: string): string {
  const keyHex = process.env.TOKEN_ENCRYPTION_KEY ?? "";
  if (!/^[a-fA-F0-9]{64}$/.test(keyHex)) throw new Error("TOKEN_ENCRYPTION_KEY must be 64 hex characters");
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(keyHex, "hex"), iv);
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
}

async function telegram(method: string, token: string, body: unknown) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const result = await res.json();
  if (!res.ok || !result.ok) throw new Error(result.description || `${method} failed`);
  return result.result;
}

async function handleManagedBot(update: any) {
  const event = update.managed_bot;
  const creatorId = String(event?.user?.id ?? "");
  const botId = String(event?.bot?.id ?? "");
  const username = String(event?.bot?.username ?? "").replace(/^@/, "").toLowerCase();
  if (!creatorId || !botId || !username) return;

  const bots = (await db()).collection("bots");
  let record = await bots.findOne({
    suggestedUsername: username,
    telegramOwnerId: creatorId,
    status: { $in: ["pending_creation", "awaiting_start"] },
    expiresAt: { $gt: new Date() },
  });
  // Telegram may let the creator change the suggested username while
  // confirming. In that case use their verified Telegram ID; StoreIt allows
  // only one unexpired pending bot request per linked Telegram account.
  if (!record) {
    record = await bots.findOne(
      { telegramOwnerId: creatorId, status: "pending_creation", expiresAt: { $gt: new Date() } },
      { sort: { createdAt: -1 } },
    );
  }
  if (!record) {
    console.warn("Unmatched managed bot update", { botId, username, creatorId });
    return;
  }

  const tokenResult = await telegram("getManagedBotToken", TOKEN, { user_id: event.bot.id });
  const encryptedToken = encryptChildToken(tokenResult);
  await bots.updateOne({ _id: record._id }, {
    $set: {
      telegramBotId: botId,
      username,
      encryptedToken,
      status: "awaiting_start",
      lastError: null,
    },
  });

  try {
    await telegram("setWebhook", tokenResult, {
      url: `${WEBHOOK_BASE_URL}/api/tg/bot/${record._id.toString()}`,
      allowed_updates: ["message"],
      secret_token: SECRET,
    });
  } catch (error) {
    await bots.updateOne({ _id: record._id }, {
      $set: { status: "error", lastError: error instanceof Error ? error.message : "Could not register child bot webhook" },
    });
    throw error;
  }
  console.info("Child bot provisioned", { botId, username, recordId: record._id.toString() });
}

async function handleUpdate(update: any) {
  if (update?.managed_bot) {
    await handleManagedBot(update);
    return;
  }
  const text: string | undefined = update?.message?.text;
  if (text?.startsWith("/start")) {
    await telegram("sendMessage", TOKEN, {
      chat_id: update.message.chat.id,
      text: "Manager bot is connected and receiving updates.",
    });
  }
}

export async function POST(req: Request) {
  if (!SECRET || !TOKEN || !MONGODB_URI) return new Response("server misconfigured", { status: 500 });
  if (!safeEqual(req.headers.get("x-telegram-bot-api-secret-token") ?? "", SECRET)) {
    return new Response("forbidden", { status: 403 });
  }
  let update: any;
  try { update = await req.json(); }
  catch { return new Response("bad request", { status: 400 }); }
  waitUntil(handleUpdate(update).catch((error) => {
    console.error("Telegram update failed", update?.update_id, error instanceof Error ? error.message : "unknown error");
  }));
  return new Response("ok");
}
