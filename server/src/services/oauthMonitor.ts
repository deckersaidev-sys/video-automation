import crypto from "node:crypto";
import { AppDb } from "../db/database.js";

function deriveKey(secret: string): Buffer {
  return crypto.createHash("sha256").update(secret).digest();
}

export function encryptToken(plaintext: string, secret: string): string {
  if (!secret || !plaintext) return plaintext;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", deriveKey(secret), iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
}

export function decryptToken(stored: string, secret: string): string {
  if (!stored || !stored.startsWith("enc:v1:")) return stored;
  if (!secret) throw new Error("TOKEN_ENCRYPTION_KEY required to decrypt token");
  const [, , ivHex, tagHex, dataHex] = stored.split(":");
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    deriveKey(secret),
    Buffer.from(ivHex, "hex")
  );
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const dec = Buffer.concat([decipher.update(Buffer.from(dataHex, "hex")), decipher.final()]);
  return dec.toString("utf8");
}

export async function sendAlert(webhookUrl: string, title: string, message: string): Promise<void> {
  if (!webhookUrl) return;
  try {
    await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: `[CurioNila Studio] ${title}\n${message}`,
        content: `**${title}**\n${message}`,
      }),
    });
  } catch {
    // Never crash core worker on alert delivery failure
  }
}

export async function checkAndRefreshTokens(
  db: AppDb,
  opts: { encryptionKey?: string; webhookUrl?: string; dryRun?: boolean } = {}
): Promise<{ checked: number; expiringSoon: string[]; refreshed: string[] }> {
  const rows = db
    .prepare(`SELECT * FROM oauth_tokens WHERE status IN ('connected', 'expiring_soon')`)
    .all() as Array<any>;

  const nowMs = Date.now();
  const expiringSoon: string[] = [];
  const refreshed: string[] = [];

  for (const row of rows) {
    if (!row.expires_at) continue;
    const expMs = new Date(row.expires_at).getTime();
    const remaining = expMs - nowMs;
    const soonThresholdMs =
      row.provider === "youtube" && row.refresh_token_enc
        ? 15 * 60 * 1000
        : row.provider === "threads"
          ? 7 * 24 * 3600 * 1000
          : 24 * 3600 * 1000;

    if (remaining > soonThresholdMs) continue;

    // Attempt Google OAuth refresh if configured (auth refresh only, never publishes content)
    if (row.provider === "youtube" && row.refresh_token_enc && process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
      try {
        const refreshTok = decryptToken(row.refresh_token_enc, opts.encryptionKey || "");
        const body = new URLSearchParams({
          client_id: process.env.GOOGLE_CLIENT_ID,
          client_secret: process.env.GOOGLE_CLIENT_SECRET,
          refresh_token: refreshTok,
          grant_type: "refresh_token",
        });
        const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", body });
        if (r.ok) {
          const data = (await r.json()) as any;
          const newExp = new Date(Date.now() + Number(data.expires_in || 3600) * 1000).toISOString();
          const encAccess = encryptToken(data.access_token, opts.encryptionKey || "");
          db.prepare(
            `UPDATE oauth_tokens SET access_token_enc = ?, expires_at = ?, status = 'connected', last_error = NULL, updated_at = ? WHERE id = ?`
          ).run(encAccess, newExp, new Date().toISOString(), row.id);
          refreshed.push(row.account_key);
          continue;
        }
      } catch (err: any) {
        db.prepare(`UPDATE oauth_tokens SET last_error = ?, updated_at = ? WHERE id = ?`).run(
          err.message,
          new Date().toISOString(),
          row.id
        );
      }
    }

    // Attempt Threads 60-day long-lived token refresh if expiring within 7d
    if (row.provider === "threads" && row.access_token_enc && remaining > 0) {
      try {
        const currentTok = decryptToken(row.access_token_enc, opts.encryptionKey || "");
        const url = `https://graph.threads.net/refresh_access_token?grant_type=th_refresh_token&access_token=${encodeURIComponent(currentTok)}`;
        const r = await fetch(url);
        if (r.ok) {
          const data = (await r.json()) as any;
          const newExp = new Date(Date.now() + Number(data.expires_in || 5184000) * 1000).toISOString();
          const encAccess = encryptToken(data.access_token || currentTok, opts.encryptionKey || "");
          db.prepare(
            `UPDATE oauth_tokens SET access_token_enc = ?, expires_at = ?, status = 'connected', last_error = NULL, updated_at = ? WHERE id = ?`
          ).run(encAccess, newExp, new Date().toISOString(), row.id);
          refreshed.push(row.account_key);
          continue;
        }
      } catch (err: any) {
        db.prepare(`UPDATE oauth_tokens SET last_error = ?, updated_at = ? WHERE id = ?`).run(
          err.message,
          new Date().toISOString(),
          row.id
        );
      }
    }

    const nextStatus = remaining <= 0 ? "expired" : "expiring_soon";
    db.prepare(`UPDATE oauth_tokens SET status = ?, updated_at = ? WHERE id = ?`).run(
      nextStatus,
      new Date().toISOString(),
      row.id
    );
    expiringSoon.push(row.account_key);
    if (opts.webhookUrl) {
      await sendAlert(
        opts.webhookUrl,
        `OAuth Token ${nextStatus}: ${row.account_key}`,
        `Provider ${row.provider} expires at ${row.expires_at}. Reconnect in Channels & OAuth tab.`
      );
    }
  }

  return { checked: rows.length, expiringSoon, refreshed };
}
