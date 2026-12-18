import dotenv from "dotenv";

dotenv.config();

export const env = {
  PORT: parseInt(process.env.PORT || "4000", 10),
  NODE_ENV: process.env.NODE_ENV || "development",
  DATABASE_URL: process.env.DATABASE_URL || "",
  DOWNLOAD_HOST: process.env.DOWNLOAD_HOST || "https://dl.deybalal.ir",
  TELEGRAM_BOT_USERNAME: process.env.TELEGRAM_BOT_USERNAME || "deybalalirbot",
  TELEGRAM_BOT_SECRET: process.env.TELEGRAM_BOT_SECRET || "",
  LOCAL_BACKEND_LOGIN_HASH: process.env.LOCAL_BACKEND_LOGIN_HASH || "",
  RADIO_PASSWORD: process.env.RADIO_PASSWORD || "$%#Radio$@#DeyBal@l",
  GITHUB_WEBHOOK_SECRET: process.env.GITHUB_WEBHOOK_SECRET || "",
  PM2_APP_NAME: process.env.PM2_APP_NAME || "deyback",
  PUBLIC_DIR: process.env.PUBLIC_DIR || "./public",
  HASH_SECRET:
    process.env.HASH_SECRET || "deybalal-dummy-hash-secret-change-me",
  DB_PATH:
    process.env.DB_PATH ??
    (process.platform === "win32"
      ? "G:/Projects/deybalal-server-prisma/data/fingerprints.db"
      : "/home/fakeuser/dey/data/fingerprints.db"),
};
