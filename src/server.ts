import { cleanSeriesFiles } from "./series.js";
import { app } from "./app.js";
import { config } from "./config.js";
import { db } from "./db.js";
import {
  cleanupUploads,
  recoverUploads,
  drainPreparations,
} from "./uploads.js";
recoverUploads();
cleanSeriesFiles();
void drainPreparations().catch(() =>
  console.error("Falló la cola de preparación"),
);
const cleanup = setInterval(() => {
  try {
    cleanupUploads();
    cleanSeriesFiles();
  } catch (e) {
    console.error("Falló limpieza de subidas");
  }
}, 3600_000);
cleanup.unref();
const server = app.listen(config.PORT, config.HOST, () =>
  console.log(`AlpineFilm API: http://${config.HOST}:${config.PORT}`),
);
// Preserve the server configuration for slow tethered uploads.
server.requestTimeout = config.REQUEST_TIMEOUT_MS;
if (config.NODE_ENV === "production" && config.HOST === "0.0.0.0")
  console.warn(
    "HOST=0.0.0.0 expone la API en todas las interfaces; usa Tailscale o loopback con Serve.",
  );
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  clearInterval(cleanup);
  server.close(() => {
    db.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
