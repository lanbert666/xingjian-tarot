/**
 * 星见塔罗 —— AI 网关代理 + 静态服务器（零依赖，Node 18+ 直接运行）
 *
 * 为什么需要它：
 *   API Key 不能放进前端代码；而且浏览器直接 fetch 模型服务会被 CORS 拦截
 *   （自签名证书的服务还会被证书校验拦下）。
 *   本服务器同时托管静态页面并同源转发 /api 请求到上游，
 *   API Key 只从本机环境变量 / .env 读取，代码里不保存、也不会下发到浏览器。
 *
 * 配置 API Key（二选一）：
 *   1. 环境变量：  PowerShell> $env:TAROT_API_KEY="sk-..."; node server.js
 *   2. 项目根目录新建 .env（已在 .gitignore 中），内容为：TAROT_API_KEY=sk-...
 * 未配置时服务器照常启动，AI 接口返回 503，页面自动回退为本地解读引擎。
 *
 * 使用：node server.js  然后访问 http://127.0.0.1:8901
 * （直接双击 index.html 仍可离线运行，只是 AI 功能自动回退为本地解读引擎）
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
// 上游 SSE 是按字节到达的：一个中文字符可能被切在两个 chunk 之间，
// 直接 chunk.toString() 会把它劈成两个替换字符，所以要用流式解码器跨块拼字节。
const { StringDecoder } = require('string_decoder');

// 先加载 .env，再读取任何 process.env：否则 .env 里的 PORT/TAROT_USAGE_LOG/
// TAROT_GATEWAY_URL 会被下面的常量提前求值而忽略。
loadDotEnv(path.join(__dirname, '.env'));

const rawPort = String(process.env.PORT ?? '').trim();
const LISTEN_PORT = rawPort === '' ? 8901 : Number(rawPort);
if (!Number.isInteger(LISTEN_PORT) || LISTEN_PORT < 0 || LISTEN_PORT >= 65536) {
    console.error('PORT 必须是 0 到 65535 之间的整数，例如 PORT=8901 node server.js');
    process.exit(1);
}
let activePort = LISTEN_PORT;
const MAX_UPSTREAM_BYTES = 2 * 1024 * 1024;
const USAGE_MAX_BYTES = 5 * 1024 * 1024;
const activeUpstreams = new Set();
let shuttingDown = false;
// 网关地址与模型名属于部署方私有配置，不写进版本库：
// 在 .env（已 gitignore）里设置 TAROT_GATEWAY_HOST / TAROT_GATEWAY_PORT / TAROT_MODEL。
// 未配置时服务器照常启动，/api/chat 返回 503，页面回退本地解读引擎。
const TARGET_HOST = String(process.env.TAROT_GATEWAY_HOST || '').trim();
const TARGET_PORT = Number(process.env.TAROT_GATEWAY_PORT) || 0;
const MODEL = String(process.env.TAROT_MODEL || '').trim();

// 第三方模型服务：不绑定任何一家厂商。只要对方提供下面三种接口之一就能接：
//   responses —— OpenAI Responses API 及兼容实现（默认）
//   openai    —— OpenAI Chat Completions（/v1/chat/completions，兼容 OpenAI 的服务都行）
//   anthropic —— Anthropic Messages（/v1/messages，Claude 及其兼容代理）
// TAROT_API_BASE 填到版本号为止，如 https://api.openai.com/v1、https://api.anthropic.com/v1；
// 末尾没有路径时自动补 /v1。TAROT_API_FORMAT 省略时按 base 里的域名猜，
// 猜不出就按 openai 处理（最常见）。
const API_BASE = String(process.env.TAROT_API_BASE || '').trim();
const API_FORMAT_ENV = String(process.env.TAROT_API_FORMAT || '').trim().toLowerCase();
const API_FORMATS = new Set(['responses', 'openai', 'anthropic']);
// OpenAI 新模型（o 系列、gpt-5 等）只认 max_completion_tokens，老接口和大多数代理
// 只认 max_tokens。默认用兼容面更广的 max_tokens，需要时用环境变量改名。
const MAX_TOKENS_PARAM = String(process.env.TAROT_MAX_TOKENS_PARAM || '').trim() || 'max_tokens';

// 公网部署：TAROT_ALLOWED_HOSTS 列出允许的对外域名（逗号分隔，可带端口）。
// 默认留空，此时只服务本机地址，与本机开发时的行为完全一致；
// 只有显式配置了域名，服务才对公网开放。配置示例：
//   TAROT_ALLOWED_HOSTS=tarot.example.com
const ALLOWED_HOSTS = String(process.env.TAROT_ALLOWED_HOSTS || '')
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);

// 反向代理（cloudflared、nginx 等）后面，socket 远端地址恒为代理自己，
// 不从代理头取访客地址的话，所有访客会共享同一份限流额度。
// 这些头可被客户端伪造，所以只在显式声明「我在代理后面」时才读。
const TRUST_PROXY = process.env.TAROT_TRUST_PROXY === '1';

// 思考程度（reasoning_effort）。前端只在凯尔特十字这种长牌阵才请求高档位，
// 短牌阵不带，避免简单问题平白多等一倍时间。
// 但上游不一定认识这个参数（老接口、部分代理会直接 400），所以留一个开关：
//   TAROT_REASONING_EFFORT=off     —— 永不下发，兼容不认识该参数的上游
//   TAROT_REASONING_EFFORT=high    —— 强制覆盖前端请求的档位
//   留空（默认）                    —— 照前端请求的档位透传
const REASONING_EFFORTS = new Set(['low', 'medium', 'high']);
const REASONING_EFFORT_ENV = String(process.env.TAROT_REASONING_EFFORT || '').trim().toLowerCase();
const REASONING_OFF = ['off', 'none', 'no', '0'].includes(REASONING_EFFORT_ENV);

// 本地用量账本：每条上游响应追加一行 JSONL，作为核对服务商账单的证据。
// 测试可用 TAROT_USAGE_LOG 指向临时文件，避免污染项目目录。
const USAGE_LOG = process.env.TAROT_USAGE_LOG || path.join(__dirname, 'usage-log.jsonl');

// 测试专用上游覆盖：默认走上面配置的服务；只有显式设置 TAROT_GATEWAY_URL 时才改道，
// 让回归测试可以连接本机 mock 上游，绝不会请求真实网关。
const GATEWAY = (() => {
    if (!process.env.TAROT_GATEWAY_URL) return null;
    try {
        const url = new URL(process.env.TAROT_GATEWAY_URL);
        return {
            protocol: url.protocol === 'http:' ? 'http:' : 'https:',
            host: url.hostname,
            port: Number(url.port) || (url.protocol === 'http:' ? 80 : 443),
            path: `${url.pathname}${url.search}`
        };
    } catch {
        console.error('TAROT_GATEWAY_URL 不是合法 URL，已忽略并回退默认网关。');
        return null;
    }
})();

// 解析项目根目录的 .env（KEY=VALUE，一行一条，# 开头为注释），不覆盖已有环境变量。
// TAROT_NO_ENV=1 时整体跳过：测试进程用它隔离开发机上的真实 .env，
// 否则 .env 里的 TAROT_API_BASE 会盖过用例自己设置的 TAROT_GATEWAY_URL。
function loadDotEnv(file) {
    if (process.env.TAROT_NO_ENV === '1') return;
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const m = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
        if (!m) continue;
        if (!(m[1] in process.env)) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
}
const API_KEY = process.env.TAROT_API_KEY || '';

// 网关使用内部自签根证书。把根证书 PEM 存为项目根目录的 gateway-ca.crt
//（已在 .gitignore 中），存在时用它做 pin 并开启完整校验。
// 未配置证书时不再关闭校验：默认使用系统信任库并拒绝自签名证书；
// 只有显式 TAROT_ALLOW_INSECURE_TLS=1 才允许关闭校验（仅限临时调试）。
// 证书路径存在但读取失败（EISDIR/EACCES 等）或内容为空时直接退出，避免静默 fail-open。
const GATEWAY_CA_ENV = String(process.env.TAROT_GATEWAY_CA || '').trim();
const GATEWAY_CA_PATH = GATEWAY_CA_ENV || path.join(__dirname, 'gateway-ca.crt');
const ALLOW_INSECURE_TLS = process.env.TAROT_ALLOW_INSECURE_TLS === '1';
let gatewayCa = null;
try {
    gatewayCa = fs.readFileSync(GATEWAY_CA_PATH);
    if (gatewayCa.length === 0) {
        console.error(`网关证书为空：${GATEWAY_CA_PATH}。请放入根证书 PEM，或删除该文件以使用系统信任库。`);
        process.exit(1);
    }
} catch (err) {
    if (err.code !== 'ENOENT') {
        console.error(`读取网关证书失败：${GATEWAY_CA_PATH}：${err.message}`);
        process.exit(1);
    }
    // ENOENT 视为「未配置证书」，继续使用系统信任库；显式 TAROT_GATEWAY_CA
    // 指向不存在的文件也按未配置处理，避免把「没放证书」误判成配置损坏。
}
const agent = new https.Agent(gatewayCa
    ? { ca: [gatewayCa], rejectUnauthorized: true }
    : { rejectUnauthorized: !ALLOW_INSECURE_TLS });
// 第三方服务的证书由公共 CA 签发，不能拿私有根证书去 pin，
// 否则握手必然失败。所以只有显式配置了根证书时才使用上面那个 pin 过的 agent。
const systemAgent = new https.Agent({ rejectUnauthorized: !ALLOW_INSECURE_TLS });

// 把上面几组配置收成一个「上游端点」描述，handleChat 只认这个结构。
// 优先级：TAROT_API_BASE（任意厂商）> TAROT_GATEWAY_URL（测试/自建）> TAROT_GATEWAY_HOST。
function detectApiFormat(base) {
    const lower = base.toLowerCase();
    if (lower.includes('anthropic') || lower.includes('claude')) return 'anthropic';
    return 'openai';
}

const PROVIDER = (() => {
    if (API_BASE) {
        let url;
        try {
            url = new URL(API_BASE);
        } catch {
            console.error(`TAROT_API_BASE 不是合法 URL：${API_BASE}（应形如 https://api.openai.com/v1）`);
            return null;
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            console.error(`TAROT_API_BASE 只支持 http/https：${API_BASE}`);
            return null;
        }
        const format = API_FORMATS.has(API_FORMAT_ENV) ? API_FORMAT_ENV : detectApiFormat(API_BASE);
        const suffix = format === 'anthropic' ? '/messages' : format === 'openai' ? '/chat/completions' : '/responses';
        let basePath = url.pathname.replace(/\/+$/, '');
        if (!basePath.endsWith(suffix)) {
            // 两家的 base 约定不一样：
            //   OpenAI 的 base 含版本号（https://api.openai.com/v1），SDK 只往后接 /chat/completions；
            //   Anthropic 的 base 不含版本号（https://api.anthropic.com），SDK 自己补 /v1/messages。
            // 所以 anthropic 只要末尾不是 /v1 就补上，其余格式只在完全没路径时补 /v1。
            if (format === 'anthropic') {
                if (!/\/v1$/.test(basePath)) basePath += '/v1';
            } else if (!basePath) {
                basePath = '/v1';
            }
            basePath += suffix;
        }
        return {
            format,
            protocol: url.protocol,
            host: url.hostname,
            port: Number(url.port) || (url.protocol === 'http:' ? 80 : 443),
            path: basePath,
            // 公共 CA 签发的服务用系统信任库；只有显式指定了根证书（自签网关）
            // 才拿它去 pin，否则会握手失败。
            pinned: Boolean(gatewayCa) && Boolean(GATEWAY_CA_ENV)
        };
    }
    if (GATEWAY) return { format: 'responses', ...GATEWAY, pinned: true };
    if (TARGET_HOST) {
        return {
            format: 'responses',
            protocol: 'https:',
            host: TARGET_HOST,
            port: TARGET_PORT || 443,
            path: '/v1/responses',
            pinned: true
        };
    }
    return null;
})();
if (API_FORMAT_ENV && !API_FORMATS.has(API_FORMAT_ENV)) {
    console.error(`TAROT_API_FORMAT 只支持 ${[...API_FORMATS].join(' / ')}，已忽略：${API_FORMAT_ENV}`);
}
const GATEWAY_USES_TLS = !PROVIDER || PROVIDER.protocol === 'https:';
// 项目根的真实路径：静态文件 realpath 后用它判断是否越界（项目本身可能位于 junction 下）。
const ROOT_REAL = (() => {
    try { return fs.realpathSync(__dirname); } catch { return __dirname; }
})();

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon'
};

// 静态文件白名单：只放行页面运行所需的最小文件集，
// server.js、.env、tests/、node_modules/ 等一律 404，避免源码与密钥外泄
const STATIC_WHITELIST = new Set([
    '/', '/index.html', '/style.css', '/app.js', '/cards.js', '/features.js', '/insights.js',
    '/learning.js', '/audio.js',
    '/assets/share-card.png', '/assets/cards/manifest.js'
]);
const VENDOR_PREFIX = '/vendor/';
// 牌面只发布 WebP 与 SVG 回退；masters/ 母版、生成脚本和授权文档不对外提供。
const CARD_ASSET_PREFIXES = ['/assets/cards/webp/', '/assets/cards/fallback/'];
// 前缀白名单只放行页面真正需要的扩展名：/vendor/ 只允许 JS/CSS，
// 牌面目录只允许图片。否则写入 evil.html 就能以同源 text/html 执行脚本。
const VENDOR_EXTENSIONS = new Set(['.js', '.css']);
const CARD_EXTENSIONS = new Set(['.webp', '.svg', '.png', '.jpg', '.jpeg', '.avif']);

function isStaticAllowed(url) {
    return STATIC_WHITELIST.has(url)
        || url.startsWith(VENDOR_PREFIX)
        || CARD_ASSET_PREFIXES.some(prefix => url.startsWith(prefix));
}

function isStaticExtensionAllowed(url) {
    const ext = path.posix.extname(url).toLowerCase();
    if (url.startsWith(VENDOR_PREFIX)) return VENDOR_EXTENSIONS.has(ext);
    if (CARD_ASSET_PREFIXES.some(prefix => url.startsWith(prefix))) return CARD_EXTENSIONS.has(ext);
    return true;
}

const CONTENT_SECURITY_POLICY = [
    "default-src 'self'",
    "img-src 'self' data: blob:",
    // Google Fonts 的 CSS 从 googleapis 加载；字体文件从 gstatic 加载。
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "script-src 'self'",
    // index.html 的字体 <link onload> 是内联事件处理器；只放开属性，不放开内联 <script>。
    "script-src-attr 'unsafe-inline'",
    "connect-src 'self'",
    "font-src 'self' https://fonts.gstatic.com",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'"
].join('; ');

const SECURITY_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': CONTENT_SECURITY_POLICY
};

function sendJson(res, status, obj) {
    if (res.headersSent || res.writableEnded) return;
    const body = JSON.stringify(obj);
    const headers = {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS
    };
    res.writeHead(status, headers);
    // HEAD 与 GET 同头，但不写响应体。
    if (res.req && res.req.method === 'HEAD') res.end();
    else res.end(body);
}

function sendMethodNotAllowed(res, allow) {
    res.setHeader('Allow', allow);
    return sendJson(res, 405, { error: '请求方法不被支持' });
}

function readBody(req, limit) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        let settled = false;
        req.on('data', c => {
            if (settled) return; // 超限后只排空请求，不再积攒到内存
            size += c.length;
            if (size > limit) {
                settled = true;
                chunks.length = 0;
                const err = new Error('body too large');
                err.code = 'BODY_TOO_LARGE';
                req.resume(); // 不销毁 socket，让调用方有机会把 413 写回客户端
                reject(err);
                return;
            }
            chunks.push(c);
        });
        req.on('end', () => {
            if (settled) return;
            settled = true;
            resolve(Buffer.concat(chunks));
        });
        req.on('error', err => {
            if (settled) return;
            settled = true;
            reject(err);
        });
    });
}

// 简单滑动窗口限流：每客户端每分钟最多 30 次对话，防止本机其他进程刷爆网关配额
const RATE_WINDOW_MS = 60000;
const RATE_MAX = 30;
const rateBuckets = new Map();
function rateLimit(key) {
    const now = Date.now();
    const list = (rateBuckets.get(key) || []).filter(t => now - t < RATE_WINDOW_MS);
    if (list.length >= RATE_MAX) {
        rateBuckets.set(key, list);
        return false;
    }
    list.push(now);
    rateBuckets.set(key, list);
    return true;
}

// 在反向代理后面（TAROT_TRUST_PROXY=1）时才改读代理头，否则所有访客
// 都会以代理自身的地址出现，共享同一份额度。
function clientAddress(req) {
    if (TRUST_PROXY) {
        const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
        const cf = String(req.headers['cf-connecting-ip'] || '').trim();
        if (cf) return cf;
        if (forwarded) return forwarded;
    }
    return req.socket.remoteAddress || 'unknown';
}

// 限流键默认只用 socket 远端地址，不信任任何客户端头——x-session-id 由客户端控制，
// 轮换它就能绕过限流；本机页面共享 127.0.0.1，因此共享 30/min 额度。
// 只有显式开了 TAROT_TRUST_PROXY 时，clientAddress 才会去读代理头。
function rateLimitKey(req) {
    return `${clientAddress(req)}|tarot-local`;
}
setInterval(() => {
    const now = Date.now();
    for (const [key, list] of rateBuckets) {
        if (list.every(t => now - t >= RATE_WINDOW_MS)) rateBuckets.delete(key);
    }
}, RATE_WINDOW_MS).unref();

function isAllowedOrigin(origin) {
    let url;
    try { url = new URL(origin); } catch { return false; }
    // 只接受 http/https；ftp/file 等 scheme 即使 host 是本机也不能作为同源页面。
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return isAllowedHost(url.host);
}

// Host 校验：/api/usage 会暴露本机用量，只响应从本机地址访问的请求，
// 防止通过 DNS rebinding 或局域网别名读取账本。
function isLocalHost(host) {
    return [`127.0.0.1:${activePort}`, `localhost:${activePort}`, `[::1]:${activePort}`]
        .includes(String(host || '').toLowerCase());
}

// 页面与 AI 接口的 Host 校验：本机地址，或部署方显式放行的对外域名。
// 未配置 TAROT_ALLOWED_HOSTS 时与 isLocalHost 完全等价，保持本机开发的原行为。
function isAllowedHost(host) {
    if (isLocalHost(host)) return true;
    if (ALLOWED_HOSTS.length === 0) return false;
    const value = String(host || '').toLowerCase();
    return ALLOWED_HOSTS.includes(value);
}

// 单个 token 字段的防御式解析：缺失、空串或非数字一律记 null。
function toTokenCount(value) {
    if (value === null || value === undefined || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

// 上游 usage 字段可能缺失或类型异常；缺失记 null，但绝不因此中断主流程。
// 网关存在两套字段命名：经典风格 prompt_tokens / completion_tokens，
// 以及 Responses API 风格 input_tokens / output_tokens。每个方向旧字段优先，
// 缺失或不可用时回退新字段；两套都没有 total_tokens 但两个分项齐全时，总数记分项之和。
function parseUsage(payload) {
    const usage = payload && typeof payload === 'object' && payload.usage && typeof payload.usage === 'object'
        ? payload.usage
        : {};
    const readFirst = keys => {
        for (const key of keys) {
            const value = toTokenCount(usage[key]);
            if (value !== null) return value;
        }
        return null;
    };
    const promptTokens = readFirst(['prompt_tokens', 'input_tokens']);
    const completionTokens = readFirst(['completion_tokens', 'output_tokens']);
    const totalTokens = toTokenCount(usage.total_tokens)
        ?? (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null);
    return {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens
    };
}

function rotateUsageLogIfNeeded() {
    let stat;
    try {
        stat = fs.statSync(USAGE_LOG);
    } catch (err) {
        if (err.code !== 'ENOENT') console.error('检查用量账本失败：', err.message);
        return;
    }
    if (stat.size < USAGE_MAX_BYTES) return;
    const rotated = `${USAGE_LOG}.1`;
    try {
        try { fs.unlinkSync(rotated); } catch (err) { if (err.code !== 'ENOENT') throw err; }
        fs.renameSync(USAGE_LOG, rotated);
    } catch (err) {
        console.error('轮转用量账本失败：', err.message);
    }
}

function recordUsage(payload) {
    const usage = parseUsage(payload);
    // 上游 200 但没有任何 token 字段（例如空响应/代理错误页）时不写空账本行，
    // 否则 /api/usage 的 requests 会把没有实际消耗的请求也算进去。
    if (usage.prompt_tokens === null && usage.completion_tokens === null && usage.total_tokens === null) return;
    const line = JSON.stringify({ ts: new Date().toISOString(), ...usage });
    rotateUsageLogIfNeeded();
    try {
        fs.appendFileSync(USAGE_LOG, `${line}\n`, 'utf8');
    } catch (err) {
        // 账本写失败只影响对账，不影响本次解读响应
        console.error('写入用量账本失败：', err.message);
    }
}

function localDayKey(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

// 读取 JSONL 并按本地自然日聚合；文件不存在、空行或坏行都跳过而不是报错。
function readUsageByDay() {
    const days = {};
    // 当前账本 + 上一份轮转账本；轮转后旧数据仍可汇总，但读取量有上限。
    for (const file of [USAGE_LOG, `${USAGE_LOG}.1`]) {
        let text;
        try {
            text = fs.readFileSync(file, 'utf8');
        } catch (err) {
            if (err.code !== 'ENOENT') console.error('读取用量账本失败：', err.message);
            continue;
        }
        for (const line of text.split(/\r?\n/)) {
            if (!line.trim()) continue;
            let record;
            try { record = JSON.parse(line); } catch { continue; }
            const date = new Date(record && record.ts);
            if (!Number.isFinite(date.getTime())) continue;
            const key = localDayKey(date);
            const bucket = days[key] || (days[key] = { requests: 0, total_tokens: 0 });
            bucket.requests += 1;
            // 新账本行已保证 total_tokens 有值；旧行若缺 total 但两个分项齐全，
            // 按分项之和计入，null / 非数字分项只跳过，绝不报错。
            const total = toTokenCount(record.total_tokens);
            if (total !== null) {
                bucket.total_tokens += total;
            } else {
                const prompt = toTokenCount(record.prompt_tokens);
                const completion = toTokenCount(record.completion_tokens);
                if (prompt !== null && completion !== null) bucket.total_tokens += prompt + completion;
            }
        }
    }
    return days;
}

// 页面统一按 Responses API 的形状发消息：input = [{ role, content: [{ type, text }] }]。
// 下面把它翻译成各家接口的请求体，再把响应翻译回同一种形状，
// 这样前端一行都不用改，换供应商只改 .env。
function flattenMessage(message) {
    return message.content.map(c => c.text).join('\n');
}

// 前端的 reasoning 用 Responses 的原生形状 { effort: 'high' }；
// 其它两种格式没有这个字段，统一折算成字符串档位再按各自接口翻译。
function resolveReasoningEffort(reasoning) {
    if (REASONING_OFF) return '';
    if (REASONING_EFFORTS.has(REASONING_EFFORT_ENV)) return REASONING_EFFORT_ENV;
    const raw = reasoning && typeof reasoning === 'object' ? reasoning.effort : reasoning;
    const effort = String(raw || '').trim().toLowerCase();
    return REASONING_EFFORTS.has(effort) ? effort : '';
}

function buildUpstreamBody(format, input, maxTokens, reasoning) {
    const effort = resolveReasoningEffort(reasoning);
    if (format === 'openai') {
        return {
            model: MODEL,
            messages: input.map(m => ({ role: m.role, content: flattenMessage(m) })),
            [MAX_TOKENS_PARAM]: maxTokens,
            // 只有明确要了思考才下发；不认识的代理会因此 400，用 TAROT_REASONING_EFFORT=off 关掉。
            ...(effort ? { reasoning_effort: effort } : {})
        };
    }
    if (format === 'anthropic') {
        // Anthropic 把 system 单独放一个字段，messages 里只能出现 user/assistant，
        // 且首条必须是 user，否则 400。
        const systemParts = [];
        const messages = [];
        for (const m of input) {
            const text = flattenMessage(m);
            if (m.role === 'system') systemParts.push(text);
            else messages.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: text });
        }
        if (messages.length === 0 || messages[0].role !== 'user') {
            messages.unshift({ role: 'user', content: '（继续）' });
        }
        return {
            model: MODEL,
            max_tokens: maxTokens,
            ...(systemParts.length ? { system: systemParts.join('\n\n') } : {}),
            // Anthropic 的开关叫 thinking，且必须同时给预算；预算太小会 400，取输出上限的一半。
            ...(effort ? { thinking: { type: 'enabled', budget_tokens: Math.max(1024, Math.floor(maxTokens / 2)) } } : {}),
            messages
        };
    }
    // responses：Responses API 原生格式，原样转发
    return {
        model: MODEL,
        input,
        max_output_tokens: maxTokens,
        ...(effort ? { reasoning: { effort } } : {})
    };
}

function upstreamHeaders(format, bodyText) {
    const base = {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(bodyText)
    };
    if (format === 'anthropic') {
        return { ...base, 'x-api-key': API_KEY, 'anthropic-version': '2023-06-01' };
    }
    return { ...base, 'Authorization': `Bearer ${API_KEY}` };
}

// 把上游响应翻译回 Responses 形状：output[].content[].{ type: 'output_text', text }。
// 前端只认这一种，翻译放在服务端，换供应商时页面无需感知。
// 截断/拒答是三种格式各说各话的信号，统一成顶层 truncated / truncatedReason / refusal，
// 前端只读这一组字段。字段只在命中时出现，保持旧响应形状兼容。
function normalizeUpstream(format, parsed) {
    if (format === 'openai') {
        const choice = Array.isArray(parsed.choices) ? parsed.choices[0] : null;
        const message = choice && choice.message ? choice.message : {};
        const text = typeof message.content === 'string' ? message.content : '';
        const result = {
            output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
            usage: parsed.usage
        };
        if (choice && choice.finish_reason === 'length') {
            result.truncated = true;
            result.truncatedReason = 'length';
        }
        if (typeof message.refusal === 'string' && message.refusal.trim()) {
            result.refusal = true;
            result.refusalReason = message.refusal.trim().slice(0, 200);
        }
        return result;
    }
    if (format === 'anthropic') {
        const blocks = Array.isArray(parsed.content) ? parsed.content : [];
        const parts = blocks
            .filter(b => b && b.type === 'text' && typeof b.text === 'string')
            .map(b => ({ type: 'output_text', text: b.text }));
        // Anthropic 的 input_tokens 不含缓存命中部分，命中时甚至为 0。
        // 账本是拿来对账的，把 cache_creation / cache_read 加回输入侧才是真实用量。
        const usage = parsed.usage && typeof parsed.usage === 'object' ? { ...parsed.usage } : undefined;
        if (usage) {
            const cached = Number(usage.cache_creation_input_tokens || 0) + Number(usage.cache_read_input_tokens || 0);
            if (cached > 0) usage.input_tokens = Number(usage.input_tokens || 0) + cached;
        }
        const result = {
            output: [{ type: 'message', content: parts }],
            usage
        };
        if (parsed.stop_reason === 'max_tokens') {
            result.truncated = true;
            result.truncatedReason = 'max_tokens';
        }
        if (parsed.stop_reason === 'refusal') {
            result.refusal = true;
            result.refusalReason = 'refusal';
        }
        return result;
    }
    // Responses 格式本就透传，这里只补统一信号，不改 output 结构。
    const result = { ...parsed };
    if (parsed && parsed.status === 'incomplete') {
        result.truncated = true;
        result.truncatedReason = (parsed.incomplete_details && parsed.incomplete_details.reason) || 'incomplete';
    }
    if (Array.isArray(parsed && parsed.output)) {
        const refused = parsed.output.some(item => Array.isArray(item && item.content)
            && item.content.some(part => part && part.type === 'refusal'));
        if (refused) {
            result.refusal = true;
            result.refusalReason = 'refusal';
        }
    }
    return result;
}

// 上游状态码翻译成人话，但不回显上游原文（可能带内部地址、堆栈或凭据片段）。
function upstreamErrorMessage(status) {
    if (status === 401 || status === 403) return 'API Key 无效或没有权限';
    if (status === 404) return '接口地址不对，请检查 TAROT_API_BASE';
    if (status === 429) return '请求过于频繁，请稍后重试';
    if (status >= 500) return '模型服务暂时不可用';
    return 'AI 网关暂时不可用';
}

// ---------- 流式转发（SSE） ----------
// 为什么需要这一段：整段解读要连续生成 40–115 秒。旧实现把上游响应全部缓冲到 'end' 才回包，
// 对浏览器前面的 Cloudflare 来说这就是一个上百秒不吐字节的慢请求，约 100 秒时被 524 掐断，
// 前端随即退回本地解读——用户看到的就是「模型繁忙等太久 → AI 退化成 本地解读」。
// 改成边生成边下发后，连接一直在动，524 就不会再触发。
//
// 浏览器只认本项目自己的最小帧协议（上游三家的方言差异全收在下面的解析器里）：
//   增量  data: {"text":"..."}
//   结束  data: {"done":true,"truncated":<bool>,"truncatedReason":"<string>"}
//   失败  data: {"error":"...","message":"...","upstream_status":<n>}（只在响应头已发出后才用）

// 上游请求参数与非流式共用，避免把超时/证书/头这些部署细节抄成两份。
function upstreamRequestOptions(bodyText) {
    return {
        host: PROVIDER.host,
        port: PROVIDER.port,
        path: PROVIDER.path,
        method: 'POST',
        ...(PROVIDER.protocol === 'https:' ? { agent: PROVIDER.pinned ? agent : systemAgent } : {}),
        headers: upstreamHeaders(PROVIDER.format, bodyText),
        // 客户端按输出预算动态放宽超时（7500 token 的凯尔特十字可达 300 秒），
        // 服务端必须比客户端更宽，否则前端还没超时、网关先被掐断。
        // 360000 > AI.timeoutFor(7500) = 300000，留 60 秒余量。
        timeout: 360000
    };
}

// 流里的 usage 常常只出现在最后一个 chunk。同一字段取最后出现的值：
// Anthropic 的 message_start 会先给一个占位的 output_tokens，真正的值在 message_delta。
function mergeStreamUsage(target, incoming) {
    if (!incoming || typeof incoming !== 'object') return target;
    const merged = target || {};
    for (const key of Object.keys(incoming)) {
        const value = incoming[key];
        if (typeof value === 'number' && Number.isFinite(value)) merged[key] = value;
    }
    return merged;
}

// 把上游 SSE 翻成「正文增量 + 截断信号 + usage」，只做归一化、不碰响应，
// 这样调用方还能在解析不出东西时改走降级路径。
function createUpstreamStreamParser(format) {
    let buffer = '';
    let sawDelta = false;
    // 是否认出过至少一个符合该格式的事件。认不出就说明上游没按 SSE 说话，
    // 由调用方降级成「整块文本一次性下发」，不能静默丢内容。
    let recognized = false;
    let truncated = false;
    let truncatedReason = '';
    let refusing = false;
    let apiError = '';
    let usage = null;
    // 单个事件块离谱地长通常意味着上游根本不是 SSE（比如整个响应体没有空行），
    // 继续缓冲只会白占内存，直接停解析、留给降级路径。
    let broken = false;

    const handleEvent = (eventName, event, deltas) => {
        const type = typeof event.type === 'string' ? event.type : eventName;
        // 三家都会用 {type:'error'} 或 {error:{...}} 表示流内失败，正文再走就没意义了。
        if (type === 'error' || (event.error && typeof event.error === 'object')) {
            const raw = event.error && typeof event.error.message === 'string' ? event.error.message : event.message;
            apiError = String(raw || '上游流式返回错误').slice(0, 200);
            return;
        }
        if (format === 'openai') {
            // OpenAI Chat Completions：正文在 choices[0].delta.content。
            if (!Array.isArray(event.choices)) return;
            recognized = true;
            const choice = event.choices[0] || {};
            const delta = choice.delta || {};
            if (typeof delta.content === 'string' && delta.content) deltas.push(delta.content);
            // 少数代理收到 stream 仍只在最后一帧给完整 message，这也要接住。
            else if (choice.message && typeof choice.message.content === 'string' && choice.message.content) {
                deltas.push(choice.message.content);
            }
            if (typeof delta.refusal === 'string' && delta.refusal.trim()) refusing = true;
            if (choice.finish_reason === 'length') {
                truncated = true;
                truncatedReason = 'length';
            }
            usage = mergeStreamUsage(usage, event.usage);
            return;
        }
        if (format === 'anthropic') {
            // Anthropic Messages：正文在 content_block_delta.delta.text，截断看 message_delta.stop_reason。
            if (typeof type !== 'string' || !type) return;
            if (type === 'content_block_delta') {
                recognized = true;
                const delta = event.delta || {};
                if (typeof delta.text === 'string' && delta.text) deltas.push(delta.text);
                return;
            }
            if (type === 'message_start') {
                recognized = true;
                usage = mergeStreamUsage(usage, event.message && event.message.usage);
                return;
            }
            if (type === 'message_delta') {
                recognized = true;
                const delta = event.delta || {};
                if (delta.stop_reason === 'max_tokens') {
                    truncated = true;
                    truncatedReason = 'max_tokens';
                }
                if (delta.stop_reason === 'refusal') refusing = true;
                usage = mergeStreamUsage(usage, event.usage);
                return;
            }
            if (type.startsWith('message_') || type.startsWith('content_block_') || type === 'ping') {
                recognized = true;
            }
            return;
        }
        // Responses API：正文在 response.output_text.delta 的 delta 字段，
        // 截断看 response.completed / response.incomplete 里的 status。
        if (typeof type !== 'string' || !type) return;
        if (type === 'response.output_text.delta') {
            recognized = true;
            if (typeof event.delta === 'string' && event.delta) deltas.push(event.delta);
            return;
        }
        if (type === 'response.completed' || type === 'response.incomplete' || type === 'response.failed') {
            recognized = true;
            const response = event.response || {};
            const status = String(response.status || (type === 'response.incomplete' ? 'incomplete' : ''));
            if (status === 'incomplete') {
                truncated = true;
                truncatedReason = String((response.incomplete_details || {}).reason || 'incomplete');
            }
            if (type === 'response.failed') {
                const err = response.error || {};
                apiError = String(err.message || '上游流式返回错误').slice(0, 200);
            }
            if (response.refusal) refusing = true;
            usage = mergeStreamUsage(usage, response.usage);
            return;
        }
        // created / in_progress / output_item.* / content_part.* 等只是进度信号，没有正文。
        if (type.startsWith('response.')) recognized = true;
    };

    const handleBlock = (block, deltas) => {
        let eventName = '';
        const dataLines = [];
        for (const rawLine of block.split('\n')) {
            const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
            if (!line || line.startsWith(':')) continue; // 空行与注释（心跳）都不是数据
            const colon = line.indexOf(':');
            const field = colon === -1 ? line : line.slice(0, colon);
            let value = colon === -1 ? '' : line.slice(colon + 1);
            if (value.startsWith(' ')) value = value.slice(1);
            if (field === 'event') eventName = value;
            else if (field === 'data') dataLines.push(value);
        }
        if (dataLines.length === 0) return;
        const data = dataLines.join('\n');
        if (data === '[DONE]') return; // OpenAI 风格的结束标记，本身不带正文
        let event;
        try {
            event = JSON.parse(data);
        } catch {
            return; // 非 JSON 的心跳/噪声，跳过但不影响后续事件
        }
        if (!event || typeof event !== 'object') return;
        handleEvent(eventName, event, deltas);
    };

    return {
        // 返回这一段字节里解析出的正文增量；跨 chunk 的半条事件留在 buffer 里等下一段。
        push(text) {
            const deltas = [];
            if (broken || !text) return deltas;
            buffer += text;
            let match;
            while ((match = /\r?\n\r?\n/.exec(buffer))) {
                const block = buffer.slice(0, match.index);
                buffer = buffer.slice(match.index + match[0].length);
                handleBlock(block, deltas);
            }
            if (buffer.length > 512 * 1024) {
                broken = true;
                buffer = '';
            }
            if (deltas.length > 0) sawDelta = true;
            return deltas;
        },
        // 流结束后把缓冲区里没带尾部空行的最后一条事件也吃掉，再交出汇总结果。
        finish() {
            const deltas = [];
            if (!broken && buffer.trim()) {
                const rest = buffer;
                buffer = '';
                handleBlock(rest, deltas);
            }
            if (deltas.length > 0) sawDelta = true;
            if (usage && format === 'anthropic') {
                // 与 normalizeUpstream 保持一致：input_tokens 不含缓存命中部分，
                // 账本要对账，就把 cache_creation / cache_read 加回输入侧。
                const cached = Number(usage.cache_creation_input_tokens || 0) + Number(usage.cache_read_input_tokens || 0);
                if (cached > 0) usage.input_tokens = Number(usage.input_tokens || 0) + cached;
            }
            return {
                deltas,
                sawDelta,
                recognized,
                truncated,
                truncatedReason,
                refusal: refusing,
                apiError,
                usage
            };
        }
    };
}

// 降级：上游没按 SSE 回包（整段 JSON 直接吐回来、或者被中间设备截成一段文本）。
// 能按该格式的普通响应解析出正文就取正文，否则原文照发——宁可粗糙，也不能静默丢内容。
function recoverStreamText(format, rawText) {
    const text = String(rawText || '').trim();
    if (!text) return null;
    let parsed;
    try {
        parsed = JSON.parse(text);
    } catch {
        return { text };
    }
    if (!parsed || typeof parsed !== 'object') return { text };
    if (parsed.error) {
        const raw = typeof parsed.error === 'string' ? parsed.error : (parsed.error && parsed.error.message) || '';
        return { text: '', error: String(raw || '上游返回错误').slice(0, 200) };
    }
    const normalized = normalizeUpstream(format, parsed);
    const parts = [];
    for (const item of Array.isArray(normalized.output) ? normalized.output : []) {
        if (!Array.isArray(item && item.content)) continue;
        for (const part of item.content) {
            if (part && part.type === 'output_text' && typeof part.text === 'string') parts.push(part.text);
        }
    }
    const joined = parts.join('\n').trim();
    return {
        // 结构化响应里连正文都找不到时，原文照发也比静默丢内容强。
        text: joined || text,
        truncated: Boolean(normalized.truncated),
        truncatedReason: normalized.truncatedReason || '',
        refusal: Boolean(normalized.refusal),
        usage: normalized.usage
    };
}

// 流式应答：请求体带 stream:true 时走这里，把上游增量逐块转发给浏览器。
function streamChat(req, res, { input, maxTokens, reasoning }) {
    const body = buildUpstreamBody(PROVIDER.format, input, maxTokens, reasoning);
    // 三种 format 的流式开关都叫顶层 stream；各家内部字段由上面的解析器分别认。
    body.stream = true;
    // OpenAI 兼容接口默认不在流里回 usage，必须显式要，否则整条流一个 token 数都拿不到，
    // 账本会从流式上线那天起彻底断掉（Anthropic 走 message_start/message_delta、
    // Responses 走 response.completed，本来就带 usage，不用额外开）。
    if (PROVIDER.format === 'openai') body.stream_options = { include_usage: true };
    const bodyText = JSON.stringify(body);
    const transport = PROVIDER.protocol === 'http:' ? http : https;
    const opts = upstreamRequestOptions(bodyText);
    // 只是提示：少数网关靠 Accept 决定按事件流还是整段回包。
    opts.headers = { ...opts.headers, Accept: 'text/event-stream' };

    const streamHeaders = {
        'Content-Type': 'text/event-stream; charset=utf-8',
        // 事件流必须禁缓存：任何中间层缓存住整段就退化成旧行为。
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        // Nginx 一类反代默认会缓冲响应体，关掉才看得到逐块到达。
        'X-Accel-Buffering': 'no',
        ...SECURITY_HEADERS
    };

    let responded = false;   // 响应头是否已经发给浏览器
    let upstreamDone = false;
    let clientGone = false;

    const abortUpstream = () => {
        if (!upstreamDone) up.destroy();
    };
    // 响应头一旦发出就不能再改状态码，JSON 信封与错误帧的分界全看 responded。
    const ensureHeaders = () => {
        if (responded) return;
        responded = true;
        res.writeHead(200, streamHeaders);
    };
    const respondJson = (status, obj) => {
        if (responded || clientGone || res.destroyed) return;
        responded = true;
        sendJson(res, status, obj);
    };
    const writeFrame = obj => {
        if (clientGone || res.destroyed || res.writableEnded) return;
        ensureHeaders();
        res.write(`data: ${JSON.stringify(obj)}\n\n`);
    };
    const writeDelta = text => { if (text) writeFrame({ text }); };
    // 失败收尾：响应头还没发出去就用 JSON 信封（前端 err.status / upstreamStatus 语义不变），
    // 已经发出去了就只能补一帧错误再断开。
    const failStream = (status, obj) => {
        if (clientGone || res.destroyed || res.writableEnded) return;
        if (!responded) return respondJson(status, obj);
        res.write(`data: ${JSON.stringify(obj)}\n\n`);
        res.end();
    };

    const up = transport.request(opts, upRes => {
        // 非 2xx：上游一个增量都不给就失败了，此时还没发过响应头，
        // 沿用与非流式完全一致的 JSON 错误信封，前端不需要知道这里走过流式分支。
        if (upRes.statusCode < 200 || upRes.statusCode >= 300) {
            const chunks = [];
            let size = 0;
            upRes.on('data', c => {
                if (size >= 4096) return; // 只留够写日志的一段，不把上游错误页整个读进内存
                size += c.length;
                chunks.push(c);
            });
            upRes.on('end', () => {
                upstreamDone = true;
                const text = Buffer.concat(chunks).toString('utf8');
                // 失败请求没有可信 usage，不写账本行（否则 requests 会把重试也算成消耗）。
                console.error(`网关返回 ${upRes.statusCode}：`, text.slice(0, 500));
                const retryAfter = upRes.headers['retry-after'];
                if (retryAfter) res.setHeader('Retry-After', String(retryAfter));
                respondJson(502, {
                    error: 'AI 网关暂时不可用',
                    message: upstreamErrorMessage(upRes.statusCode),
                    upstream_status: upRes.statusCode,
                    ...(process.env.TAROT_DEBUG === '1' ? { upstream: text.slice(0, 500) } : {})
                });
            });
            upRes.on('error', () => { upstreamDone = true; respondJson(502, { error: 'upstream_aborted' }); });
            return;
        }

        const parser = createUpstreamStreamParser(PROVIDER.format);
        const decoder = new StringDecoder('utf8');
        const raw = [];
        let upstreamBytes = 0;

        upRes.on('data', chunk => {
            upstreamBytes += chunk.length;
            // 与非流式同一道上限：上游被劫持/异常时可能吐超大内容，超了立刻中止。
            if (upstreamBytes > MAX_UPSTREAM_BYTES) {
                failStream(502, { error: '网关响应过大' });
                abortUpstream();
                return;
            }
            raw.push(chunk);
            // 正则只能吃字符，边界上的半个中文字符交给 decoder 暂存到下一块。
            for (const text of parser.push(decoder.write(chunk))) writeDelta(text);
        });

        upRes.on('end', () => {
            upstreamDone = true;
            for (const text of parser.push(decoder.end())) writeDelta(text);
            const result = parser.finish();
            for (const text of result.deltas) writeDelta(text);

            // 流内报错（网关在事件里回 {type:'error'}）：已有正文就补一帧错误收尾，
            // 还没有正文时响应头也没发，仍走 JSON 信封，前端语义与旧路径一致。
            if (result.apiError) {
                failStream(502, { error: 'AI 网关暂时不可用', message: '模型服务暂时不可用' });
                return;
            }

            let fallback = null;
            // 一条增量都没解析出来、也没认出任何该格式的事件：说明上游压根没按 SSE 说话
            // （整段 JSON 直吐，或被中间设备压成一段文本）。降级成一次性整块下发。
            // 反过来，认出了事件却没有正文（例如流内拒答），绝不能把原始 SSE 文本当解读发给用户。
            if (!result.sawDelta && !result.recognized) {
                fallback = recoverStreamText(PROVIDER.format, Buffer.concat(raw).toString('utf8'));
                if (fallback && fallback.error) {
                    // 不回声上游错误原文：里面可能带内部地址、堆栈或凭据片段。
                    failStream(502, { error: 'AI 网关暂时不可用', message: '模型服务暂时不可用' });
                    return;
                }
                if (fallback && fallback.text) writeDelta(fallback.text);
            }
            if (!result.sawDelta && !(fallback && fallback.text)) {
                // 上游 200 却一个字都没给：按空内容报错，前端才会退回本地解读。
                failStream(502, { error: 'AI 返回了空内容', message: 'AI 返回了空内容', code: 'empty' });
                return;
            }
            if (clientGone || res.destroyed) return;

            const usage = result.usage || (fallback && fallback.usage);
            if (usage) recordUsage({ usage });
            const truncated = result.truncated || Boolean(fallback && fallback.truncated);
            const truncatedReason = result.truncatedReason || (fallback && fallback.truncatedReason) || '';
            const refusal = result.refusal || Boolean(fallback && fallback.refusal);
            writeFrame({
                done: true,
                truncated,
                truncatedReason,
                ...(refusal ? { refusal: true } : {})
            });
            if (!res.writableEnded && !res.destroyed) res.end();
        });

        // 响应头已发出后上游断开：error/aborted/close 都可能触发，failStream 只会生效一次。
        upRes.on('error', () => { failStream(502, { error: 'upstream_aborted' }); abortUpstream(); });
        upRes.on('aborted', () => { failStream(502, { error: 'upstream_aborted' }); abortUpstream(); });
        upRes.on('close', () => {
            if (!upRes.complete && !upstreamDone) {
                failStream(502, { error: 'upstream_aborted' });
                abortUpstream();
            }
        });
        // 长解读的最坏情况要留足：必须大于前端按 max_tokens 算出的预算（7500 token → 300s）。
        upRes.setTimeout(360000, () => { failStream(504, { error: '网关响应超时' }); abortUpstream(); });
    });
    activeUpstreams.add(up);
    up.on('close', () => activeUpstreams.delete(up));
    up.on('timeout', () => { failStream(504, { error: '网关响应超时' }); abortUpstream(); });
    up.on('error', e => {
        if (upstreamDone || clientGone || shuttingDown) return;
        console.error('无法连接网关：', e.message);
        // 响应头已经发出去了就不能再改状态码；但也不能什么都不做——什么都不做
        // 浏览器会一直挂着这条 SSE 等下去，只能补一帧错误再断开。
        if (responded) return failStream(502, { error: '无法连接网关' });
        respondJson(502, {
            error: '无法连接网关',
            ...(process.env.TAROT_DEBUG === '1' ? { detail: e.message } : {})
        });
    });
    up.end(bodyText);

    // 客户端中途断开（关页面、取消）：立刻掐上游，别让它继续计费占连接。
    // req 'close' 在正常请求完成时也会触发，必须用 aborted/writableEnded 区分。
    const onClientGone = () => {
        if (res.writableEnded) return;
        clientGone = true;
        abortUpstream();
    };
    req.on('aborted', onClientGone);
    req.on('close', () => { if (req.aborted) onClientGone(); });
    res.on('close', onClientGone);
    res.on('finish', () => { if (!upstreamDone) abortUpstream(); });
}

// 转发对话请求到上游模型服务（Responses / OpenAI Chat / Anthropic Messages 三种格式）
async function handleChat(req, res) {
    if (!API_KEY) return sendJson(res, 503, { error: 'AI 未配置：请设置 TAROT_API_KEY 后重启服务器' });
    if (!PROVIDER) return sendJson(res, 503, { error: 'AI 未配置：请设置 TAROT_API_BASE（或 TAROT_GATEWAY_HOST）后重启服务器' });
    if (!MODEL) return sendJson(res, 503, { error: 'AI 未配置：请设置 TAROT_MODEL 后重启服务器' });

    // Host 校验：默认只接受本机地址，挡住 DNS rebinding 把攻击者域名解析到 127.0.0.1。
    // 部署到公网时通过 TAROT_ALLOWED_HOSTS 显式放行域名。
    if (!isAllowedHost(req.headers.host)) return sendJson(res, 403, { error: 'forbidden host' });

    // Origin 校验：只允许本服务同源页面调用，挡住其他网站借浏览器蹭配额。
    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(origin)) return sendJson(res, 403, { error: 'forbidden origin' });

    // 浏览器跨站/同站请求直接拒绝；非浏览器客户端没有该头，仍由 Host/Origin 约束。
    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (fetchSite === 'cross-site' || fetchSite === 'same-site') {
        return sendJson(res, 403, { error: 'forbidden fetch site' });
    }

    // 只接受 JSON：表单/text/plain 简单请求无法伪造 application/json 而不触发 CORS 预检。
    const mediaType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
        return sendJson(res, 415, { error: 'Content-Type 必须是 application/json' });
    }

    if (!rateLimit(rateLimitKey(req))) {
        res.setHeader('Retry-After', '60');
        return sendJson(res, 429, { error: '请求过于频繁，请稍后再试' });
    }

    let payload;
    try {
        const raw = await readBody(req, 256 * 1024);
        payload = JSON.parse(raw.toString('utf8'));
    } catch (err) {
        if (err && err.code === 'BODY_TOO_LARGE') return sendJson(res, 413, { error: '请求体过大' });
        return sendJson(res, 400, { error: '请求体不是合法 JSON' });
    }

    // 入参校验：input 必须是结构合法的消息数组，避免畸形请求原样打到网关
    if (!payload || !Array.isArray(payload.input) || payload.input.length === 0 || payload.input.length > 40) {
        return sendJson(res, 400, { error: 'input 必须是非空消息数组（最多 40 条）' });
    }
    const valid = payload.input.every(m => m && typeof m.role === 'string' && Array.isArray(m.content)
        && m.content.every(c => c && typeof c.type === 'string' && typeof c.text === 'string' && c.text.length <= 8000));
    if (!valid) return sendJson(res, 400, { error: 'input 消息格式不正确' });
    const totalChars = payload.input.reduce((n, m) => n + m.content.reduce((s, c) => s + c.text.length, 0), 0);
    if (totalChars > 30000) return sendJson(res, 400, { error: '对话内容过长' });

    let maxTokens = Math.floor(Number(payload.max_output_tokens)) || 4096;
    maxTokens = Math.min(Math.max(maxTokens, 16), 8000);

    // 只有显式 stream:true 才走流式；其余请求沿用缓冲整段的旧路径，行为一字不改。
    if (payload.stream === true) {
        return streamChat(req, res, { input: payload.input, maxTokens, reasoning: payload.reasoning });
    }

    const upstreamBody = JSON.stringify(buildUpstreamBody(PROVIDER.format, payload.input, maxTokens, payload.reasoning));

    const transport = PROVIDER.protocol === 'http:' ? http : https;
    const opts = upstreamRequestOptions(upstreamBody);

    // 任何路径（正常、上游中断、客户端中断、超时）都只响应一次；客户端已断开时不再写响应。
    let responded = false;
    let upstreamDone = false;
    let clientGone = false;
    const respond = (status, obj) => {
        if (responded || clientGone || res.destroyed) return;
        responded = true;
        sendJson(res, status, obj);
    };
    const abortUpstream = () => {
        if (!upstreamDone) up.destroy();
    };

    const up = transport.request(opts, (upRes) => {
        const chunks = [];
        let upstreamBytes = 0;
        upRes.on('data', c => {
            upstreamBytes += c.length;
            // 上游异常/被劫持时可能返回超大响应；超过 2MB 立即中止并 502，
            // 避免把整个响应读进内存后 OOM。
            if (upstreamBytes > MAX_UPSTREAM_BYTES) {
                respond(502, { error: '网关响应过大' });
                abortUpstream();
                return;
            }
            chunks.push(c);
        });
        upRes.on('end', () => {
            upstreamDone = true;
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed;
            try {
                parsed = JSON.parse(text);
            } catch {
                // 默认不回显上游原文：错误页里可能带内部地址、堆栈或凭据片段。
                // 排查时用 TAROT_DEBUG=1 临时打开。
                respond(502, {
                    error: '网关返回了非 JSON 内容',
                    ...(process.env.TAROT_DEBUG === '1' ? { raw: text.slice(0, 500) } : {})
                });
                return;
            }
            // 客户端已断开时不再记账；否则先记账再响应。
            if (clientGone || res.destroyed) return;
            // 先归一化再记账：Anthropic 的缓存命中量要加回输入侧，账本才与真实用量一致。
            const normalized = normalizeUpstream(PROVIDER.format, parsed);
            // 非 2xx 一律返回通用错误；上游状态码/错误体只写服务端日志，
            // 避免把内部地址、堆栈或凭据片段透传给浏览器。排查时用 TAROT_DEBUG=1。
            if (upRes.statusCode < 200 || upRes.statusCode >= 300) {
                // 失败请求没有可信 usage，不写账本行（否则 requests 会把重试也算成消耗）。
                console.error(`网关返回 ${upRes.statusCode}：`, text.slice(0, 500));
                const retryAfter = upRes.headers['retry-after'];
                if (retryAfter) res.setHeader('Retry-After', String(retryAfter));
                respond(502, {
                    error: 'AI 网关暂时不可用',
                    message: upstreamErrorMessage(upRes.statusCode),
                    upstream_status: upRes.statusCode,
                    ...(process.env.TAROT_DEBUG === '1' ? { upstream: text.slice(0, 500) } : {})
                });
                return;
            }
            recordUsage(normalized);
            respond(upRes.statusCode, normalized);
        });
        // 响应头已发出后上游断开：error/aborted/close 都可能触发，respond 只生效一次。
        upRes.on('error', () => { respond(502, { error: 'upstream_aborted' }); abortUpstream(); });
        upRes.on('aborted', () => { respond(502, { error: 'upstream_aborted' }); abortUpstream(); });
        upRes.on('close', () => {
            if (!upRes.complete && !upstreamDone) {
                respond(502, { error: 'upstream_aborted' });
                abortUpstream();
            }
        });
        // 响应体迟迟不结束的兜底（请求级 timeout 只覆盖到响应头）。
        // 必须大于前端按 max_tokens 计算出的预算（凯尔特 7500 token → 300s），否则长解读会被网关先掐断。
        upRes.setTimeout(360000, () => { respond(504, { error: '网关响应超时' }); abortUpstream(); });
    });
    activeUpstreams.add(up);
    up.on('close', () => activeUpstreams.delete(up));
    up.on('timeout', () => { respond(504, { error: '网关响应超时' }); abortUpstream(); });
    up.on('error', (e) => {
        if (upstreamDone || clientGone || shuttingDown || responded) return;
        console.error('无法连接网关：', e.message);
        respond(502, {
            error: '无法连接网关',
            ...(process.env.TAROT_DEBUG === '1' ? { detail: e.message } : {})
        });
    });
    up.end(upstreamBody);

    // 客户端提前断开：取消上游请求，避免继续计费/占用。
    // req 'close' 在正常请求完成时也会触发，必须用 aborted/writableEnded 区分。
    const onClientGone = () => {
        if (res.writableEnded) return;
        clientGone = true;
        abortUpstream();
    };
    req.on('aborted', onClientGone);
    req.on('close', () => { if (req.aborted) onClientGone(); });
    res.on('close', onClientGone);
    res.on('finish', () => {
        if (!upstreamDone) abortUpstream();
    });
}

async function handleRequest(req, res) {
    const url = String(req.url || '').split('?')[0];

    // AI 配置探活：页面据此判断 AI 是否在线（不下发密钥，只告知是否已配置）。
    // 与 /api/usage 一样只允许本机 Host，避免 DNS rebinding 页面读取配置。
    if (url === '/api/config') {
        if (req.method !== 'GET' && req.method !== 'HEAD') return sendMethodNotAllowed(res, 'GET, HEAD');
        if (!isAllowedHost(req.headers.host)) return sendJson(res, 403, { error: 'forbidden host' });
        // 只告知是否已配置，不下发模型名：前端不需要，也不该让页面暴露后端选型。
        return sendJson(res, 200, { ai: Boolean(API_KEY && MODEL && PROVIDER) });
    }
    // 本机用量汇总：只允许本机 Host 读取，返回按天聚合的请求数与本机账本 token 数。
    // 公网访客不开放：账本属部署方私有信息。
    if (url === '/api/usage') {
        if (req.method !== 'GET' && req.method !== 'HEAD') return sendMethodNotAllowed(res, 'GET, HEAD');
        if (!isLocalHost(req.headers.host)) return sendJson(res, 403, { error: 'forbidden host' });
        return sendJson(res, 200, readUsageByDay());
    }
    if (url === '/api/chat') {
        if (req.method !== 'POST') return sendMethodNotAllowed(res, 'POST');
        return handleChat(req, res);
    }

    // 静态文件：HEAD 与 GET 等价（只返回头，不返回响应体）
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendMethodNotAllowed(res, 'GET, HEAD');
    // 与 /api/* 一致：默认只服务本机页面。否则 DNS rebinding 页面可以借伪造 Host 读取前端源码。
    if (!isAllowedHost(req.headers.host)) return sendJson(res, 403, { error: 'forbidden host' });
    if (!isStaticAllowed(url)) {
        return sendJson(res, 404, { error: '未找到请求的资源' });
    }

    let rel;
    try {
        rel = decodeURIComponent(url === '/' ? '/index.html' : url);
    } catch {
        return sendJson(res, 400, { error: 'URL 编码无效' });
    }
    if (rel.includes('\0')) return sendJson(res, 400, { error: '请求路径无效' });
    // URL 路径只允许正斜杠；反斜杠在 Windows 会被当成目录分隔符，
    // 若不拒绝，/vendor/..%5c.env 会绕过基于 / 的规范化与白名单。
    if (rel.includes('\\')) return sendJson(res, 400, { error: '请求路径无效' });

    // 必须先解码、折叠 . / ..，再做白名单判断；否则 /vendor/../.env 会先骗过前缀检查。
    const normalized = path.posix.normalize(rel.startsWith('/') ? rel : `/${rel}`);
    if (!isStaticAllowed(normalized) || !isStaticExtensionAllowed(normalized)) {
        return sendJson(res, 404, { error: '未找到请求的资源' });
    }

    const filePath = path.resolve(__dirname, `.${normalized}`);
    const relative = path.relative(__dirname, filePath);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        return sendJson(res, 403, { error: '禁止访问' });
    }

    // 先解析真实路径：junction/symlink 可能把白名单目录指向项目外。
    // 再校验真实路径仍在项目根内、且真实 URL 仍属于白名单，最后才 stat/read。
    fs.realpath(filePath, (realErr, realPath) => {
        if (realErr) return sendJson(res, 404, { error: '未找到请求的资源' });
        const realRelative = path.relative(ROOT_REAL, realPath);
        if (realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
            return sendJson(res, 403, { error: '禁止访问' });
        }
        const realUrl = `/${realRelative.split(path.sep).join('/')}`;
        if (!isStaticAllowed(realUrl) || !isStaticExtensionAllowed(realUrl)) {
            return sendJson(res, 404, { error: '未找到请求的资源' });
        }

        fs.stat(realPath, (statErr, stat) => {
            if (statErr || !stat.isFile()) return sendJson(res, 404, { error: '未找到请求的资源' });
            // 硬链接没有可解析的目标；nlink > 1 说明同一内容有多个入口，拒绝以免绕过根目录边界。
            if (stat.nlink > 1) return sendJson(res, 404, { error: '未找到请求的资源' });
            // 牌面 URL 不带版本号，不能再用 7 天强缓存；改为 no-cache + ETag，
            // 浏览器每次带 If-None-Match 校验，文件未变时只回 304。
            const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
            const cacheHeaders = {
                'Cache-Control': 'no-cache',
                ETag: etag,
                ...SECURITY_HEADERS
            };
            const inm = req.headers['if-none-match'];
            const notModified = inm === '*' || (typeof inm === 'string' && inm.split(',').some(tag => {
                const value = tag.trim();
                return value === etag || value === `W/${etag}`;
            }));
            if (notModified) {
                res.writeHead(304, cacheHeaders);
                return res.end();
            }
            const contentType = MIME[path.extname(realPath).toLowerCase()] || 'application/octet-stream';
            if (req.method === 'HEAD') {
                res.writeHead(200, {
                    'Content-Type': contentType,
                    'Content-Length': stat.size,
                    ...cacheHeaders
                });
                return res.end();
            }
            fs.readFile(realPath, (err, data) => {
                if (err) return sendJson(res, 404, { error: '未找到请求的资源' });
                res.writeHead(200, {
                    'Content-Type': contentType,
                    'Content-Length': data.length,
                    ...cacheHeaders
                });
                res.end(data);
            });
        });
    });
}

const server = http.createServer((req, res) => {
    // 兜底：任何解析异常都不能让进程退出，只返回错误响应
    handleRequest(req, res).catch(err => {
        console.error('请求处理异常：', err);
        sendJson(res, 500, { error: 'internal error' });
    });
});

// 畸形 HTTP 请求（非法方法/头等）也会触发 clientError，静默断掉即可，不影响进程
server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
});

// 端口被占用等启动错误：给出可操作的提示，而不是把 Node 堆栈甩给用户。
server.on('error', err => {
    if (err.code === 'EADDRINUSE') {
        console.error(`端口 ${LISTEN_PORT} 已被占用，请关闭旧进程或用 PORT=xxxx node server.js 换端口`);
    } else if (err.code === 'EACCES') {
        console.error(`没有权限监听端口 ${LISTEN_PORT}，请改用 1024 以上的端口：PORT=8901 node server.js`);
    } else {
        console.error('服务器启动失败：', err.message);
    }
    if (!server.listening) process.exit(1);
});

server.listen(LISTEN_PORT, '127.0.0.1', () => {
    activePort = server.address().port;
    console.log(`星见塔罗 AI 服务器已启动: http://127.0.0.1:${activePort}`);
    if (API_KEY && MODEL && PROVIDER) {
        console.log(`AI 已启用：${MODEL} · ${PROVIDER.format} · ${PROVIDER.host}:${PROVIDER.port}${PROVIDER.path}`);
        // http 会把 Bearer 明文发到网络上；只适合本机 mock，生产必须 https。
        if (PROVIDER.protocol === 'http:') {
            console.warn('');
            console.warn('⚠️  上游使用明文 http，Authorization / x-api-key 会以明文发送。');
            console.warn('   仅限本机 mock；生产环境必须使用 https。');
            console.warn('');
        }
        // 只有真要连网关时才提示 TLS 风险；离线模式不产生任何 TLS 连接。
        // 第三方服务用公共 CA 签发，不需要网关根证书，所以不提示。
        if (!gatewayCa && GATEWAY_USES_TLS && PROVIDER.pinned) {
            if (ALLOW_INSECURE_TLS) {
                console.warn('');
                console.warn('⚠️  TAROT_ALLOW_INSECURE_TLS=1：TLS 校验已关闭，存在中间人风险。');
                console.warn('   任何能插入网络路径的人都可以冒充网关并拿到 API Key；仅限临时调试。');
                console.warn('');
            } else {
                console.warn('');
                console.warn('⚠️  未配置网关证书，将使用系统信任库校验；自签名网关会连接失败。');
                console.warn(`   把网关根证书 PEM 保存为 ${GATEWAY_CA_PATH} 后重启即可开启完整校验。`);
                console.warn('   这不会关闭 TLS 校验，因此不存在中间人风险；导出方法见 README「开启网关证书校验」一节。');
                console.warn('');
            }
        }
    } else {
        const missing = [];
        if (!API_KEY) missing.push('TAROT_API_KEY');
        if (!PROVIDER) missing.push('TAROT_API_BASE');
        if (!MODEL) missing.push('TAROT_MODEL');
        console.log(`AI 功能离线：缺少 ${missing.join(' / ')}；页面将自动使用本地解读引擎。`);
        console.log('配置方法：把 .env.example 复制为 .env，填好上述变量后重启。');
    }
});

// 优雅停机：先停止接收新连接，让在途请求完成；10s 仍未结束则销毁上游并强制退出。
function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`收到 ${signal}，正在关闭服务器...`);
    if (!server.listening) process.exit(0);
    const forceExit = setTimeout(() => {
        console.error('优雅关闭超时，强制退出');
        for (const up of activeUpstreams) {
            try { up.destroy(); } catch { /* 忽略已结束的请求 */ }
        }
        process.exit(1);
    }, 10000);
    forceExit.unref();
    server.close(() => {
        clearTimeout(forceExit);
        process.exit(0);
    });
    // 关闭空闲 keep-alive 连接，避免 server.close() 一直等它们超时。
    if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));