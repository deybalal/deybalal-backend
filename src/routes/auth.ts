import { Hono } from "hono";
import crypto from "crypto";
import { prisma } from "../lib/prisma.ts";
import { env } from "../config/env.ts";
import { authMiddleware } from "../middleware/auth.ts";
import { getAssetUrl } from "../lib/cdn.ts";
import { getOrCreateFavoritesPlaylist } from "./favorites.ts";
import { getOrCreateDownloadPlaylist } from "./songs.ts";

export const authRouter = new Hono();

const TOKEN_REGEX = /^[a-f0-9]{32,128}$/i;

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
 */
authRouter.post("/telegram/create", async (c) => {
  const token = crypto.randomBytes(24).toString("hex"); // 48-character hex
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 minutes

  await prisma.verification.create({
    data: {
      id: crypto.randomUUID(),
      identifier: `telegram_auth_${token}`,
      value: JSON.stringify({ status: "PENDING", createdAt: Date.now() }),
      expiresAt,
    },
  });

  const botUsername = env.TELEGRAM_BOT_USERNAME;
  const startParam = `login_${token}`;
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
          { success: false, status: "ERROR", message: "کاربر مسدود است یا نشست نامعتبر است." },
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
 * POST /api/v1/auth/telegram/verify
 * Deprecated: verification is handled directly by the Telegram bot against the shared DB.
 */
authRouter.post("/telegram/verify", async (c) => {
  return c.json(
    {
      success: false,
      message: "این مسیر غیرفعال شده است. تأیید ورود مستقیماً توسط ربات تلگرام انجام می‌شود.",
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
