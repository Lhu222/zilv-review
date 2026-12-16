# 备考工作台云端服务（Render + Neon）
FROM node:22-alpine

WORKDIR /app

# 依赖清单与启动脚本
COPY package.json ./
# 只安装生产依赖（pg 为纯 JS，无原生编译）
RUN npm install --omit=dev

# 服务端代码与页面
COPY server/ ./server/
COPY 自律复习备考-云端版.html ./自律复习备考-云端版.html

ENV NODE_ENV=production \
    HOST=0.0.0.0

# 托管平台注入 PORT / DATABASE_URL / ADMIN_TOKEN
EXPOSE 8787

CMD ["node", "server/cloud.js"]
