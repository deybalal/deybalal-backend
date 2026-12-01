import { AsyncLocalStorage } from "node:async_hooks";
import { env } from "../config/env.ts";

export const DEFAULT_DOWNLOAD_HOST = (
  env.DOWNLOAD_HOST || "https://dl.deybalal.ir"
).replace(/\/+$/, "");

const downloadHostStorage = new AsyncLocalStorage<string>();

export function sanitizeDownloadHost(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

export function runWithDownloadHost<T>(
  host: string | null | undefined,
  fn: () => T
): T {
  const sanitized = sanitizeDownloadHost(host);
  if (sanitized) {
    return downloadHostStorage.run(sanitized, fn);
  }
  return fn();
}

export function getActiveDownloadHost(): string {
  return downloadHostStorage.getStore() || DEFAULT_DOWNLOAD_HOST;
}

export function getAssetUrl(
  path: string | null | undefined,
  fallback: string = ""
): string {
  if (!path) return fallback;
  const host = getActiveDownloadHost();
  if (path.startsWith("http://") || path.startsWith("https://")) {
    if (path.includes("/assets/")) {
      const assetsIndex = path.indexOf("/assets/");
      return `${host}${path.substring(assetsIndex)}`;
    }
    return path;
  }
  if (path.startsWith("/assets/") || path.startsWith("assets/")) {
    const cleanPath = path.startsWith("/") ? path : `/${path}`;
    return `${host}${cleanPath}`;
  }
  return path;
}

export function resolveSongLinks(
  links:
    | Record<string | number, { url: string; size?: string; bytes?: number }>
    | any
) {
  if (!links || typeof links !== "object") return links;
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(links)) {
    if (val && typeof val === "object" && "url" in val) {
      result[key] = {
        ...val,
        url: getAssetUrl((val as any).url),
      };
    } else {
      result[key] = val;
    }
  }
  return result;
}
