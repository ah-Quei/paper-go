# PaperGo Web — self-hosted Docker image.
#
#   docker build -t papergo-web .
#   docker run -d -p 8780:8780 -v papergo-data:/data papergo-web
#   # → http://localhost:8780 （首次在网页「设置」里填 MinerU Token）
#
# 或：docker compose up -d --build
#
# 零运行时依赖：镜像里只有一个 node 进程 + web/dist 静态文件。
# /data 卷保存 config.json（密钥）、论文缓存、翻译缓存。

# syntax=docker/dockerfile:1

# ---------- build ----------
FROM node:22-alpine AS build
WORKDIR /app

# 依赖单独一层（lock 里已含 esbuild / katex，供 web/build.mjs 使用）
COPY package.json package-lock.json ./
RUN npm ci

COPY . .

# pdf.js + DOMPurify（userscript/vendor 已在上下文里时自动跳过下载）
RUN node scripts/fetch-userscript-vendor.mjs

# → web/dist/{server.cjs, public/}
RUN npm run web:build

# ---------- runtime ----------
FROM node:22-alpine
WORKDIR /app

ENV NODE_ENV=production \
    PORT=8780 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    CONFIG_PATH=/data/config.json

COPY --from=build /app/web/dist ./web/dist

# 论文缓存 + 配置（含 MinerU Token / AI Key）持久化在这个卷里
VOLUME ["/data"]
EXPOSE 8780

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8780)+'/api/papers').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "web/dist/server.cjs"]
