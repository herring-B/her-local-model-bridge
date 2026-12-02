import { cpSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.join(root, "src", "renderer");
const dst = path.join(root, "dist", "renderer");

mkdirSync(dst, { recursive: true });
cpSync(src, dst, { recursive: true });
console.log(`renderer copied: ${path.relative(root, dst)}`);
