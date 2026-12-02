import { Hono } from "hono";
import { z } from "zod";
import { zValidator } from "@hono/zod-validator";
import { prisma } from "../lib/prisma.ts";
import { optionalAuthMiddleware } from "../middleware/auth.ts";

export const reportsRouter = new Hono();

const reportSchema = z.object({
  songId: z.string().optional().nullable(),
  songTitle: z.string().min(1, "عنوان آهنگ الزامی است."),
  songUrl: z.string().optional().nullable(),
  category: z.string().optional().nullable(),
  name: z.string().optional().nullable(),
  email: z
    .string()
    .email("فرمت ایمیل نامعتبر است.")
    .optional()
    .nullable()
    .or(z.literal("")),
  phone: z.string().optional().nullable(),
  description: z.string().min(10, "توضیحات باید حداقل ۱۰ کاراکتر باشد."),
});

/**
 * POST /api/v1/reports
 * Submits a song/playback/lyrics issue report and notifies admins & moderators.
 */
reportsRouter.post(
  "/",
  optionalAuthMiddleware,
  zValidator("json", reportSchema),
  async (c) => {
    const user = c.get("user");
    const body = c.req.valid("json");

    const reporterName = user?.name || body.name?.trim() || "کاربر مهمان";
    const reporterEmail = user?.email || body.email?.trim() || "";
    const reporterPhone = body.phone?.trim() || "";
    const categoryLabel = body.category?.trim() || "سایر موارد";

    const contactParts = [
      reporterName,
      reporterEmail ? `ایمیل: ${reporterEmail}` : "",
      reporterPhone ? `تلفن: ${reporterPhone}` : "",
    ]
      .filter(Boolean)
      .join(" | ");

    const link = body.songId
      ? `/song/${body.songId}`
      : body.songUrl || null;

    const admins = await prisma.user.findMany({
      where: {
        role: { in: ["administrator", "moderator"] },
        isBanned: false,
      },
      select: { id: true },
    });

    if (admins.length > 0) {
      await prisma.notification
        .createMany({
          data: admins.map((admin) => ({
            userId: admin.id,
            type: "ISSUE_REPORT",
            title: `گزارش خطا: ${body.songTitle}`,
            message: `دسته: ${categoryLabel}\nگزارش‌دهنده: ${contactParts}\nتوضیحات: ${body.description}`,
            link,
          })),
        })
        .catch(() => null);
    }

    return c.json(
      {
        success: true,
        message: "گزارش شما با موفقیت ثبت شد.",
      },
      201
    );
  }
);
