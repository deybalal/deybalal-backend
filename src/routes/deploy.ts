import { Hono } from "hono";
import type { Context } from "hono";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { env } from "../config/env.ts";

const execFileAsync = promisify(execFile);

export const deployRouter = new Hono();

let isDeploying = false;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Verifies the GitHub webhook HMAC-SHA256 signature from X-Hub-Signature-256.
 */
export async function verifyGithubSignature(c: Context): Promise<boolean> {
  const signature = c.req.header("X-Hub-Signature-256");
  const secret = env.GITHUB_WEBHOOK_SECRET;

  if (!signature || !secret) {
    return false;
  }

  const body = await c.req.text();

  const expected =
    "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");

  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expected);

  if (sigBuf.length !== expBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(sigBuf, expBuf);
}

async function runDeploy(): Promise<void> {
  isDeploying = true;
  const cwd = process.cwd();

  const run = async (command: string, args: string[]) => {
    return execFileAsync(command, args, {
      cwd,
      maxBuffer: 20 * 1024 * 1024,
      timeout: 120_000,
    });
  };

  console.log("[Deploy] Starting backend deployment...");

  try {
    // Update source code
    await run("git", ["fetch", "origin"]);
    await run("git", ["reset", "--hard", "origin/main"]);

    // Install production dependencies
    await run("npm", ["install", "--omit=dev"]);

    // Generate Prisma Client
    await run("npx", ["prisma", "generate"]);

    // Apply database schema changes
    await run("npx", ["prisma", "db", "push"]);

    console.log("[Deploy] Backend updated successfully. Restarting PM2...");

    await sleep(500);

    // Restart the backend process
    await run("pm2", ["restart", env.PM2_APP_NAME]);
  } catch (err: unknown) {
    console.error("[Deploy] Deployment failed:", err);

    const execErr = err as {
      stderr?: Buffer | string;
      stdout?: Buffer | string;
      message?: string;
    };

    const errorOutput =
      execErr.stderr?.toString() ||
      execErr.stdout?.toString() ||
      execErr.message ||
      "Unknown error";

    console.log("errorOutput ", errorOutput);
  } finally {
    isDeploying = false;
  }
}

deployRouter.post("/", async (c) => {
  if (!(await verifyGithubSignature(c))) {
    return c.text("Unauthorized", 401);
  }

  const event = c.req.header("X-GitHub-Event");
  if (event !== "push") {
    return c.text("Ignored", 200);
  }

  if (isDeploying) {
    return c.text("Deployment already in progress", 409);
  }

  // Run asynchronously so GitHub webhook doesn't time out and pm2 restart doesn't drop the response
  void runDeploy();

  return c.text("OK", 202);
});
