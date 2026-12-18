import { Hono } from "hono";
import crypto from "crypto";
import { prisma } from "../lib/prisma.ts";
import { env } from "../config/env.ts";
import { authMiddleware } from "../middleware/auth.ts";
import { getAssetUrl } from "../lib/cdn.ts";
import { getOrCreateFavoritesPlaylist } from "./favorites.ts";
import { getOrCreateDownloadPlaylist } from "./songs.ts";

export const authRouter = new Hono();

const TOKEN_REGEX = /^[a-f0-9]{24,128}$/i;
const DEFAULT_PRODUCTION_API_URL = "https://api.deybalal.ir/api/v1";
const LOCAL_TELEGRAM_FALLBACK_SECRET = "deybalal-local-telegram-auth-secret";

function normalizeUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, "");
}

function isValidHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function encodeCompactBackendUrl(rawUrl: string): string {
  const url = normalizeUrl(rawUrl);
  let compact: string;
  if (url.startsWith("http://") && url.endsWith("/api/v1")) {
    compact = `0${url.slice(7, -7)}`;
  } else if (url.startsWith("https://") && url.endsWith("/api/v1")) {
    compact = `1${url.slice(8, -7)}`;
  } else {
    compact = `2${url}`;
  }
  return Buffer.from(compact, "utf8").toString("base64url");
}

function verifyHmacWithSecret(
  payload: string,
  sigHex: string,
  secret: string
): boolean {
  if (!secret || !/^[a-f0-9]{64}$/i.test(sigHex)) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("hex");
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(sigHex, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function verifyTelegramCallbackSignature(
  payload: string,
  sig: string
): boolean {
  const primarySecret = env.LOCAL_BACKEND_LOGIN_HASH;
  if (verifyHmacWithSecret(payload, sig, primarySecret)) {
    return true;
  }
  if (env.NODE_ENV !== "production") {
    return verifyHmacWithSecret(payload, sig, LOCAL_TELEGRAM_FALLBACK_SECRET);
  }
  return false;
}

function generateSlug(length = 10): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let result = "";
  const bytes = crypto.randomBytes(length);
  for (let i = 0; i < length; i++) {
    result += chars.charAt(bytes[i]! % chars.length);
  }
  return result;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderCallbackHtml(
  title: string,
  message: string,
  success: boolean
): string {
  return `<!DOCTYPE html>
<html lang="fa" dir="rtl">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #0f1115; color: #f3f4f6; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 20px; }
    .card { background: #1a1d24; border: 1px solid #2b303b; border-radius: 16px; max-width: 420px; width: 100%; padding: 28px 24px; text-align: center; box-shadow: 0 12px 32px rgba(0,0,0,0.4); }
    .icon { font-size: 44px; margin-bottom: 12px; }
    h1 { font-size: 20px; margin: 0 0 10px; color: ${
      success ? "#34d399" : "#f87171"
    }; }
    p { font-size: 14px; line-height: 1.7; color: #cbd5e1; margin: 0 0 22px; }
    .btn { display: inline-block; background: #2AABEE; color: #fff; text-decoration: none; font-weight: 600; padding: 12px 24px; border-radius: 10px; font-size: 15px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">${success ? "✅" : "❌"}</div>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    ${
      success
        ? '<a class="btn" href="deybalal://">بازگشت به اپلیکیشن دی‌بلال</a>'
        : ""
    }
  </div>
</body>
</html>`;
}

// Helper to safely format User object without BigInt issues
function formatSafeUser(user: any) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    userSlug: user.userSlug,
    userIndex: user.userIndex,
    image: getAssetUrl(user.image),
    bio: user.bio,
    role: user.role,
    isPrivate: user.isPrivate,
    isVerified: user.isVerified,
    isUserAnArtist: user.isUserAnArtist,
    artistId: user.artistId,
    instagramHandle: user.instagramHandle,
    sendDailyFeatured: user.sendDailyFeatured,
    telegramId: user.telegramId ? user.telegramId.toString() : null,
    telegramUsername: user.telegramUsername,
    telegramFirstName: user.telegramFirstName,
    telegramLastName: user.telegramLastName,
    downloadPreference: user.downloadPreference,
    createdAt: user.createdAt ? new Date(user.createdAt).getTime() : 0,
  };
}

/**
 * POST /api/v1/auth/telegram/create
 * Generates a one-time verification token valid for 5 minutes.
 * If `customBackendUrl` is provided (non-default local/custom backend), encodes it
 * into the Telegram `start` parameter (`l_<token>_<encodedUrl>`) so the bot can
 * reply with a callback URL instead of writing to the production DB.
 */
authRouter.post("/telegram/create", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    customBackendUrl?: unknown;
  };
  const rawCustomUrl =
    typeof body?.customBackendUrl === "string"
      ? normalizeUrl(body.customBackendUrl)
      : "";
  const isCustomBackend =
    Boolean(rawCustomUrl) &&
    rawCustomUrl !== DEFAULT_PRODUCTION_API_URL &&
    isValidHttpUrl(rawCustomUrl);

  const token = crypto.randomBytes(isCustomBackend ? 12 : 24).toString("hex");
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes

  await prisma.verification.create({
    data: {
      id: crypto.randomUUID(),
      identifier: `telegram_auth_${token}`,
      value: JSON.stringify({
        status: "PENDING",
        createdAt: Date.now(),
        ...(isCustomBackend ? { customBackendUrl: rawCustomUrl } : {}),
      }),
      expiresAt,
    },
  });

  const botUsername = env.TELEGRAM_BOT_USERNAME;
  let startParam = `login_${token}`;
  if (isCustomBackend) {
    const encodedUrl = encodeCompactBackendUrl(rawCustomUrl);
    const localStartParam = `l_${token}_${encodedUrl}`;
    if (localStartParam.length <= 64) {
      startParam = localStartParam;
    } else {
      return c.json(
        {
          success: false,
          message:
            "آدرس سرور سفارشی برای ورود با تلگرام بیش از حد طولانی است (حداکثر ۶۴ کاراکتر در پارامتر start تلگرام).",
        },
        400
      );
    }
  }

  const botUrl = `https://t.me/${botUsername}?start=${startParam}`;
  const deepLink = `tg://resolve?domain=${botUsername}&start=${startParam}`;

  c.header("Cache-Control", "no-store");
  return c.json({
    success: true,
    token,
    botUsername,
    botUrl,
    deepLink,
    expiresAt: expiresAt.toISOString(),
  });
});

/**
 * GET /api/v1/auth/telegram/status?token=...
 * Polled by the mobile app until the user authorizes via the bot.
 */
authRouter.get("/telegram/status", async (c) => {
  c.header("Cache-Control", "no-store");
  const token = c.req.query("token")?.trim();
  if (!token || !TOKEN_REGEX.test(token)) {
    return c.json(
      { success: false, status: "ERROR", message: "توکن نامعتبر است." },
      400
    );
  }

  const verification = await prisma.verification.findFirst({
    where: {
      identifier: {
        in: [`telegram_auth_${token}`, token],
      },
    },
  });

  if (!verification) {
    return c.json(
      { success: false, status: "NOT_FOUND", message: "توکن یافت نشد." },
      404
    );
  }

  if (new Date() > verification.expiresAt) {
    await prisma.verification
      .delete({ where: { id: verification.id } })
      .catch(() => {});
    return c.json(
      { success: false, status: "EXPIRED", message: "توکن منقضی شده است." },
      410
    );
  }

  try {
    const data = JSON.parse(verification.value);
    if (data.status === "APPROVED" && data.sessionToken) {
      // Verify that the session actually exists in DB, is not expired, and user is not banned
      const session = await prisma.session.findUnique({
        where: { token: data.sessionToken },
        include: { user: true },
      });

      if (!session || new Date() > session.expiresAt || session.user.isBanned) {
        await prisma.verification
          .delete({ where: { id: verification.id } })
          .catch(() => {});
        return c.json(
          {
            success: false,
            status: "ERROR",
            message: "کاربر مسدود است یا نشست نامعتبر است.",
          },
          403
        );
      }

      // Delete verification record so the one-time token & sessionToken cannot be retrieved again
      await prisma.verification
        .delete({ where: { id: verification.id } })
        .catch(() => {});

      // Ensure the user's single Favorites and Download playlists exist on login
      await Promise.all([
        getOrCreateFavoritesPlaylist(session.user.id),
        getOrCreateDownloadPlaylist(session.user.id),
      ]);

      return c.json({
        success: true,
        status: "APPROVED",
        sessionToken: session.token,
        user: formatSafeUser(session.user),
        downloadPreference: session.user.downloadPreference,
      });
    }

    return c.json({
      success: true,
      status: "PENDING",
    });
  } catch {
    return c.json(
      {
        success: false,
        status: "ERROR",
        message: "داده‌های نشست نامعتبر است.",
      },
      500
    );
  }
});

/**
 * GET /api/v1/auth/telegram/callback
 * Approves a local/custom-backend Telegram login request when the user clicks
 * the HMAC-signed callback URL sent by the Telegram bot.
 */
authRouter.get("/telegram/callback", async (c) => {
  c.header("Cache-Control", "no-store");

  const token = c.req.query("token")?.trim() || "";
  const tgId = c.req.query("tgId")?.trim() || "";
  const username = c.req.query("username")?.trim() || "";
  const firstName = c.req.query("firstName")?.trim() || "";
  const lastName = c.req.query("lastName")?.trim() || "";
  const exp = c.req.query("exp")?.trim() || "";
  const sig = c.req.query("sig")?.trim() || "";

  if (!TOKEN_REGEX.test(token) || !/^\d+$/.test(tgId) || !/^\d+$/.test(exp)) {
    return c.html(
      renderCallbackHtml(
        "خطا در تأیید ورود",
        "پارامترهای درخواست نامعتبر هستند.",
        false
      ),
      400
    );
  }

  if (Date.now() > Number(exp)) {
    return c.html(
      renderCallbackHtml(
        "لینک منقضی شده است",
        "مهلت استفاده از این لینک به پایان رسیده است. لطفاً مجدداً از اپلیکیشن تلاش کنید.",
        false
      ),
      410
    );
  }

  const payload = `${token}|${tgId}|${username}|${firstName}|${lastName}|${exp}`;
  if (!verifyTelegramCallbackSignature(payload, sig)) {
    return c.html(
      renderCallbackHtml(
        "امضای نامعتبر",
        "تأیید اعتبار لینک ورود با خطا مواجه شد.",
        false
      ),
      403
    );
  }

  const verification = await prisma.verification.findFirst({
    where: {
      identifier: {
        in: [`telegram_auth_${token}`, token],
      },
    },
  });

  if (!verification) {
    return c.html(
      renderCallbackHtml(
        "درخواست یافت نشد",
        "درخواست ورود یافت نشد یا قبلاً استفاده شده است.",
        false
      ),
      404
    );
  }

  if (new Date() > verification.expiresAt) {
    await prisma.verification
      .delete({ where: { id: verification.id } })
      .catch(() => {});
    return c.html(
      renderCallbackHtml(
        "مهلت ورود تمام شد",
        "مهلت زمان ورود به پایان رسیده است. لطفاً مجدداً از اپلیکیشن تلاش کنید.",
        false
      ),
      410
    );
  }

  let parsedValue: { status?: string } = {};
  try {
    parsedValue = JSON.parse(verification.value);
  } catch {
    return c.html(
      renderCallbackHtml("خطا", "اطلاعات درخواست ورود نامعتبر است.", false),
      500
    );
  }

  if (parsedValue.status !== "PENDING") {
    return c.html(
      renderCallbackHtml(
        "قبلاً تأیید شده",
        "این درخواست ورود قبلاً تأیید یا منقضی شده است.",
        false
      ),
      409
    );
  }

  const telegramIdBigInt = BigInt(tgId);
  const telegramEmail = `tg_${tgId}@telegram.deybalal.ir`;

  const existingAccount = await prisma.account.findFirst({
    where: {
      providerId: "telegram",
      accountId: tgId,
    },
    include: { user: true },
  });

  let user = existingAccount?.user;

  if (!user) {
    user =
      (await prisma.user.findUnique({
        where: { telegramId: telegramIdBigInt },
      })) ?? undefined;
  }

  if (!user) {
    user =
      (await prisma.user.findUnique({
        where: { email: telegramEmail },
      })) ?? undefined;
  }

  const fullName =
    [firstName, lastName].filter(Boolean).join(" ").trim() ||
    username ||
    `کاربر تلگرام (${tgId})`;

  if (!user) {
    let userSlug = generateSlug(10);
    let slugExists = await prisma.user.findUnique({ where: { userSlug } });
    while (slugExists) {
      userSlug = generateSlug(10);
      slugExists = await prisma.user.findUnique({ where: { userSlug } });
    }

    user = await prisma.user.create({
      data: {
        id: crypto.randomUUID(),
        name: fullName,
        email: telegramEmail,
        emailVerified: true,
        telegramId: telegramIdBigInt,
        telegramUsername: username || null,
        telegramFirstName: firstName || null,
        telegramLastName: lastName || null,
        userSlug,
        role: "user",
        isPrivate: false,
        isBanned: false,
        downloadPreference: 128,
        sendDailyFeatured: true,
        accounts: {
          create: {
            id: crypto.randomUUID(),
            providerId: "telegram",
            accountId: tgId,
          },
        },
      },
    });
  } else {
    if (user.isBanned) {
      return c.html(
        renderCallbackHtml(
          "حساب مسدود",
          "حساب کاربری شما مسدود شده است.",
          false
        ),
        403
      );
    }

    if (!user.telegramId) {
      await prisma.user.update({
        where: { id: user.id },
        data: {
          telegramId: telegramIdBigInt,
          telegramUsername: username || user.telegramUsername,
          telegramFirstName: firstName || user.telegramFirstName,
          telegramLastName: lastName || user.telegramLastName,
        },
      });
    }

    if (!existingAccount) {
      await prisma.account
        .create({
          data: {
            id: crypto.randomUUID(),
            providerId: "telegram",
            accountId: tgId,
            userId: user.id,
          },
        })
        .catch(() => {});
    }
  }

  await Promise.all([
    getOrCreateFavoritesPlaylist(user.id),
    getOrCreateDownloadPlaylist(user.id),
  ]);

  const approved = await prisma.$transaction(async (tx) => {
    const latest = await tx.verification.findUnique({
      where: { id: verification.id },
    });
    if (!latest || new Date() > latest.expiresAt) return false;

    let latestValue: { status?: string } = {};
    try {
      latestValue = JSON.parse(latest.value);
    } catch {
      return false;
    }
    if (latestValue.status !== "PENDING") return false;

    const sessionToken = crypto.randomBytes(32).toString("hex");
    const sessionExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    await tx.session.create({
      data: {
        id: crypto.randomUUID(),
        token: sessionToken,
        userId: user.id,
        expiresAt: sessionExpiresAt,
      },
    });

    await tx.verification.update({
      where: { id: verification.id },
      data: {
        value: JSON.stringify({
          status: "APPROVED",
          sessionToken,
          userId: user.id,
          name: user.name,
          userSlug: user.userSlug,
          downloadPreference: user.downloadPreference,
        }),
      },
    });

    return true;
  });

  if (!approved) {
    return c.html(
      renderCallbackHtml(
        "درخواست نامعتبر",
        "درخواست ورود قبلاً استفاده شده یا منقضی شده است.",
        false
      ),
      409
    );
  }

  return c.html(
    renderCallbackHtml(
      "ورود با موفقیت تأیید شد!",
      `همتبار گرامی ${fullName}، ورود شما روی سرور لوکال انجام شد. اکنون می‌توانید به اپلیکیشن دی‌بلال بازگردید.`,
      true
    )
  );
});

/**
 * POST /api/v1/auth/telegram/verify
 * Deprecated: verification is handled directly by the Telegram bot against the shared DB.
 */
authRouter.post("/telegram/verify", async (c) => {
  return c.json(
    {
      success: false,
      message:
        "این مسیر غیرفعال شده است. تأیید ورود مستقیماً توسط ربات تلگرام انجام می‌شود.",
    },
    410
  );
});

/**
 * GET /api/v1/auth/me
 * Returns authenticated user profile.
 */
authRouter.get("/me", authMiddleware, async (c) => {
  const user = c.get("user")!;
  return c.json({
    success: true,
    user: formatSafeUser(user),
    downloadPreference: user.downloadPreference,
  });
});

/**
 * POST /api/v1/auth/logout
 * Deletes current user session.
 */
authRouter.post("/logout", authMiddleware, async (c) => {
  const session = c.get("session");
  if (session) {
    await prisma.session
      .delete({
        where: { id: session.id },
      })
      .catch(() => null);
  }

  return c.json({
    success: true,
    message: "با موفقیت از حساب کاربری خارج شدید.",
  });
});
