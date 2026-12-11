import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { env } from "./config/env.ts";
import { runWithDownloadHost } from "./lib/cdn.ts";
import { errorHandler, notFoundHandler } from "./middleware/error.ts";

// Routes
import { authRouter } from "./routes/auth.ts";
import { homeRouter } from "./routes/home.ts";
import { songsRouter } from "./routes/songs.ts";
import { artistsRouter } from "./routes/artists.ts";
import { albumsRouter } from "./routes/albums.ts";
import { playlistsRouter } from "./routes/playlists.ts";
import { favoritesRouter } from "./routes/favorites.ts";
import { genresRouter } from "./routes/genres.ts";
import { commentsRouter } from "./routes/comments.ts";
import { lyricsRouter } from "./routes/lyrics.ts";
import { radioRouter } from "./routes/radio.ts";
import { searchRouter } from "./routes/search.ts";
import { userRouter } from "./routes/user.ts";
import { notificationsRouter } from "./routes/notifications.ts";
import { identifyRouter } from "./routes/identify.ts";
import { deployRouter } from "./routes/deploy.ts";
import { reportsRouter } from "./routes/reports.ts";

const app = new Hono();

// Global Middlewares
app.use("*", logger());
app.use(
  "*",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowHeaders: [
      "Content-Type",
      "Authorization",
      "x-telegram-bot-secret",
      "X-Download-Host",
      "Range",
    ],
    exposeHeaders: ["Content-Length", "Content-Range", "Accept-Ranges"],
    maxAge: 86400,
  })
);
app.use("*", async (c, next) => {
  const customHost = c.req.header("x-download-host");
  return runWithDownloadHost(customHost, () => next());
});

// Error Handling
app.onError(errorHandler);
app.notFound(notFoundHandler);

// Health check
app.get("/", (c) => {
  return c.json({
    status: "online",
    service: "Deybalal Android Music Backend",
    version: "1.0.0",
    timestamp: new Date().toISOString(),
  });
});

app.get("/health", (c) => {
  return c.json({ status: "healthy", timestamp: Date.now() });
});

// API v1 Router
const v1 = new Hono();

// Mount individual sub-routers under /api/v1
v1.route("/auth", authRouter);
v1.route("/home", homeRouter);
v1.route("/songs", songsRouter);
v1.route("/artists", artistsRouter);
v1.route("/albums", albumsRouter);
v1.route("/playlists", playlistsRouter);
v1.route("/favorites", favoritesRouter);
v1.route("/genres", genresRouter);
v1.route("/comments", commentsRouter);
v1.route("/lyrics", lyricsRouter);
v1.route("/radio", radioRouter);
v1.route("/search", searchRouter);
v1.route("/user", userRouter);
v1.route("/notifications", notificationsRouter);
v1.route("/identify", identifyRouter);
v1.route("/reports", reportsRouter);

// Helper to rewrite URL path before forwarding to a mounted sub-router
function forwardToRouter(router: Hono, stripPrefix: string) {
  return (c: any) => {
    const url = new URL(c.req.raw.url);
    if (url.pathname.startsWith(stripPrefix)) {
      url.pathname = url.pathname.slice(stripPrefix.length) || "/";
    }
    const forwardedReq = new Request(url.toString(), c.req.raw);
    return router.fetch(forwardedReq, c.env);
  };
}

// Specific direct routes specified in prompt.md under /api/v1
// Section 4.1: Short link resolver & crew
v1.get("/s/:index", forwardToRouter(homeRouter, "/api/v1"));
v1.get("/crew/:name", forwardToRouter(homeRouter, "/api/v1"));

// Section 4.13: /api/v1/users/:userSlug
v1.get("/users/:userSlug", forwardToRouter(userRouter, "/api/v1/users"));

// Section 4.14: Platform Badges
v1.get("/badges", forwardToRouter(notificationsRouter, "/api/v1"));
v1.get("/users/:id/badges", forwardToRouter(notificationsRouter, "/api/v1"));

// Mount v1 router to main application
app.route("/api/v1", v1);
// Direct alias for identify endpoint
app.route("/identify", identifyRouter);
// GitHub webhook auto-deploy endpoint
app.route("/deploy", deployRouter);

// Serve static files from public/ (e.g., /assets/mp3/*, /assets/cover/*, /images/*)
app.use(
  "/*",
  serveStatic({
    root: env.PUBLIC_DIR,
    onFound: (_filePath, c) => {
      c.header("Accept-Ranges", "bytes");
      c.header("Cache-Control", "public, max-age=86400");
    },
  })
);

// Start server
const server = serve(
  {
    fetch: app.fetch,
    port: env.PORT,
  },
  (info) => {
    console.log(
      `🎶 Deybalal Hono Backend is running on http://localhost:${info.port}`
    );
    console.log(`📡 API v1 Base URL: http://localhost:${info.port}/api/v1`);
  }
);

// Configure HTTP server timeouts to prevent socket drops on large audio uploads
// or slow mobile connections from React Native Expo
if (server) {
  const nodeServer = server as any;
  if (typeof nodeServer.timeout === "number") nodeServer.timeout = 300000;         // 5 minutes socket timeout
  if (typeof nodeServer.requestTimeout === "number") nodeServer.requestTimeout = 300000;  // 5 minutes request timeout
  if (typeof nodeServer.headersTimeout === "number") nodeServer.headersTimeout = 120000;  // 2 minutes headers timeout
  if (typeof nodeServer.keepAliveTimeout === "number") nodeServer.keepAliveTimeout = 65000; // 65 seconds keep-alive
}

export default app;
