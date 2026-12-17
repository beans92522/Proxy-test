import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";

const app = express();
const PORT = process.env.PORT || 3000;
const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, "public");

app.get("/", (_req, res) => res.sendFile(path.join(publicDir, "index.html")));
app.use(express.static(publicDir));

app.listen(PORT, "0.0.0.0", () => console.log(`Image page listening on port ${PORT}`));
