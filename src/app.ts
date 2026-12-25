import { Hono } from "hono";
import { cors } from "hono/cors";
import { apiKeyAuth } from "./middleware/api-key";
import { rateLimit } from "./middleware/rate-limit";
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

// No root page: the proxy only serves /media and /hls.
app.get("/", (c) => c.text("Not Found", 404));
app.get("/media", ...MediaController);
app.get("/hls", ...HlsController);
