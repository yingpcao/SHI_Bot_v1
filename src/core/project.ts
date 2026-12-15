import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("../../", import.meta.url));
export const shiPiDir = () => resolve(ROOT, process.env.SHI_PI_DIR || ".pi-agent");
