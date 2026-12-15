import { shiPiDir } from "./core/project.ts";

process.env.PI_CODING_AGENT_DIR = shiPiDir();
process.env.PI_TELEMETRY = "0";
