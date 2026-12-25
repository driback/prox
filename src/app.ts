import { Hono } from "hono";
import { cors } from "hono/cors";
import { apiKeyAuth } from "./middleware/api-key";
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

app.get("/", (c) => c.text("Hono!!"));
app.get("/media", ...MediaController);
app.get("/hls", ...HlsController);
