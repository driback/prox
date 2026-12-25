import { Hono } from "hono";
import { cors } from "hono/cors";
import { apiKeyAuth } from "./middleware/api-key";
import { rateLimit } from "./middleware/rate-limit";
import { FetchController } from "./modules/fetch/fetch.controller";
import { HlsController } from "./modules/hls/hls.controller";
import { MediaController } from "./modules/media/media.controller";
import type { ProxyAuthVariables } from "./signing";

export const app = new Hono<{ Variables: ProxyAuthVariables }>();

app.use(
  "*",
  cors({
    origin: "*",
    allowMethods: ["GET"],
    allowHeaders: ["Content-Type", "X-API-Key"],
  })
);

app.use("*", apiKeyAuth);
app.use("*", rateLimit);

// No root page: the proxy only serves /media, /hls and POST /fetch.
// CORS stays GET-only on purpose: /fetch is server-to-server with a
// shared secret and must never be callable from a browser.
app.get("/", (c) => c.text("Not Found", 404));
app.get("/media", ...MediaController);
app.get("/hls", ...HlsController);
app.post("/fetch", ...FetchController);
