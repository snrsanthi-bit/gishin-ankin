/**
 * 本番で、ビルドした画面（apps/web/dist）をサーバーから配る。
 * 画面とサーバーを同じ場所から出すので、ログインのクッキーと WebSocket がそのまま使える
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, normalize, sep } from "node:path";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".woff2": "font/woff2",
};

/**
 * root の中のファイルを返す。見つからなければ index.html（画面の中の移動に対応）。
 * 返したら true。/api・/auth・/ws などは呼ぶ側で先に処理しておく
 */
export async function serveStatic(root: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  let path: string;
  try {
    path = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/");
  } catch {
    return false;
  }
  const file = await findFile(root, path);
  if (!file) return false;
  const name = file.slice(root.length);
  // ビルドで名前にハッシュが付くもの（assets/）は長く覚えさせ、index.html は毎回確かめさせる
  const cache = name.includes(`${sep}assets${sep}`) ? "public, max-age=31536000, immutable" : "no-cache";
  res.writeHead(200, { "content-type": TYPES[extname(file).toLowerCase()] ?? "application/octet-stream", "cache-control": cache });
  if (req.method === "HEAD") {
    res.end();
    return true;
  }
  createReadStream(file).pipe(res);
  return true;
}

async function findFile(root: string, urlPath: string): Promise<string | null> {
  const target = normalize(join(root, urlPath));
  // root の外を読ませない
  if (target !== root && !target.startsWith(root + sep)) return null;
  if (await isFile(target)) return target;
  // 拡張子のない道（画面の中の移動）は index.html を返す
  if (!extname(urlPath)) {
    const index = join(root, "index.html");
    if (await isFile(index)) return index;
  }
  return null;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
